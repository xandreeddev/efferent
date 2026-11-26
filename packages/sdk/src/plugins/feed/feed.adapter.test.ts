import { describe, expect, test } from "bun:test"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Ref, Schema, Stream } from "effect"
import { Core, JournalStorage, kernel, Owner, Seq, Sessions, stored, storedEvent } from "@xandreed/core"
import type { SessionId, StoredEvent } from "@xandreed/core"
import { FeedEvent, FeedLive } from "../../contracts/feed/feed.entity.js"
import type { FeedFrame, FeedPayload } from "../../contracts/feed/feed.entity.js"
import { feedConformance } from "../../contracts/feed/feed.conformance.js"
import { Feed } from "../../contracts/feed/feed.port.js"
import type { FeedProjection } from "../../contracts/feed/feed.port.js"
import { inProcessJournal } from "../journal-in-process/journal.adapter.js"
import { sessions } from "../session/sessions.adapter.js"
import { feed } from "./feed.adapter.js"
import type { FeedOptions } from "./feed.adapter.js"

const note = storedEvent("feed-test", "note", { data: Schema.Struct({ n: Schema.Int }), skippable: true, tags: ["trace"] })
const owner = Owner.make("reader")
const quick: FeedOptions = { pollMs: 10, maxPollMs: 40, heartbeatMs: 120, maxDurationMs: 10_000 }
/** Polls so slow that only a wake can bring a record within a test's time. */
const slow: FeedOptions = { pollMs: 60_000, maxPollMs: 60_000, heartbeatMs: 60_000, maxDurationMs: 120_000 }

const everything: FeedProjection = (record) => Effect.succeed(Option.some<FeedPayload>({ event: FeedEvent.make(record.name), data: { seq: record.seq } }))
const notesOnly: FeedProjection = (record) => Effect.succeed(record.name === note.name ? Option.some<FeedPayload>({ event: FeedEvent.make("note"), data: { seq: record.seq } }) : Option.none())

/** A feed over the stock journal, sessions and kernel, as a host composes them. */
const stackOf = (options: FeedOptions, storage: Layer.Layer<JournalStorage> = inProcessJournal()) =>
  feed(options).pipe(Layer.provideMerge(sessions()), Layer.provideMerge(storage), Layer.provideMerge(kernel()))

const opened = (options: FeedOptions) => Effect.map(Effect.orDie(Layer.build(stackOf(options))), (built) => ({
  feed: Context.get(built, Feed),
  sessions: Context.get(built, Sessions),
  core: Context.get(built, Core),
}))

const withNotes = (all: Context.Service.Shape<typeof Sessions>, session: SessionId, notes: ReadonlyArray<number>) =>
  all.turn(session, (open) => Effect.forEach(notes, (n) => open.append(stored(note, { n })), { concurrency: 1, discard: true }))

const seqs = (frames: ReadonlyArray<FeedFrame>): ReadonlyArray<number> => frames.flatMap((frame) => (frame._tag === "FeedRecord" ? [frame.seq] : []))
const tags = (frames: ReadonlyArray<FeedFrame>): ReadonlyArray<number | string> => frames.map((frame) => (frame._tag === "FeedRecord" ? frame.seq : frame._tag))
const until = (frames: Stream.Stream<FeedFrame, unknown>, done: (frame: FeedFrame) => boolean) =>
  Stream.runCollect(Stream.takeUntil(frames, done)).pipe(Effect.map((chunk) => Array.from(chunk)), Effect.timeout("3 seconds"))
const run = <A, E>(effect: Effect.Effect<A, E, import("effect").Scope.Scope>) => Effect.runPromise(Effect.scoped(effect))

