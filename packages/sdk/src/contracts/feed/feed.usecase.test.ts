import { describe, expect, test } from "bun:test"
import { Context, Deferred, Effect, Fiber, Layer, Ref, Stream } from "effect"
import { JournalStorage, JournalStorageError, kernel, Owner, Seq, SessionId, Sessions } from "@xandreed/core"
import { inProcessJournal } from "../../plugins/journal-in-process/journal.adapter.js"
import { sessions } from "../../plugins/session/sessions.adapter.js"
import { FeedEvent, FeedLive, FeedReady, FeedRecord, FeedRefused, ssePreamble } from "./feed.entity.js"
import type { FeedFrame } from "./feed.entity.js"
import type { SsePeer } from "./feed.port.js"
import { ownedJournal, serveSse } from "./feed.usecase.js"

/** A peer that keeps what it was sent, how often it was ended, and the statuses it was refused with. */
const recording = (closed: Effect.Effect<void> = Effect.never) => Effect.gen(function* () {
  const written = yield* Ref.make<ReadonlyArray<string>>([])
  const ended = yield* Ref.make(0)
  const refusedWith = yield* Ref.make<ReadonlyArray<number>>([])
  const peer: SsePeer = {
    write: (chunk) => Ref.update(written, (all) => [...all, chunk]),
    closed,
    end: Ref.update(ended, (n) => n + 1),
    refuse: (status) => Ref.update(refusedWith, (all) => [...all, status]),
  }
  return { peer, written: Ref.get(written), ended: Ref.get(ended), refusedWith: Ref.get(refusedWith) }
})

const frames: ReadonlyArray<FeedFrame> = [
  FeedRecord.make({ seq: Seq.make(12), event: FeedEvent.make("note.kept"), data: { notes: 2 } }),
  FeedLive.make({ event: FeedEvent.make("reply.part"), data: { words: "Good mor" } }),
  FeedReady.make({}),
]
const refused = new FeedRefused({ reason: "NotOwner", session: SessionId.make("s"), message: "not this owner's" })

describe("serveSse", () => {
  test("the preamble, a block per frame, then the end, once", async () => {
    const got = await Effect.runPromise(Effect.gen(function* () {
      const { peer, written, ended } = yield* recording()
      yield* serveSse(Stream.fromIterable(frames), peer)
      return { written: yield* written, ended: yield* ended }
    }))
    expect(got).toEqual({
      written: [ssePreamble, `id: 12\nevent: note.kept\ndata: {"notes":2}\n\n`, `event: reply.part\ndata: {"words":"Good mor"}\n\n`, "event: ready\ndata: {}\n\n"],
      ended: 1,
    })
  })

  test("a feed that fails before its first frame writes no stream: the response is answered with a status, and the failure is the call's", async () => {
    const answered = (failing: Stream.Stream<FeedFrame, unknown>) => Effect.runPromise(Effect.gen(function* () {
      const { peer, written, ended, refusedWith } = yield* recording()
      const failure = yield* Effect.flip(serveSse(failing, peer))
      return { failure, written: yield* written, ended: yield* ended, refusedWith: yield* refusedWith }
    }))
    expect(await answered(Stream.fail(refused))).toEqual({ failure: refused, written: [], ended: 0, refusedWith: [403] })
    const unreachable = new JournalStorageError({ reason: "Unavailable", message: "the store is down" })
    expect(await answered(Stream.fail(unreachable))).toEqual({ failure: unreachable, written: [], ended: 0, refusedWith: [503] })
    expect(await answered(Stream.fail("the projection failed"))).toEqual({ failure: "the projection failed", written: [], ended: 0, refusedWith: [500] })
  })

  test("a feed that fails after a frame ends the response, then fails with what it failed with", async () => {
    const got = await Effect.runPromise(Effect.gen(function* () {
      const { peer, written, ended } = yield* recording()
      const failure = yield* Effect.flip(serveSse(Stream.concat(Stream.make(FeedReady.make({})), Stream.fail("the store went away")), peer))
      return { failure, written: (yield* written).length, ended: yield* ended }
    }))
    expect(got).toEqual({ failure: "the store went away", written: 2, ended: 1 })
  })

  test("a client that leaves stops the frames, and is never ended", async () => {
    const got = await Effect.runPromise(Effect.gen(function* () {
      const left = yield* Deferred.make<void>()
      const { peer, written, ended } = yield* recording(Deferred.await(left))
      const serving = yield* Effect.forkChild(serveSse(Stream.concat(Stream.fromIterable(frames), Stream.never), peer))
      yield* Effect.sleep("20 millis")
      yield* Deferred.succeed(left, undefined)
      yield* Fiber.join(serving)
      return { written: (yield* written).length, ended: yield* ended }
    }))
    expect(got).toEqual({ written: 4, ended: 0 })
  })
})

describe("ownedJournal", () => {
  test("the journal for its owner; another owner's and a missing session are refused", async () => {
    const got = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const built = yield* Effect.orDie(Layer.build(sessions().pipe(Layer.provideMerge(inProcessJournal()), Layer.provideMerge(kernel()))))
      const all = Context.get(built, Sessions)
      const session = yield* all.create({ owner: "reader" })
      yield* all.turn(session, () => Effect.void)
      const read = (id: SessionId, owner: string, from?: Seq) => ownedJournal(id, Owner.make(owner), from).pipe(Effect.provideService(JournalStorage, Context.get(built, JournalStorage)))
      const whole = yield* read(session, "reader")
      const tail = yield* read(session, "reader", Seq.make(2))
      const other = yield* Effect.flip(read(session, "someone-else"))
      const missing = yield* Effect.flip(read(SessionId.make("no-such-session"), "reader"))
      return { whole: whole.events.map((event): number => event.seq), tail: tail.events.map((event): number => event.seq), other: other._tag === "FeedRefused" ? other.reason : other._tag, missing: missing._tag === "FeedRefused" ? missing.reason : missing._tag }
    })))
    expect(got).toEqual({ whole: [1, 2], tail: [2], other: "NotOwner", missing: "Missing" })
  })
})
