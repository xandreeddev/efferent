import { Deferred, Effect, Exit, Fiber, Option, Order, Schema, Stream } from "effect"
import type { Context, Scope } from "effect"
import { Owner, Seq, SessionId, stored, storedEvent } from "@xandreed/core"
import type { ConformanceCheck, ConformanceFailure, Sessions, StoredEvent } from "@xandreed/core"
import { expect, fail, show, unexpected } from "../conformance.entity.functions.js"
import { FeedEvent, FeedLive } from "./feed.entity.js"
import type { FeedFrame, FeedPayload } from "./feed.entity.js"
import type { Feed, FeedFailure, FeedFramesOptions } from "./feed.port.js"

type FeedShape = Context.Service.Shape<typeof Feed>
type SessionsShape = Context.Service.Shape<typeof Sessions>

/**
 * A feed as the kit opens it: a fresh one per check, with the sessions that write to the store and the events it
 * follows, released with its scope. `waitMs` is how long the kit waits for a frame the feed owes (a record stored
 * after it started, a heartbeat): 3,000 ms when left out, so a subject builds its feed with a heartbeat and a poll
 * well under it.
 *
 * @public
 */
export interface FeedSubject {
  readonly open: Effect.Effect<{ readonly feed: FeedShape; readonly sessions: SessionsShape }, never, Scope.Scope>
  readonly waitMs?: number
}

/** The kit's own record, so the checks need no record but the session's and this one. */
const note = storedEvent("feed-kit", "note", { data: Schema.Struct({ n: Schema.Int }), skippable: true, tags: ["trace"] })

const OWNER = Owner.make("feed-kit")

/** Every record as a frame named after it, carrying its place: what a check reads a frame back by. */
const everything = (record: StoredEvent) => Effect.succeed(Option.some<FeedPayload>({ event: FeedEvent.make(record.name), data: { seq: record.seq } }))

/** A session of the kit's owner with `turns` turns, each storing the notes given: three turns of one note are records 1 to 9. */
const sessionWith = (sessions: SessionsShape, turns: ReadonlyArray<ReadonlyArray<number>>) => Effect.gen(function* () {
  const session = yield* sessions.create({ owner: OWNER })
  yield* Effect.forEach(turns, (notes) => noted(sessions, session, notes), { concurrency: 1, discard: true })
  return session
})

/** One more turn of `session`, storing its notes. */
const noted = (sessions: SessionsShape, session: SessionId, notes: ReadonlyArray<number>) =>
  sessions.turn(session, (open) => Effect.forEach(notes, (n) => open.append(stored(note, { n })), { concurrency: 1, discard: true }))

const seqsOf = (frames: ReadonlyArray<FeedFrame>): ReadonlyArray<number> => frames.flatMap((frame) => (frame._tag === "FeedRecord" ? [frame.seq] : []))
const isReady = (frame: FeedFrame): boolean => frame._tag === "FeedReady"
const range = (from: number, to: number): ReadonlyArray<number> => Array.from({ length: to - from + 1 }, (_, i) => from + i)
const describe = (frames: ReadonlyArray<FeedFrame>): string => show(frames.map((frame) => (frame._tag === "FeedRecord" ? frame.seq : frame._tag)))

type Frames = Stream.Stream<FeedFrame, FeedFailure>

/** The frames up to the one `until` names, that one included, or what came within `waitMs`. */
const collectUntil = (check: string, frames: Frames, until: (frame: FeedFrame) => boolean, waitMs: number, what: string) =>
  Stream.runCollect(Stream.takeUntil(frames, until)).pipe(
    Effect.map((chunk) => Array.from(chunk)),
    Effect.timeoutOption(waitMs),
    unexpected(check),
    Effect.flatMap(Option.match({ onNone: () => fail(check, `${what} did not come within ${waitMs} ms`), onSome: Effect.succeed })),
  )

const frames = (feed: FeedShape, session: SessionId, after: number, options?: FeedFramesOptions<never, never>): Frames =>
  feed.frames(session, OWNER, Seq.make(after), everything, options)

