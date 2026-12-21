import { describe, expect, test } from "bun:test"
import { Clock, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Ref, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { Core, JournalStorage, kernel, Owner, Seq, Sessions, stored, storedEvent } from "@xandreed/core"
import type { SessionId, StoredEvent } from "@xandreed/core"
import { FEED_PAGE, FeedEvent, FeedLive } from "../../contracts/feed/feed.entity.js"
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
/** The frames, the ready frame settling `caughtUp` as it passes. */
const signalling = <E, R>(frames: Stream.Stream<FeedFrame, E, R>, caughtUp: Deferred.Deferred<void>) =>
  frames.pipe(Stream.tap((frame) => (frame._tag === "FeedReady" ? Deferred.succeed(caughtUp, undefined) : Effect.void)))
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
        read: (id, from, readOptions) => Effect.tap(inner.read(id, from, readOptions), () => Effect.flatMap(Ref.getAndUpdate(reads, (n) => n + 1), (n) =>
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
      const caughtUp = yield* Deferred.make<void>()
      const following = yield* Effect.forkChild(until(signalling(feed.frames(session, owner, Seq.make(0), notesOnly), caughtUp), (frame) => frame._tag === "FeedRecord" && frame.seq === 6))
      yield* Deferred.await(caughtUp)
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

  test("a heartbeat comes heartbeatMs after the last frame of any kind, not at the next poll", async () => {
    // Polls a second apart and a heartbeat due after a second and a half, on a clock the test moves.
    const stamped = (live: boolean) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { feed, sessions: all } = yield* opened({ pollMs: 1_000, maxPollMs: 1_000, heartbeatMs: 1_500, maxDurationMs: 60_000 })
      const session = yield* all.create({ owner })
      yield* withNotes(all, session, [1])
      const said = Stream.concat(Stream.fromEffect(Effect.as(Effect.sleep("1 second"), FeedLive.make({ event: FeedEvent.make("live.once"), data: {} }))), Stream.never)
      const caughtUp = yield* Deferred.make<void>()
      const following = yield* Effect.forkChild(signalling(feed.frames(session, owner, Seq.make(0), everything, live ? { live: said } : {}), caughtUp).pipe(
        Stream.mapEffect((frame) => Effect.map(Clock.currentTimeMillis, (at) => `${frame._tag === "FeedRecord" ? frame.seq : frame._tag}@${at}`)),
        Stream.takeUntil((line) => line.startsWith("FeedHeartbeat")),
        Stream.runCollect,
      ))
      // The clock moves only once the ready frame was read, at 0.
      yield* Deferred.await(caughtUp)
      for (let step = 0; step < 40; step++) yield* TestClock.adjust("100 millis")
      return Array.from(yield* Fiber.join(following))
    })).pipe(Effect.provide(TestClock.layer())))
    // With polls alone it would come at 2000, the first poll after it was due.
    expect(await stamped(false)).toEqual(["1@0", "2@0", "3@0", "FeedReady@0", "FeedHeartbeat@1500"])
    // A live frame is a frame: the quiet starts again from it.
    expect(await stamped(true)).toEqual(["1@0", "2@0", "3@0", "FeedReady@0", "FeedLive@1000", "FeedHeartbeat@2500"])
  })

  test("a cursor at the end sends ready alone; a cursor past it sends nothing until records past it are stored", async () => {
    const got = await run(Effect.gen(function* () {
      const { feed, sessions: all } = yield* opened(quick)
      const session = yield* all.create({ owner })
      yield* withNotes(all, session, [1])
      const atEnd = yield* until(feed.frames(session, owner, Seq.make(3), everything), (frame) => frame._tag === "FeedReady")
      // Cursor 5 of a journal of 3: the next turn stores 4 to 6, and only 6 is past the cursor.
      const caughtUp = yield* Deferred.make<void>()
      const following = yield* Effect.forkChild(until(signalling(feed.frames(session, owner, Seq.make(5), everything), caughtUp), (frame) => frame._tag === "FeedRecord"))
      yield* Deferred.await(caughtUp)
      yield* withNotes(all, session, [2])
      const past = yield* Fiber.join(following)
      return { atEnd: tags(atEnd), past: tags(past).filter((tag) => tag !== "FeedHeartbeat") }
    }))
    expect(got).toEqual({ atEnd: ["FeedReady"], past: ["FeedReady", 6] })
  })

  test("a changed header or a truncated continuation stops catch-up before replacement records or ready", async () => {
    const observed = await run(Effect.gen(function* () {
      const base = yield* Layer.build(stackOf(quick))
      const all = Context.get(base, Sessions)
      const inner = Context.get(base, JournalStorage)
      const session = yield* all.create({ owner })
      yield* withNotes(all, session, [1])
      return yield* Effect.forEach(["replaced", "truncated"], (change) => Effect.gen(function* () {
        const watched = JournalStorage.of({
          ...inner,
          read: (id, from) => Effect.map(inner.read(id, from, { limit: 1 }), (page) => {
            if (from === 1) return page
            return change === "replaced"
              ? { ...page, header: { ...page.header, createdAt: page.header.createdAt + 1 } }
              : { ...page, events: [], last: Seq.make(1) }
          }),
        })
        const built = yield* Layer.build(feed(quick).pipe(Layer.provide(Layer.succeed(JournalStorage, watched)), Layer.provide(Layer.succeed(Core, Context.get(base, Core)))))
        const seen: Array<FeedFrame> = []
        const failure = yield* Context.get(built, Feed).frames(session, owner, Seq.make(0), everything).pipe(
          Stream.takeUntil((frame) => frame._tag === "FeedReady"),
          Stream.runForEach((frame) => Effect.sync(() => { seen.push(frame) })),
          Effect.flip,
        )
        return [tags(seen), failure._tag]
      }), { concurrency: 1 })
    }))
    expect(observed).toEqual([[[1], "JournalStorageError"], [[1], "JournalStorageError"]])
  })

  test("a long journal is projected and sent a page at a time", async () => {
    const got = await run(Effect.gen(function* () {
      const base = yield* Layer.build(stackOf(quick))
      const all = Context.get(base, Sessions)
      const inner = Context.get(base, JournalStorage)
      const pages = yield* Ref.make<ReadonlyArray<number>>([])
      const watched = JournalStorage.of({
        ...inner,
        read: (...args) => Effect.tap(inner.read(...args), (read) => Ref.update(pages, (sizes) => [...sizes, read.events.length])),
      })
      const built = yield* Layer.build(feed(quick).pipe(Layer.provide(Layer.succeed(JournalStorage, watched)), Layer.provide(Layer.succeed(Core, Context.get(base, Core)))))
      const following = Context.get(built, Feed)
      const session = yield* all.create({ owner })
      yield* withNotes(all, session, Array.from({ length: 1_200 }, (_, n) => n))
      const projected = yield* Ref.make(0)
      const counting: FeedProjection = (record) => Effect.andThen(Ref.update(projected, (n) => n + 1), everything(record))
      // The first frame is out once its page was projected, not the whole journal.
      yield* Stream.runHead(following.frames(session, owner, Seq.make(0), counting))
      const atFirst = yield* Ref.get(projected)
      const firstRead = yield* Ref.getAndSet(pages, [])
      const whole = yield* until(following.frames(session, owner, Seq.make(0), everything), (frame) => frame._tag === "FeedReady")
      return { atFirst, firstRead, pages: yield* Ref.get(pages), seqs: seqs(whole), last: tags(whole).at(-1) }
    }))
    expect(got.atFirst).toBe(FEED_PAGE)
    expect(got.firstRead).toEqual([500])
    expect(got.pages).toEqual([500, 500, 202])
    expect(got.seqs).toEqual(Array.from({ length: 1_202 }, (_, n) => n + 1))
    expect(got.last).toBe("FeedReady")
  })

  test("the host's live stream is followed only once the owner check passed", async () => {
    const pulled = await run(Effect.gen(function* () {
      const { feed, sessions: all } = yield* opened(quick)
      const session = yield* all.create({ owner })
      yield* withNotes(all, session, [1])
      const pulls = yield* Ref.make(0)
      const live = Stream.fromEffect(Effect.as(Ref.update(pulls, (n) => n + 1), FeedLive.make({ event: FeedEvent.make("live.only"), data: {} })))
      const failure = yield* Stream.runCollect(feed.frames(session, Owner.make("someone-else"), Seq.make(0), everything, { live })).pipe(Effect.timeout("2 seconds"), Effect.flip)
      return { failure: failure._tag, pulls: yield* Ref.get(pulls) }
    }))
    expect(pulled).toEqual({ failure: "FeedRefused", pulls: 0 })
  })

  test("a live stream that ends leaves the journal side following; one that fails fails the feed", async () => {
    const got = await run(Effect.gen(function* () {
      const { feed, sessions: all } = yield* opened(quick)
      const session = yield* all.create({ owner })
      yield* withNotes(all, session, [1])
      const live = FeedLive.make({ event: FeedEvent.make("live.only"), data: {} })
      const liveSent = yield* Deferred.make<void>()
      const frames = feed.frames(session, owner, Seq.make(0), everything, { live: Stream.make(live) }).pipe(
        Stream.tap((frame) => (frame._tag === "FeedLive" ? Deferred.succeed(liveSent, undefined) : Effect.void)))
      const following = yield* Effect.forkChild(until(frames, (frame) => frame._tag === "FeedRecord" && frame.seq === 6))
      yield* Deferred.await(liveSent)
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
    for (const options of [{ pollMs: 0 }, { heartbeatMs: 1.5 }, { maxDurationMs: -1 }, { pollMs: 500, maxPollMs: 100 }, { maxPollMs: 5_000, heartbeatMs: 4_000 }]) {
      const exit = await built(options)
      expect(Exit.hasDies(exit)).toBe(true)
    }
    expect(Exit.isSuccess(await built({ pollMs: 5 }))).toBe(true)
  })

  test("a journal truncated behind the feed's cursor after FeedReady fails the stream rather than hanging", async () => {
    const failure = await run(Effect.gen(function* () {
      const base = yield* Effect.orDie(Layer.build(sessions().pipe(Layer.provideMerge(inProcessJournal()), Layer.provideMerge(kernel()))))
      const all = Context.get(base, Sessions)
      const inner = Context.get(base, JournalStorage)
      const session = yield* all.create({ owner })
      yield* withNotes(all, session, [1, 2])
      const truncated = yield* Ref.make(false)
      const shrinking = JournalStorage.of({
        ...inner,
        read: (id, from, readOptions) => Effect.flatMap(Ref.get(truncated), (cut) =>
          cut
            ? Effect.map(inner.read(id), (journal) => ({ header: journal.header, events: [], last: Seq.make(1) }))
            : inner.read(id, from, readOptions)),
      })
      const following = Context.get(
        yield* Effect.orDie(Layer.build(feed(quick).pipe(Layer.provide(Layer.succeed(JournalStorage, shrinking)), Layer.provide(Layer.succeed(Core, Context.get(base, Core)))))),
        Feed,
      )
      const caughtUp = yield* Deferred.make<void>()
      const fiber = yield* Effect.forkChild(Stream.runCollect(signalling(following.frames(session, owner, Seq.make(0), everything), caughtUp)))
      yield* Deferred.await(caughtUp)
      yield* Ref.set(truncated, true)
      return yield* Fiber.join(fiber).pipe(Effect.timeout("2 seconds"), Effect.flip)
    }))
    expect([failure._tag, "reason" in failure ? failure.reason : ""]).toEqual(["JournalStorageError", "SessionMissing"])
  })
})
