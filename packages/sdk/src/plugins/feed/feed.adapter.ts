import { Clock, Deferred, Duration, Effect, Layer, Option, Predicate, Queue, Ref, Schema, Stream } from "effect"
import type { Cause } from "effect"
import { Core, JournalStorage, JournalStorageError, Seq, SessionHeader } from "@xandreed/core"
import type { EventName, JournalRead, Owner, SessionId, StoredEvent } from "@xandreed/core"
import { FEED_PAGE, FeedHeartbeat, FeedLive, FeedPayload, FeedPayloadInvalid, FeedReady, FeedRecord, LIVE_HELD } from "../../contracts/feed/feed.entity.js"
import type { FeedFrame } from "../../contracts/feed/feed.entity.js"
import { nextPollMs, nextWaitMs, ownedBy, refusalOf } from "../../contracts/feed/feed.entity.functions.js"
import { Feed } from "../../contracts/feed/feed.port.js"
import type { FeedFailure, FeedFramesOptions, FeedProjection } from "../../contracts/feed/feed.port.js"

/**
 * How `feed` follows a journal, each in milliseconds and a whole number of 1 or more: `pollMs`, the wait between two
 * reads while records come (250), backing off while none do to `maxPollMs` (2,000; at least `pollMs`, at most
 * `heartbeatMs`); `heartbeatMs`, how long a feed sends nothing (no record, no live frame) before it sends a heartbeat
 * (15,000); `maxDurationMs`, how long one feed runs before it ends and its client reconnects from its cursor
 * (300,000).
 *
 * @public
 */
export interface FeedOptions {
  readonly pollMs?: number
  readonly maxPollMs?: number
  readonly heartbeatMs?: number
  readonly maxDurationMs?: number
}

/**
 * The timing a feed takes for an option left out.
 *
 * @public
 */
export const FEED_TIMING = { pollMs: 250, maxPollMs: 2_000, heartbeatMs: 15_000, maxDurationMs: 300_000 } as const

type Timing = { readonly [K in keyof typeof FEED_TIMING]: number }

/**
 * Where one feed is: the last place it passed, the records read and not yet sent (sent `FEED_PAGE` at a time),
 * whether it sent its ready frame, and its next poll's wait.
 */
interface Cursor {
  readonly after: number
  readonly pending: ReadonlyArray<StoredEvent>
  readonly offset: number
  /** Last record at the start of this batch. New writes belong to the next poll. */
  readonly through: number
  /** Highest record place the store has reported so far; a smaller `last` later means the journal shrank. */
  readonly highWater: number
  readonly ready: boolean
  readonly delayMs: number
}

const sameSession = Schema.toEquivalence(SessionHeader)
const decodePayload = Schema.decodeUnknownEffect(FeedPayload)
const decodeLive = Schema.decodeUnknownEffect(FeedLive)

/** What the host's projection gave, checked: a name or data no feed can send fails it here, never on the wire. */
const checkedPayload = (record: StoredEvent, payload: FeedPayload) => decodePayload(payload).pipe(
  Effect.mapError((error) => new FeedPayloadInvalid({ event: payload.event, message: `the projection of record ${record.seq} (${record.name}) gave a payload no feed can send: ${error.message}`, cause: error })))

/** A live frame the host gave, checked as a projected payload is. */
const checkedLive = (frame: FeedLive) => decodeLive(frame).pipe(
  Effect.mapError((error) => new FeedPayloadInvalid({ event: frame.event, message: `a live frame no feed can send: ${error.message}`, cause: error })))

const isBound = (value: number): boolean => Number.isSafeInteger(value) && value >= 1

/** One read of the journal from the place after `after`, held to its owner: the check every read makes. */
const readAfter = (storage: typeof JournalStorage.Service, session: SessionId, owner: Owner, after: number): Effect.Effect<JournalRead, FeedFailure> =>
  storage.read(session, Seq.make(after + 1), { limit: FEED_PAGE }).pipe(
    Effect.mapError(refusalOf(session)),
    Effect.tap((read) => Effect.fromResult(ownedBy(read, owner))),
  )

