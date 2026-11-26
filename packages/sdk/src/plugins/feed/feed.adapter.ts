import { Clock, Deferred, Duration, Effect, Layer, Option, Predicate, Queue, Schema, Stream } from "effect"
import type { Cause } from "effect"
import { Core, JournalStorage, Seq } from "@xandreed/core"
import type { EventName, Owner, SessionId, StoredEvent } from "@xandreed/core"
import { FeedHeartbeat, FeedLive, FeedPayload, FeedPayloadInvalid, FeedReady, FeedRecord, LIVE_HELD } from "../../contracts/feed/feed.entity.js"
import type { FeedFrame } from "../../contracts/feed/feed.entity.js"
import { nextPollMs, ownedBy, refusalOf } from "../../contracts/feed/feed.entity.functions.js"
import { Feed } from "../../contracts/feed/feed.port.js"
import type { FeedFailure, FeedProjection } from "../../contracts/feed/feed.port.js"

/**
 * How `feed` follows a journal, each in milliseconds and a whole number of 1 or more: `pollMs`, the wait between two
 * reads while records come (250), backing off while none do to `maxPollMs` (2,000; at least `pollMs`);
 * `heartbeatMs`, how long a feed sends nothing before it sends a heartbeat (15,000); `maxDurationMs`, how long one
 * feed runs before it ends and its client reconnects from its cursor (300,000).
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

/** Where one feed is: the last place it read past, whether it sent its ready frame, its next wait, and when it last sent something. */
interface Cursor {
  readonly after: number
  readonly ready: boolean
  readonly delayMs: number
  readonly quietSince: number
}

const decodePayload = Schema.decodeUnknownEffect(FeedPayload)
const decodeLive = Schema.decodeUnknownEffect(FeedLive)

/** What the host's projection gave, checked: a name or data no feed can send fails it here, never on the wire. */
const checkedPayload = (record: StoredEvent, payload: FeedPayload) => decodePayload(payload).pipe(
  Effect.mapError((error) => new FeedPayloadInvalid({ event: payload.event, message: `the projection of record ${record.seq} (${record.name}) gave a payload no feed can send: ${error.message}`, cause: error })))

/** A live frame the host gave, checked as a projected payload is. */
const checkedLive = (frame: FeedLive) => decodeLive(frame).pipe(
  Effect.mapError((error) => new FeedPayloadInvalid({ event: frame.event, message: `a live frame no feed can send: ${error.message}`, cause: error })))

const isBound = (value: number): boolean => Number.isSafeInteger(value) && value >= 1

/**
 * The journal side of one feed: a wake signal followed first, then the journal read from the cursor on, the ready
 * frame after the first read, and the records stored after, each read when the session announces a record or a poll
 * comes round; a heartbeat while nothing is sent; the end after `maxDurationMs`.
 */