describe("feed", () => {
  for (const check of feedConformance({ open: Effect.map(opened(quick), ({ feed, sessions }) => ({ feed, sessions })), waitMs: 2_000 })) {
    test(`kit: ${check.id}: ${check.name}`, async () => {
      await Effect.runPromise(check.run)
    })
  }

  test("a record stored while the first read runs wakes the feed at once: it follows before it reads", async () => {
    // A store whose first read, once it has its answer, has a turn stored and announced before it returns that
    // answer: the record is in no read the feed has made, and with polls a minute apart only the wake brings it.
    const got = await run(Effect.gen(function* () {
      const reads = yield* Ref.make(0)
      const storedLater = yield* Deferred.make<void>()
      const base = yield* Effect.orDie(Layer.build(sessions().pipe(Layer.provideMerge(inProcessJournal()), Layer.provideMerge(kernel()))))
      const all = Context.get(base, Sessions)
      const inner = Context.get(base, JournalStorage)
      const session = yield* all.create({ owner })
      yield* withNotes(all, session, [1])
      const watched = JournalStorage.of({
        ...inner,
        read: (id, from) => Effect.tap(inner.read(id, from), () => Effect.flatMap(Ref.getAndUpdate(reads, (n) => n + 1), (n) =>
          n === 0 ? Effect.andThen(Effect.orDie(withNotes(all, session, [2])), Deferred.succeed(storedLater, undefined)) : Effect.void)),
      })
      const following = yield* Effect.orDie(Layer.build(feed(slow).pipe(Layer.provide(Layer.succeed(JournalStorage, watched)), Layer.provide(Layer.succeed(Core, Context.get(base, Core))))))
      return yield* until(Context.get(following, Feed).frames(session, owner, Seq.make(0), everything), (frame) => frame._tag === "FeedRecord" && frame.seq === 6)
    }))
    expect(tags(got)).toEqual([1, 2, 3, "FeedReady", 4, 5, 6])
  })

  test("a record stored after the feed caught up comes at once, long before the next poll", async () => {
    const got = await run(Effect.gen(function* () {
      const { feed, sessions: all } = yield* opened(slow)
      const session = yield* all.create({ owner })
      const caughtUp = yield* Deferred.make<void>()
      const frames = feed.frames(session, owner, Seq.make(0), everything).pipe(Stream.tap((frame) => (frame._tag === "FeedReady" ? Deferred.succeed(caughtUp, undefined) : Effect.void)))
      const following = yield* Effect.forkChild(until(frames, (frame) => frame._tag === "FeedRecord" && frame.seq === 3))
      yield* Deferred.await(caughtUp)
      yield* withNotes(all, session, [1])
      return yield* Fiber.join(following)
    }))
    expect(tags(got)).toEqual(["FeedReady", 1, 2, 3])
  })

  test("a record another process stored, which this one never announces, comes by polling", async () => {
    const got = await run(Effect.gen(function* () {
      // Two stacks over one journal: the writer's announcements reach its own kernel, never the feed's.
      const storage = yield* Effect.orDie(Layer.build(inProcessJournal()))
      const shared = Layer.succeed(JournalStorage, Context.get(storage, JournalStorage))
      const writer = Context.get(yield* Effect.orDie(Layer.build(sessions().pipe(Layer.provide(shared), Layer.provide(kernel())))), Sessions)
      const reader = Context.get(yield* Effect.orDie(Layer.build(feed(quick).pipe(Layer.provide(shared), Layer.provide(kernel())))), Feed)
      const session = yield* writer.create({ owner })
      const caughtUp = yield* Deferred.make<void>()
      const frames = reader.frames(session, owner, Seq.make(0), everything).pipe(Stream.tap((frame) => (frame._tag === "FeedReady" ? Deferred.succeed(caughtUp, undefined) : Effect.void)))
      const following = yield* Effect.forkChild(until(frames, (frame) => frame._tag === "FeedRecord" && frame.seq === 3))
      yield* Deferred.await(caughtUp)
      yield* withNotes(writer, session, [1])
      return yield* Fiber.join(following)
    }))
    expect(seqs(got)).toEqual([1, 2, 3])
  })

  test("the projection's none passes a record, and the cursor moves past it", async () => {
    const got = await run(Effect.gen(function* () {
      const { feed, sessions: all } = yield* opened(quick)
      const session = yield* all.create({ owner })
      yield* withNotes(all, session, [1, 2])
      const following = yield* Effect.forkChild(until(feed.frames(session, owner, Seq.make(0), notesOnly), (frame) => frame._tag === "FeedRecord" && frame.seq === 6))
      yield* Effect.sleep("50 millis")
      yield* withNotes(all, session, [3])
      return yield* Fiber.join(following)
    }))
    // Records 1 to 4 are the first turn (its start, two notes, its end); 5 to 7 the second, its note 6.
    expect(tags(got).filter((tag) => tag !== "FeedHeartbeat")).toEqual([2, 3, "FeedReady", 6])
  })

  test("a feed ends after its longest duration", async () => {
    const got = await run(Effect.gen(function* () {
      const { feed, sessions: all } = yield* opened({ ...quick, maxDurationMs: 150 })
      const session = yield* all.create({ owner })
      yield* withNotes(all, session, [1])
      return yield* Stream.runCollect(feed.frames(session, owner, Seq.make(0), everything)).pipe(Effect.map((chunk) => Array.from(chunk)), Effect.timeout("2 seconds"))
    }))
    expect(tags(got).slice(0, 4)).toEqual([1, 2, 3, "FeedReady"])
    expect(tags(got).slice(4).every((tag) => tag === "FeedHeartbeat")).toBe(true)
  })

  test("a cursor at the end sends ready alone; a cursor past it waits for records past it", async () => {
    const got = await run(Effect.gen(function* () {
      const { feed, sessions: all } = yield* opened(quick)
      const session = yield* all.create({ owner })
      yield* withNotes(all, session, [1])
      const atEnd = yield* until(feed.frames(session, owner, Seq.make(3), everything), (frame) => frame._tag === "FeedReady")
      const past = yield* until(feed.frames(session, owner, Seq.make(5), everything), (frame) => frame._tag === "FeedReady")
      return { atEnd: tags(atEnd), past: tags(past) }
    }))
    expect(got).toEqual({ atEnd: ["FeedReady"], past: ["FeedReady"] })
  })

  test("a live stream that ends leaves the journal side following; one that fails fails the feed", async () => {
    const got = await run(Effect.gen(function* () {
      const { feed, sessions: all } = yield* opened(quick)
      const session = yield* all.create({ owner })
      yield* withNotes(all, session, [1])
      const live = FeedLive.make({ event: FeedEvent.make("live.only"), data: {} })
      const following = yield* Effect.forkChild(until(feed.frames(session, owner, Seq.make(0), everything, { live: Stream.make(live) }), (frame) => frame._tag === "FeedRecord" && frame.seq === 6))
      yield* Effect.sleep("50 millis")
      yield* withNotes(all, session, [2])
      const ended = yield* Fiber.join(following)
      const failed = yield* Stream.runCollect(feed.frames(session, owner, Seq.make(0), everything, { live: Stream.fail("the host's live source failed") })).pipe(Effect.timeout("2 seconds"), Effect.flip)
      return { ended: tags(ended).filter((tag) => tag !== "FeedHeartbeat").map((tag) => (tag === "FeedLive" ? "live" : tag)), failed }
    }))
    expect(got.ended).toEqual([1, 2, 3, "FeedReady", "live", 4, 5, 6])
    expect(got.failed).toBe("the host's live source failed")
  })

  test("a projection whose payload no feed can send fails the feed, never the wire", async () => {
    const failure = await run(Effect.gen(function* () {
      const { feed, sessions: all } = yield* opened(quick)
      const session = yield* all.create({ owner })
      yield* withNotes(all, session, [1])
      // A payload built by hand around the schema's check, as untyped code could: a name that would end its line.
      const injected: FeedProjection = (record: StoredEvent) => Effect.succeed(Option.some({ event: "note\nid: 99" as FeedEvent, data: { seq: record.seq } }))
      return yield* Stream.runCollect(feed.frames(session, owner, Seq.make(0), injected)).pipe(Effect.timeout("2 seconds"), Effect.flip)
    }))
    expect(failure._tag).toBe("FeedPayloadInvalid")
  })

  test("the projection runs with the services provided to the stream", async () => {
    const Viewer = Context.Reference<string>("feed-test/Viewer", { defaultValue: () => "nobody" })
    const viewing: FeedProjection = (record) => Effect.gen(function* () {
      const viewer = yield* Viewer
      return Option.some<FeedPayload>({ event: FeedEvent.make("seen"), data: { viewer, seq: record.seq } })
    })
    const got = await run(Effect.gen(function* () {
      const { feed, sessions: all } = yield* opened(quick)
      const session = yield* all.create({ owner })
      yield* withNotes(all, session, [1])
      return yield* until(feed.frames(session, owner, Seq.make(0), viewing).pipe(Stream.provideService(Viewer, "guest")), (frame) => frame._tag === "FeedReady")
    }))
    expect(got.flatMap((frame) => (frame._tag === "FeedRecord" ? [frame.data["viewer"]] : []))).toEqual(["guest", "guest", "guest"])
  })

  test("options that are none die where the layer is built", async () => {
    const built = (options: FeedOptions) => Effect.runPromise(Effect.scoped(Effect.exit(Layer.build(stackOf(options)))))
    for (const options of [{ pollMs: 0 }, { heartbeatMs: 1.5 }, { maxDurationMs: -1 }, { pollMs: 500, maxPollMs: 100 }]) {
      const exit = await built(options)
      expect(Exit.hasDies(exit)).toBe(true)
    }
    expect(Exit.isSuccess(await built({ pollMs: 5 }))).toBe(true)
  })
})