/**
 * The journal side of one feed, from the records its first read found: those sent a page at a time, then the ready
 * frame; then a wait, cut short by the session's announcement, the poll or the heartbeat coming due, and a read; a
 * heartbeat when nothing (no record, no live frame: `lastSent`) was sent for `heartbeatMs`; the end after
 * `maxDurationMs`.
 */
const journalFrames = <E, R>(
  storage: typeof JournalStorage.Service,
  timing: Timing,
  wake: Queue.Dequeue<void>,
  lastSent: Ref.Ref<number>,
  endsAt: number,
  header: SessionHeader,
  first: Cursor,
  project: FeedProjection<E, R>,
  names: Option.Option<ReadonlyArray<EventName>>,
): Stream.Stream<FeedFrame, FeedFailure | E, R> => {
  const missingSession = () => new JournalStorageError({ reason: "SessionMissing", message: `session ${header.id} changed while following its journal` })
  // A later read must still describe the session we started following. A changed header, a truncated
  // journal, or a missing contiguous record means the original journal disappeared or was rewritten.
  const nextRead = (after: number, highWater: number, through?: number) => Effect.flatMap(readAfter(storage, header.id, header.owner, after), (journal) => {
    const reportedLast = journal.last ?? journal.events.at(-1)?.seq
    const last = reportedLast ?? after
    const shrank = reportedLast !== undefined && reportedLast < highWater
    const gap = journal.events.length > 0 && journal.events[0]?.seq !== after + 1
    if (!sameSession(header, journal.header) || shrank || gap || (through !== undefined && (last < through || journal.events[0]?.seq !== after + 1))) {
      return Effect.fail(missingSession())
    }
    return Effect.succeed(journal)
  })
  const wanted = (record: StoredEvent) => Option.match(names, { onNone: () => true, onSome: (only) => only.includes(record.name) })
  const frameOf = (record: StoredEvent) => project(record).pipe(
    Effect.flatMap(Option.match({
      onNone: () => Effect.succeed(Option.none<FeedFrame>()),
      onSome: (payload) => Effect.map(checkedPayload(record, payload), (checked) =>
        Option.some<FeedFrame>(FeedRecord.make({ seq: record.seq, event: checked.event, data: checked.data }))),
    })))
  /** What a step sends, the time it sent it marked as the last frame sent. */
  const sending = (frames: ReadonlyArray<FeedFrame>, next: Option.Option<Cursor>) =>
    Effect.as(frames.length === 0 ? Effect.void : Effect.flatMap(Clock.currentTimeMillis, (at) => Ref.set(lastSent, at)), [frames, next] as const)
  const step = (cursor: Cursor) => Effect.gen(function* () {
    if (cursor.offset < cursor.pending.length || cursor.after < cursor.through || !cursor.ready) {
      // Only pull the next page once the consumer has taken this one. Older stores may give
      // the entire suffix, so advance an offset instead of copying the remainder on every pull.
      const more = cursor.offset >= cursor.pending.length && cursor.after < cursor.through
      const pulled = more ? Option.some(yield* nextRead(cursor.after, cursor.highWater, cursor.through)) : Option.none<JournalRead>()
      const pending = Option.match(pulled, { onNone: () => cursor.pending, onSome: (journal) => journal.events })
      const offset = more ? 0 : cursor.offset
      const page = pending.slice(offset, offset + FEED_PAGE).filter((record) => record.seq > cursor.after && record.seq <= cursor.through)
      if (!page.every((record, index) => record.seq === cursor.after + index + 1)) {
        return yield* Effect.fail(missingSession())
      }
      const records = (yield* Effect.forEach(page.filter(wanted), frameOf, { concurrency: 1 })).flatMap(Option.toArray)
      const after = page.at(-1)?.seq ?? cursor.after
      const highWater = Math.max(
        cursor.highWater,
        after === cursor.after ? 0 : after,
        Option.match(pulled, { onNone: () => 0, onSome: (journal) => journal.last ?? journal.events.at(-1)?.seq ?? 0 }),
      )
      const done = page.length === 0 || after >= cursor.through
      const caughtUp = !cursor.ready && done
      const next: Cursor = done
        ? { after, pending: [], offset: 0, through: after, highWater, ready: true, delayMs: cursor.delayMs }
        : { ...cursor, after, pending, offset: offset + page.length, highWater }
      return yield* sending(caughtUp ? [...records, FeedReady.make({})] : records, Option.some(next))
    }
    const now = yield* Clock.currentTimeMillis
    if (now >= endsAt) return [[], Option.none<Cursor>()] as const
    const wait = nextWaitMs(now, { delayMs: cursor.delayMs, heartbeatDue: (yield* Ref.get(lastSent)) + timing.heartbeatMs, endsAt })
    yield* Effect.race(Effect.sleep(Duration.millis(wait)), Queue.take(wake))
    const at = yield* Clock.currentTimeMillis
    if (at >= endsAt) return [[], Option.none<Cursor>()] as const
    const fresh = yield* nextRead(cursor.after, cursor.highWater)
    const highWater = Math.max(cursor.highWater, fresh.last ?? fresh.events.at(-1)?.seq ?? 0)
    if (fresh.events.length > 0) return [[], Option.some<Cursor>({
      ...cursor, pending: fresh.events, offset: 0, through: fresh.last ?? fresh.events.at(-1)?.seq ?? cursor.after,
      highWater, delayMs: nextPollMs(cursor.delayMs, timing, true),
    })] as const
    const quiet = at - (yield* Ref.get(lastSent)) >= timing.heartbeatMs
    return yield* sending(quiet ? [FeedHeartbeat.make({})] : [], Option.some<Cursor>({ ...cursor, highWater, delayMs: nextPollMs(cursor.delayMs, timing, false) }))
  })
  return Stream.paginate<Cursor, FeedFrame, FeedFailure | E, R>(first, step)
}