const journalFrames = <E, R>(
  storage: typeof JournalStorage.Service,
  core: typeof Core.Service,
  timing: Timing,
  session: SessionId,
  owner: Owner,
  after: Seq,
  project: FeedProjection<E, R>,
  names: Option.Option<ReadonlyArray<EventName>>,
): Stream.Stream<FeedFrame, FeedFailure | E, R> => Stream.unwrap(Effect.gen(function* () {
  // The wake is followed before the first read: a record stored after the read was begun is announced to it, and
  // a signal kept in the queue ends the next wait at once, so nothing stored between a read and the wait is missed.
  const wake = yield* Queue.sliding<void>(1)
  yield* core.events.pipe(
    Stream.filter((event) => event._tag === "Stored" && event.session === session),
    Stream.runForEach(() => Queue.offer(wake, undefined)),
    Effect.forkScoped({ startImmediately: true }),
  )
  const startedAt = yield* Clock.currentTimeMillis
  const endsAt = startedAt + timing.maxDurationMs
  const wanted = (record: StoredEvent) => Option.match(names, { onNone: () => true, onSome: (only) => only.includes(record.name) })
  const frameOf = (record: StoredEvent) => project(record).pipe(
    Effect.flatMap(Option.match({
      onNone: () => Effect.succeed(Option.none<FeedFrame>()),
      onSome: (payload) => Effect.map(checkedPayload(record, payload), (checked) =>
        Option.some<FeedFrame>(FeedRecord.make({ seq: record.seq, event: checked.event, data: checked.data }))),
    })))
  const step = (cursor: Cursor) => Effect.gen(function* () {
    if (cursor.delayMs > 0) {
      const left = endsAt - (yield* Clock.currentTimeMillis)
      if (left <= 0) return [[], Option.none<Cursor>()] as const
      yield* Effect.race(Effect.sleep(Duration.millis(Math.min(cursor.delayMs, left))), Queue.take(wake))
    }
    const at = yield* Clock.currentTimeMillis
    if (at >= endsAt) return [[], Option.none<Cursor>()] as const
    const journal = yield* storage.read(session, Seq.make(cursor.after + 1)).pipe(
      Effect.mapError(refusalOf(session)),
      Effect.flatMap((read) => Effect.fromResult(ownedBy(read, owner))),
    )
    const fresh = journal.events.filter((record) => record.seq > cursor.after)
    const projected = yield* Effect.forEach(fresh.filter(wanted), frameOf, { concurrency: 1 })
    const records = projected.flatMap(Option.toArray)
    const caughtUp: ReadonlyArray<FeedFrame> = cursor.ready ? records : [...records, FeedReady.make({})]
    const frames: ReadonlyArray<FeedFrame> = caughtUp.length === 0 && at - cursor.quietSince >= timing.heartbeatMs ? [FeedHeartbeat.make({})] : caughtUp
    const next: Cursor = {
      after: fresh.reduce((last, record) => Math.max(last, record.seq), cursor.after),
      ready: true,
      delayMs: nextPollMs(cursor.delayMs, timing, fresh.length > 0),
      quietSince: frames.length > 0 ? at : cursor.quietSince,
    }
    return [frames, Option.some(next)] as const
  })
  return Stream.paginate<Cursor, FeedFrame, FeedFailure | E, R>({ after, ready: false, delayMs: 0, quietSince: startedAt }, step)
}))

/**
 * The host's live frames beside the journal's: followed first, held in a bounded queue (`LIVE_HELD`, then the live
 * stream is not pulled until the client takes some), each sent once the journal side has sent its ready frame, so
 * none overtakes it. The merged stream ends when the journal side does.
 */
const withLive = <E, R, EL, RL>(journal: Stream.Stream<FeedFrame, E, R>, live: Stream.Stream<FeedLive, EL, RL>): Stream.Stream<FeedFrame, E | EL | FeedPayloadInvalid, R | RL> =>
  Stream.unwrap(Effect.gen(function* () {
    // Bounded, not sliding: a full queue suspends the copy, which takes no more from `live` until the client takes.
    const held = yield* Queue.bounded<FeedLive, EL | Cause.Done>(LIVE_HELD)
    // Started at once, so a live stream that follows its source from its first pull follows before the journal is read.
    yield* Stream.runIntoQueue(live, held).pipe(Effect.forkScoped({ startImmediately: true }))
    const caughtUp = yield* Deferred.make<void>()
    const release = (frame: FeedFrame): Stream.Stream<FeedFrame> => Predicate.isTagged(frame, "FeedReady")
      ? Stream.concat(Stream.succeed(frame), Stream.fromEffectDrain(Deferred.succeed(caughtUp, undefined)))
      : Stream.succeed(frame)
    return Stream.merge(
      journal.pipe(Stream.flatMap(release)),
      Stream.fromQueue(held).pipe(Stream.mapEffect((frame) => Effect.andThen(Deferred.await(caughtUp), checkedLive(frame)))),
      { haltStrategy: "left" },
    )
  }))

/**
 * A feed over the journal (ADR 0039): `Feed` over `JournalStorage.read(id, from)`, the cursor's read, and `Core`'s
 * events, the wake. Each read holds the journal's header to the owner asked for. The feed follows the session's
 * announcements before its first read, so a record stored while it reads wakes the next read at once; between
 * announcements it polls (`pollMs`, backing off to `maxPollMs`), so a record another process stored, which this
 * process never announces, arrives too. It reads and never writes. Options that are none die where the layer is
 * built.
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
    const storage = yield* JournalStorage
    const core = yield* Core
    return Feed.of({
      frames: (session, owner, after, project, framesOptions = {}) => {
        const names = Option.filter(Option.fromNullishOr(framesOptions.names), (only) => only.length > 0)
        const journal = journalFrames(storage, core, timing, session, owner, after, project, names)
        return Option.match(Option.fromNullishOr(framesOptions.live), {
          onNone: () => journal,
          onSome: (live) => withLive(journal, live),
        })
      },
    })
  }))
