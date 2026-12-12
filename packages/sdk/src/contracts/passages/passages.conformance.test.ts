import { describe, expect, test } from "bun:test"
import { Array as Arr, Context, Effect, Layer, Order } from "effect"
import type { ConformanceCheck } from "@xandreed/core"
import { OwnerId } from "../erasure/erasure.entity.js"
import { inMemoryPassages } from "../../plugins/passages-in-memory/in-memory-passages.adapter.js"
import { passageStoreConformance } from "./passages.conformance.js"
import type { PassageStoreSubject } from "./passages.conformance.js"
import { PassageStore } from "./passages.port.js"

/*
 * The passage store kit (ADR 0047): its checks, the store in memory passing them, and a careless store for each check
 * that fails it and no other.
 */

type StoreShape = Context.Service.Shape<typeof PassageStore>

const failedChecks = (checks: ReadonlyArray<ConformanceCheck>) =>
  Effect.runPromise(Effect.forEach(checks, (check) => Effect.result(check.run).pipe(
    Effect.map((result) => result._tag === "Failure" ? [result.failure.check === check.id ? check.id : `${check.id} reported as ${result.failure.check}`] : [])), { concurrency: 1 }))
    .then((failed) => Arr.sort(failed.flat(), Order.String))

/** The store in memory, changed by `change`, given the stock one. */
const careless = (change: (stock: StoreShape) => Partial<StoreShape>): PassageStoreSubject => ({
  open: Effect.map(Effect.orDie(Layer.build(inMemoryPassages())), (built) => {
    const stock = Context.get(built, PassageStore)
    return PassageStore.of({ ...stock, ...change(stock) })
  }),
})

const scratch = OwnerId.make("kit-scratch")
const ana = OwnerId.make("kit-ana")
const bruno = OwnerId.make("kit-bruno")

