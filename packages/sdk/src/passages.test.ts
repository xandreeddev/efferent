import { describe, expect, test } from "bun:test"
import { Effect, Exit, Layer, Option } from "effect"
import { Owner } from "@xandreed/core"
import { findPassages, indexPassages, inMemoryPassages, PassageSource, PassageStore, recordedEmbedder } from "./index.js"

/*
 * A document's passages (ADR 0047), as a host indexes and finds them: cut, embedded and put in one step, then found by
 * meaning and by words, fused by rank, and by words alone when the embedder fails.
 */

const ana = Owner.make("ana")
const manual = PassageSource.make("house-manual")
const TEXT = "The boiler is serviced every October. The spare key is under the blue pot."

const embedder = recordedEmbedder({
  model: "passages-model",
  vectors: {
    query: { "Where is the key hidden?": [0.2, 1] },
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

  test("a blank query finds nothing, and asks the embedder nothing", async () => {
    const found = await Effect.runPromise(findPassages(ana, "  ").pipe(Effect.provide(stack), Effect.orDie))
    expect(found).toEqual({ found: [], skipped: Option.none() })
  })
})