type Check = (subject: { readonly feed: FeedShape; readonly sessions: SessionsShape }, waitMs: number) => Effect.Effect<void, ConformanceFailure>

const checks: ReadonlyArray<readonly [string, string, Check]> = [
  ["resume", "the records after the cursor, then ready", ({ feed, sessions }, waitMs) => Effect.gen(function* () {
    const session = yield* sessionWith(sessions, [[1], [2], [3]])
    const got = yield* collectUntil("resume", frames(feed, session, 3), isReady, waitMs, "the ready frame")
    yield* expect("resume", show(seqsOf(got)) === show(range(4, 9)), `from cursor 3 of a journal of 9 records the feed sent ${describe(got)}, not records 4 to 9 then ready`)
    yield* expect("resume", got.length === 7, `the feed sent ${describe(got)} before its ready frame`)
  }).pipe(unexpected("resume"))],
  ["order", "every record once, in the journal's order, with no gap", ({ feed, sessions }, waitMs) => Effect.gen(function* () {
    const session = yield* sessionWith(sessions, [[1, 2], [3, 4], [5, 6]])
    const got = yield* collectUntil("order", frames(feed, session, 0), isReady, waitMs, "the ready frame")
    yield* expect("order", show(seqsOf(got)) === show(range(1, 12)), `a journal of 12 records came as ${describe(got)}`)
    const named = got.flatMap((frame) => (frame._tag === "FeedRecord" ? [frame.data["seq"] === frame.seq] : []))
    yield* expect("order", named.every(Boolean), "a record frame's seq is not the place of the record it was projected from")
  }).pipe(unexpected("order"))],
  ["names", "a name filter projects only those records, and the cursor passes the others", ({ feed, sessions }, waitMs) => Effect.gen(function* () {
    const session = yield* sessionWith(sessions, [[1], [2]])
    const got = yield* collectUntil("names", frames(feed, session, 0, { names: [note.name] }), isReady, waitMs, "the ready frame")
    yield* expect("names", show(seqsOf(got)) === show([2, 5]), `asked for ${note.name} alone, the feed sent ${describe(got)}, not records 2 and 5 then ready`)
  }).pipe(unexpected("names"))],
  ["live", "live frames come after ready, in order, with no seq", ({ feed, sessions }, waitMs) => Effect.gen(function* () {
    const session = yield* sessionWith(sessions, [[1]])
    const given = [FeedLive.make({ event: FeedEvent.make("kit.first"), data: { n: 1 } }), FeedLive.make({ event: FeedEvent.make("kit.second"), data: { n: 2 } })]
    const live = Stream.concat(Stream.fromIterable(given), Stream.never)
    const got = yield* collectUntil("live", frames(feed, session, 0, { live }), (frame) => frame._tag === "FeedLive" && frame.event === "kit.second", waitMs, "the second live frame")
    const ready = got.findIndex(isReady)
    const lives = got.flatMap((frame) => (frame._tag === "FeedLive" ? [frame] : []))
    yield* expect("live", ready >= 0 && got.every((frame, at) => frame._tag !== "FeedLive" || at > ready), `a live frame came before the ready frame: ${describe(got)}`)
    yield* expect("live", show(lives) === show(given), `the live frames came as ${show(lives)}, not as given, ${show(given)}`)
    // What the feed gave, as it gave it: a live frame carries its event and data and nothing a cursor could be read from.
    const carried = lives.map((frame) => show(Object.keys(frame).toSorted(Order.String)))
    yield* expect("live", carried.every((keys) => keys === show(["_tag", "data", "event"])), `a live frame carried ${carried.join(", ")}, not its tag, event and data alone`)
    yield* expect("live", show(seqsOf(got)) === show(range(1, 3)), `beside the live frames the records came as ${describe(got)}`)
  }).pipe(unexpected("live"))],
  ["owner", "another owner's session, and one that does not exist, are refused before any frame", ({ feed, sessions }, waitMs) => Effect.gen(function* () {
    const session = yield* sessionWith(sessions, [[1]])
    const cases = [
      { what: "another owner's session", stream: feed.frames(session, Owner.make("someone-else"), Seq.make(0), everything), reason: "NotOwner" },
      { what: "a session that does not exist", stream: feed.frames(SessionId.make("no-such-session"), OWNER, Seq.make(0), everything), reason: "Missing" },
    ]
    yield* Effect.forEach(cases, ({ what, stream, reason }) => Effect.gen(function* () {
      const first = yield* Stream.runHead(stream).pipe(Effect.exit, Effect.timeoutOption(waitMs))
      yield* Option.match(first, {
        onNone: () => fail("owner", `the feed of ${what} sent nothing and was not refused within ${waitMs} ms`),
        onSome: (exit) => Exit.match(exit, {
          onSuccess: (head) => fail("owner", `the feed of ${what} sent ${show(Option.getOrUndefined(head))}`),
          onFailure: () => Option.match(Exit.findErrorOption(exit), {
            onNone: () => fail("owner", `the feed of ${what} ended with no failure`),
            onSome: (error) => expect("owner", error._tag === "FeedRefused" && error.reason === reason, `the feed of ${what} failed with ${error._tag}: ${error.message}, not FeedRefused (${reason})`),
          }),
        }),
      })
    }), { concurrency: 1, discard: true })
  }).pipe(unexpected("owner"))],
  ["heartbeat", "an idle feed sends a heartbeat", ({ feed, sessions }, waitMs) => Effect.gen(function* () {
    const session = yield* sessionWith(sessions, [[1]])
    const got = yield* collectUntil("heartbeat", frames(feed, session, 0), (frame) => frame._tag === "FeedHeartbeat", waitMs, "a heartbeat")
    yield* expect("heartbeat", got.findIndex(isReady) >= 0 && got.findIndex(isReady) < got.length - 1, `the heartbeat came before the ready frame: ${describe(got)}`)
  }).pipe(unexpected("heartbeat"))],
  ["later", "a record stored after the feed started arrives, in order", ({ feed, sessions }, waitMs) => Effect.gen(function* () {
    const session = yield* sessionWith(sessions, [[1]])
    const caughtUp = yield* Deferred.make<void>()
    const followed = frames(feed, session, 0).pipe(Stream.tap((frame) => (isReady(frame) ? Deferred.succeed(caughtUp, undefined) : Effect.void)))
    const following = yield* Effect.forkChild(collectUntil("later", followed, (frame) => frame._tag === "FeedRecord" && frame.seq === 6, waitMs, "record 6, stored after the feed started"))
    // The next turn is stored once the feed has caught up, so its records can only come after the ready frame.
    const ready = yield* Deferred.await(caughtUp).pipe(Effect.timeoutOption(waitMs))
    if (Option.isNone(ready)) return yield* fail("later", `the ready frame did not come within ${waitMs} ms`)
    yield* noted(sessions, session, [2])
    const got = yield* Fiber.join(following)
    const at = got.findIndex(isReady)
    yield* expect("later", show(seqsOf(got)) === show(range(1, 6)), `records 1 to 3 then 4 to 6, stored later, came as ${describe(got)}`)
    yield* expect("later", at >= 0 && seqsOf(got.slice(at)).length === 3, `the records stored later did not come after the ready frame: ${describe(got)}`)
  }).pipe(unexpected("later"))],
]

/**
 * The `Feed` contract as checks (ADR 0039), each on a fresh feed and store: the records after the cursor, then one
 * ready frame (`resume`); every record once, in the journal's order, with no gap, its frame's `seq` its place
 * (`order`); a name filter projects only those records and the cursor passes the others (`names`); live frames come
 * after ready, in order, with no `seq` (`live`); another owner's session and one that does not exist are refused
 * with `FeedRefused` before any frame (`owner`); an idle feed sends a heartbeat (`heartbeat`); a record stored after
 * the feed started arrives, after ready and in order (`later`).
 *
 * @public
 */
export const feedConformance = (subject: FeedSubject): ReadonlyArray<ConformanceCheck> => {
  const waitMs = subject.waitMs ?? 3_000
  return checks.map(([id, name, run]) => ({ id, name, run: Effect.scoped(Effect.flatMap(subject.open, (opened) => run(opened, waitMs))) }))
}
