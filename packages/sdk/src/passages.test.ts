import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Layer, Option } from "effect"
import type { Context } from "effect"
import type { Owner } from "@xandreed/core"
import { Embedder, findPassages, indexPassages, inMemoryPassages, OwnerId, PassageSource, PassageStore, recordedEmbedder } from "./index.js"

/*
 * A document's passages (ADR 0047), as a host indexes and finds them: cut, embedded and put in one step, then found by
 * meaning and by words, fused by rank, and by words alone when the embedder fails.
 */

const ana = OwnerId.make("owner-a")
const manual = PassageSource.make("house-manual")
const TEXT = "The boiler is serviced every October. The spare key is under the blue pot."

const embedder = recordedEmbedder({
  model: "passages-model",
  vectors: {
    query: { "Where is the key hidden?": [0.2, 1], key: [0.2, 1] },
    passage: { "The boiler is serviced every October.": [1, 0], "The spare key is under the blue pot.": [0, 1] },
  },
})
const stack = Layer.mergeAll(embedder, inMemoryPassages())

describe("a document's passages", () => {
  test("indexed: cut, embedded and put; found by meaning and by words, fused by rank", async () => {
    const { count, found, listed } = await Effect.runPromise(Effect.gen(function* () {
      const count = yield* indexPassages(ana, manual, TEXT, { size: 40, overlap: 0 })
      const found = yield* findPassages(ana, "Where is the key hidden?", { limit: 2 })
      const listed = yield* Effect.flatMap(PassageStore, (store) => store.sources(ana))
      return { count, found, listed }
    }).pipe(Effect.provide(stack), Effect.orDie))
    expect(count).toBe(2)
    expect(listed).toEqual([manual])
    expect<unknown>(found.found.map((one) => one.text)).toEqual(["The spare key is under the blue pot.", "The boiler is serviced every October."])
    expect(found.found[0]?.meaning).toEqual(Option.some({ place: 0, cosine: expect.any(Number) }))
    expect(found.found[0]?.words).toEqual(Option.some({ place: 0, score: 3 }))
    expect(found.skipped).toEqual(Option.none())
  })

  test("an embedder that fails a query costs the list by meaning, and says why; one that fails the passages leaves the source as it was", async () => {
    const { byWords, failed, kept } = await Effect.runPromise(Effect.gen(function* () {
      yield* indexPassages(ana, manual, TEXT, { size: 40, overlap: 0 })
      const byWords = yield* findPassages(ana, "Is the boiler serviced?")
      const failed = yield* Effect.exit(indexPassages(ana, manual, "A text no vector was recorded for."))
      const kept = yield* findPassages(ana, "boiler")
      return { byWords, failed, kept }
    }).pipe(Effect.provide(stack), Effect.orDie))
    expect<unknown>(byWords.found.map((one) => one.text)).toEqual(["The boiler is serviced every October.", "The spare key is under the blue pot."])
    expect(Option.isSome(byWords.skipped)).toBe(true)
    expect(byWords.found.every((one) => Option.isNone(one.meaning))).toBe(true)
    expect(Exit.isFailure(failed)).toBe(true)
    expect<unknown>(kept.found.map((one) => one.text)).toEqual(["The boiler is serviced every October."])
  })

  test("a blank query finds nothing, and asks the embedder nothing; an embedder returning no vector for a query dies", async () => {
    const found = await Effect.runPromise(findPassages(ana, "  ").pipe(Effect.provide(stack), Effect.orDie))
    expect(found).toEqual({ found: [], skipped: Option.none() })
    const broken = Layer.succeed(Embedder, Embedder.of({ model: "broken", embed: () => Effect.succeed([]) }))
    const exit = await Effect.runPromise(Effect.exit(findPassages(ana, "key").pipe(Effect.provide(Layer.merge(broken, inMemoryPassages())))))
    expect(Exit.isFailure(exit)).toBe(true)
  })

  test("the owner's passages erased while a document is embedded: its put is refused, and nothing of it is put back", async () => {
    const { indexed, listed } = await Effect.runPromise(Effect.gen(function* () {
      const embedding = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      // The embedder says when it is asked, and answers once released.
      const held = Layer.effect(Embedder, Effect.map(Embedder, (inner) => Embedder.of({
        model: inner.model,
        embed: (texts, as) => Effect.andThen(Effect.andThen(Deferred.succeed(embedding, undefined), Deferred.await(release)), inner.embed(texts, as)),
      }))).pipe(Layer.provide(embedder))
      return yield* Effect.gen(function* () {
        const indexing = yield* Effect.forkChild(Effect.result(indexPassages(ana, manual, TEXT, { size: 40, overlap: 0 })))
        yield* Deferred.await(embedding)
        yield* Effect.flatMap(PassageStore, (store) => store.erase(ana))
        yield* Deferred.succeed(release, undefined)
        const indexed = yield* Fiber.join(indexing)
        const listed = yield* Effect.flatMap(PassageStore, (store) => store.sources(ana))
        return { indexed, listed }
      }).pipe(Effect.provide(Layer.mergeAll(held, inMemoryPassages())))
    }).pipe(Effect.orDie))
    expect(indexed._tag === "Failure" && indexed.failure._tag === "PassagesRefused" ? indexed.failure.reason : indexed._tag).toBe("erased")
    expect(listed).toEqual([])
  })

  test.each(["replace", "erase and replace"])("both rankings use one snapshot across a concurrent %s", async (change) => {
    const result = await Effect.runPromise(Effect.gen(function* () {
      const store = yield* PassageStore
      const old = "The boiler is serviced every October."
      const next = "The spare key is under the blue pot."
      yield* indexPassages(ana, manual, old)
      // Replace immediately after the first read, before the use case can make any second read.
      const replace = Effect.gen(function* () {
        if (change === "erase and replace") yield* store.erase(ana, manual)
        yield* indexPassages(ana, manual, next)
      }).pipe(Effect.orDie)
      const during = yield* findPassages(ana, "key").pipe(Effect.provideService(PassageStore, {
        ...store,
        nearest: (...args) => store.nearest(...args).pipe(Effect.tap(() => replace)),
        hybrid: (...args) => store.hybrid(...args).pipe(Effect.tap(() => replace)),
      }))
      const after = yield* findPassages(ana, "key")
      return [during, after].map((answer) => answer.found.map((row) => [row.text, Option.isSome(row.words)]))
    }).pipe(Effect.provide(stack), Effect.orDie))
    expect<unknown>(result).toEqual([[["The boiler is serviced every October.", false]], [["The spare key is under the blue pot.", true]]])
  })

  test("a queued document read is covered by the generation check before embedding", async () => {
    const result = await Effect.runPromise(Effect.gen(function* () {
      const store = yield* PassageStore
      const read = Effect.as(store.erase(ana, manual), TEXT)
      const attempted = yield* Effect.result(indexPassages(ana, manual, read, { size: 40, overlap: 0 }))
      return [attempted, yield* store.sources(ana)]
    }).pipe(Effect.provide(stack), Effect.orDie))
    expect(result).toMatchObject([{ _tag: "Failure", failure: { reason: "erased" } }, []])
  })

  test("type-level: every call that keeps or finds an owner's passages takes an OwnerId, never a session's owner", () => {
    type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
    type Store = Context.Service.Shape<typeof PassageStore>
    const owners: ReadonlyArray<true> = [
      true satisfies Same<Parameters<Store["generation"]>[0], OwnerId>,
      true satisfies Same<Parameters<Store["put"]>[0], OwnerId>,
      true satisfies Same<Parameters<Store["nearest"]>[0], OwnerId>,
      true satisfies Same<Parameters<Store["hybrid"]>[0], OwnerId>,
      true satisfies Same<Parameters<Store["matching"]>[0], OwnerId>,
      true satisfies Same<Parameters<Store["sources"]>[0], OwnerId>,
      true satisfies Same<Parameters<Store["erase"]>[0], OwnerId>,
      true satisfies Same<Parameters<typeof indexPassages>[0], OwnerId>,
      true satisfies Same<Parameters<typeof findPassages>[0], OwnerId>,
    ]
    // A session's owner is no owner of passages: it may hold a surrogate alone, or be a plugin's.
    // Every OwnerId, however, is trimmed and non-empty, and is an Owner where Sessions, Feed or SessionIndex asks for one.
    const notTaken: Same<Owner extends OwnerId ? true : false, false> = true
    const isOwner: Same<OwnerId extends Owner ? true : false, true> = true
    expect([...owners, notTaken, isOwner]).toEqual(Array.from({ length: 11 }, () => true))
  })
})