/**
 * The host's live frames beside the journal's: followed once the owner check passed, held in a bounded queue
 * (`LIVE_HELD`, then the live stream is not pulled until the client takes some), each sent once the journal side has
 * sent its ready frame, so none overtakes it, and marked as the last frame sent. The merged stream ends when the
 * journal side does. Run in the feed's scope.
 */
const withLive = Effect.fnUntraced(function* <E, R, EL, RL>(journal: Stream.Stream<FeedFrame, E, R>, live: Stream.Stream<FeedLive, EL, RL>, lastSent: Ref.Ref<number>) {
  // Bounded, not sliding: a full queue suspends the copy, which takes no more from `live` until the client takes.
  const held = yield* Queue.bounded<FeedLive, EL | Cause.Done>(LIVE_HELD)
  yield* Stream.runIntoQueue(live, held).pipe(Effect.forkScoped({ startImmediately: true }))
  const caughtUp = yield* Deferred.make<void>()
  const release = (frame: FeedFrame): Stream.Stream<FeedFrame> => Predicate.isTagged(frame, "FeedReady")
    ? Stream.concat(Stream.succeed(frame), Stream.fromEffectDrain(Deferred.succeed(caughtUp, undefined)))
    : Stream.succeed(frame)
  const sent = (frame: FeedLive) => Effect.flatMap(Clock.currentTimeMillis, (at) => Ref.set(lastSent, at)).pipe(Effect.as<FeedFrame>(frame))
  return Stream.merge(
    journal.pipe(Stream.flatMap(release)),
    Stream.fromQueue(held).pipe(Stream.mapEffect((frame) => Deferred.await(caughtUp).pipe(Effect.andThen(checkedLive(frame)), Effect.flatMap(sent)))),
    { haltStrategy: "left" },
  )
})