describe("the passage store kit", () => {
  test("has the checks its doc comment lists, and passes on the store in memory", async () => {
    const stock = careless(() => ({}))
    expect(passageStoreConformance(stock).map((check) => check.id)).toEqual(["replace", "nearest", "words", "limit", "sources", "owners", "models", "dimension", "erase", "refused", "generation", "places", "hybrid"])
    expect(await failedChecks(passageStoreConformance(stock))).toEqual([])
  })

  test("each careless store fails the check of what it is careless about, and between them every check", async () => {
    const failed = {
      copied: await failedChecks(passageStoreConformance(careless((stock) => ({
        hybrid: (...args) => Effect.map(stock.hybrid(...args), ({ meaning }) => ({ meaning, words: meaning })),
      })))),
      // A source put again by the kit's own model keeps what it had, once the put is one the store takes.
      keeping: await failedChecks(passageStoreConformance(careless((stock) => ({
        put: (owner, source, model, entries, at) => Effect.gen(function* () {
          yield* stock.put(scratch, source, model, entries, yield* stock.generation(scratch))
          yield* Effect.orDie(stock.erase(scratch))
          if (model !== "kit-model" || !(yield* stock.sources(owner)).includes(source)) return yield* stock.put(owner, source, model, entries, at)
          // A source it holds is left as it was, though a length the owner's are not is still refused, as a search refuses it.
          const first = entries[0]
          if (first !== undefined) yield* stock.nearest(owner, model, first.vector, { limit: 1 })
        }),
      })))),
      // Halves every cosine.
      halving: await failedChecks(passageStoreConformance(careless((stock) => ({
        nearest: (owner, model, vector, search) => Effect.map(stock.nearest(owner, model, vector, search), (found) => found.map((one) => ({ ...one, score: one.score / 2 }))),
      })))),
      // Tells words apart by their case.
      cased: await failedChecks(passageStoreConformance(careless((stock) => ({
        matching: (owner, words, search) => Effect.map(stock.matching(owner, words, search), (found) => {
          const asked = words.split(/\s+/).filter((word) => word.length > 0)
          return found.filter((one) => asked.some((word) => one.text.split(/[^\p{L}\p{N}]+/u).includes(word)))
        }),
      })))),
      // Takes no limit.
      boundless: await failedChecks(passageStoreConformance(careless((stock) => ({
        nearest: (owner, model, vector, search) => stock.nearest(owner, model, vector, { ...search, limit: 100 }),
        matching: (owner, words, search) => stock.matching(owner, words, { ...search, limit: 100 }),
      })))),
      // Searches every source, whatever it is kept to.
      unkept: await failedChecks(passageStoreConformance(careless((stock) => ({
        nearest: (owner, model, vector, search) => stock.nearest(owner, model, vector, { limit: search.limit }),
        matching: (owner, words, search) => stock.matching(owner, words, { limit: search.limit }),
      })))),
      // Lists the first owner's sources among the second's.
      sharing: await failedChecks(passageStoreConformance(careless((stock) => ({
        sources: (owner) => owner === bruno
          ? Effect.map(Effect.all([stock.sources(bruno), stock.sources(ana)], { concurrency: 1 }), ([one, two]) => Arr.sort(Arr.dedupe([...one, ...two]), Order.String))
          : stock.sources(owner),
      })))),
      // Searches by meaning among one model's vectors, whatever the model asked.
      modelBlind: await failedChecks(passageStoreConformance(careless((stock) => ({
        nearest: (owner, _model, vector, search) => stock.nearest(owner, "kit-model", vector, search),
      })))),
      // Takes a put of another length for one that keeps nothing.
      lenient: await failedChecks(passageStoreConformance(careless((stock) => ({
        put: (owner, source, model, entries, at) => stock.put(owner, source, model, entries, at).pipe(Effect.catchIf((error) => error._tag === "PassagesRefused" && error.reason === "dimension", () => Effect.void)),
      })))),
      // Erases an owner, never one source, and so counts no generation for a source either.
      wholesale: await failedChecks(passageStoreConformance(careless((stock) => ({
        erase: (owner, source) => (source === undefined ? stock.erase(owner) : Effect.void),
      })))),
      // Takes a text that is no passage for one that keeps nothing.
      textBlind: await failedChecks(passageStoreConformance(careless((stock) => ({
        put: (owner, source, model, entries, at) => stock.put(owner, source, model, entries, at).pipe(Effect.catchIf((error) => error._tag === "PassagesRefused" && error.reason === "text", () => Effect.void)),
      })))),
      // Puts at the owner's generation as it is now, not the one the writer read.
      ageless: await failedChecks(passageStoreConformance(careless((stock) => ({
        put: (owner, source, model, entries) => Effect.flatMap(stock.generation(owner), (now) => stock.put(owner, source, model, entries, now)),
      })))),
      // Finds each passage at the start of its source, wherever it was put.
      placeless: await failedChecks(passageStoreConformance(careless((stock) => ({
        nearest: (owner, model, vector, search) => Effect.map(stock.nearest(owner, model, vector, search), (found) => found.map((one) => ({ ...one, offset: 0 }))),
        matching: (owner, words, search) => Effect.map(stock.matching(owner, words, search), (found) => found.map((one) => ({ ...one, offset: 0 }))),
      })))),
      // Gives each passage's length as its text's, not as it was put.
      measuring: await failedChecks(passageStoreConformance(careless((stock) => ({
        nearest: (owner, model, vector, search) => Effect.map(stock.nearest(owner, model, vector, search), (found) => found.map((one) => ({ ...one, length: one.text.length }))),
        matching: (owner, words, search) => Effect.map(stock.matching(owner, words, search), (found) => found.map((one) => ({ ...one, length: one.text.length }))),
      })))),
      // Takes an offset or a length past what a store's integer column holds.
      overflowing: await failedChecks(passageStoreConformance(careless((stock) => ({
        put: (owner, source, model, entries, at) => stock.put(owner, source, model, entries.map((one) => (one.offset > 2_000_000_000 || one.length > 2_000_000_000 ? { ...one, offset: 0, length: 1 } : one)), at),
      })))),
    }
    // A store that takes a text that is no passage takes one that sits nowhere too.
    expect(failed).toEqual({
      copied: ["hybrid"],
      placeless: ["places"],
      measuring: ["places"],
      overflowing: ["places"],
      keeping: ["replace"],
      halving: ["nearest"],
      cased: ["words"],
      boundless: ["limit"],
      unkept: ["sources"],
      sharing: ["owners"],
      modelBlind: ["models"],
      lenient: ["dimension"],
      wholesale: ["erase", "generation"],
      textBlind: ["places", "refused"],
      ageless: ["generation"],
    })
  })
})