/**
 * A feed over the journal (ADR 0039): `Feed` over `JournalStorage.read(id, from)`, the cursor's read, and `Core`'s
 * events, the wake. Each read holds the journal's header to the owner asked for. The feed follows the session's
 * announcements before its first read, so a record stored while it reads wakes the next read at once; between
 * announcements it polls (`pollMs`, backing off to `maxPollMs`), so a record another process stored, which this
 * process never announces, arrives too, and it wakes when a heartbeat comes due. The records a read finds are
 * projected and sent `FEED_PAGE` at a time. The host's live stream is followed once the owner check passed. It reads
 * and never writes. Options that are none, and a `maxPollMs` over `heartbeatMs`, die where the layer is built.
 *
 * @public
 */
export const feed = (options: FeedOptions = {}): Layer.Layer<Feed, never, JournalStorage | Core> =>
  Layer.effect(Feed, Effect.gen(function* () {
    const timing: Timing = {
      pollMs: options.pollMs ?? FEED_TIMING.pollMs,
      maxPollMs: options.maxPollMs ?? FEED_TIMING.maxPollMs,
      heartbeatMs: options.heartbeatMs ?? FEED_TIMING.heartbeatMs,
      maxDurationMs: options.maxDurationMs ?? FEED_TIMING.maxDurationMs,
    }
    const wrong = Object.entries(timing).filter(([, value]) => !isBound(value)).map(([key, value]) => `${key} ${value}`)
    if (wrong.length > 0) return yield* Effect.die(new Error(`feed: ${wrong.join(", ")}: each must be a whole number of milliseconds, 1 or more`))
    if (timing.maxPollMs < timing.pollMs) return yield* Effect.die(new Error(`feed: maxPollMs ${timing.maxPollMs} is less than pollMs ${timing.pollMs}`))
    if (timing.maxPollMs > timing.heartbeatMs) return yield* Effect.die(new Error(`feed: maxPollMs ${timing.maxPollMs} is more than heartbeatMs ${timing.heartbeatMs}`))
    const storage = yield* JournalStorage
    const core = yield* Core
    return Feed.of({
      frames: <E, R, EL, RL>(session: SessionId, owner: Owner, after: Seq, project: FeedProjection<E, R>, framesOptions: FeedFramesOptions<EL, RL> = {}): Stream.Stream<FeedFrame, FeedFailure | E | EL, R | RL> => Stream.unwrap(Effect.gen(function* () {
        // The wake is followed before the first read: a record stored after the read was begun is announced to it, and
        // a signal kept in the queue ends the next wait at once, so nothing stored between a read and a wait is missed.
        const wake = yield* Queue.sliding<void>(1)
        yield* core.events.pipe(
          Stream.filter((event) => event._tag === "Stored" && event.session === session),
          Stream.runForEach(() => Queue.offer(wake, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        )
        // The owner check, and the records the client has not had: a refusal fails the stream before any frame.
        const journal = yield* readAfter(storage, session, owner, after)
        const startedAt = yield* Clock.currentTimeMillis
        const lastSent = yield* Ref.make(startedAt)
        const names = Option.filter(Option.fromNullishOr(framesOptions.names), (only) => only.length > 0)
        const observedLast = journal.last ?? journal.events.at(-1)?.seq ?? 0
        const first: Cursor = {
          after, pending: journal.events, offset: 0, through: Math.max(after, observedLast), highWater: observedLast, ready: false, delayMs: 0,
        }
        const frames = journalFrames(storage, timing, wake, lastSent, startedAt + timing.maxDurationMs, journal.header, first, project, names)
        const live = framesOptions.live
        const merged: Stream.Stream<FeedFrame, FeedFailure | E | EL, R | RL> = live === undefined ? frames : yield* withLive(frames, live, lastSent)
        return merged
      })),
    })
  }))
