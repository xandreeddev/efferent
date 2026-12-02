import { describe, expect, test } from "bun:test"
import { Array as Arr, Context, Effect, Layer, Option, Order } from "effect"
import type { ConformanceCheck } from "@xandreed/core"
import { inMemoryVectorSpaces } from "../../plugins/vectors-in-memory/in-memory-vectors.adapter.js"
import { vectorSpacesConformance } from "./vector-spaces.conformance.js"
import type { VectorSpacesSubject } from "./vector-spaces.conformance.js"
import { VectorSpaces } from "./vector-spaces.port.js"
import { SpaceName } from "./vector-store.entity.js"

/*
 * The kit of vector spaces (ADR 0047): its checks, the spaces in memory passing them, and a careless one for each of
 * its own checks that fails it and no other (the store's checks it runs have their careless stores in kits.test.ts).
 */

type SpacesShape = Context.Service.Shape<typeof VectorSpaces>

const failedChecks = (checks: ReadonlyArray<ConformanceCheck>) =>
  Effect.runPromise(Effect.forEach(checks, (check) => Effect.result(check.run).pipe(
    Effect.map((result) => result._tag === "Failure" ? [result.failure.check === check.id ? check.id : `${check.id} reported as ${result.failure.check}`] : [])), { concurrency: 1 }))
    .then((failed) => Arr.sort(failed.flat(), Order.String))

/** The spaces in memory, changed by `change`, given the stock ones. */
const careless = (change: (stock: SpacesShape) => Partial<SpacesShape>): VectorSpacesSubject => ({
  open: Effect.map(Effect.orDie(Layer.build(inMemoryVectorSpaces())), (built) => {
    const stock = Context.get(built, VectorSpaces)
    return VectorSpaces.of({ ...stock, ...change(stock) })
  }),
})

describe("the vector spaces kit", () => {
  test("has the store's checks and its own, and passes on the spaces in memory", async () => {
    const stock = careless(() => ({}))
    expect(vectorSpacesConformance(stock).map((check) => check.id)).toEqual(["replace", "order", "ties", "limit", "among", "has", "dimension", "empty", "apart", "drop", "generation", "keys"])
    expect(await failedChecks(vectorSpacesConformance(stock))).toEqual([])
  })

  test("each careless one fails the check of what it is careless about", async () => {
    const failed = {
      // A space's `has` also answers for the keys of two other spaces.
      leaky: await failedChecks(vectorSpacesConformance(careless((stock) => ({
        space: (name, at) => {
          const own = stock.space(name, at)
          const others = [SpaceName.make("kit-one"), SpaceName.make("kit-two")].filter((other) => other !== name).map((other) => stock.space(other, at))
          return {
            ...own,
            has: (keys) => Effect.map(Effect.forEach([own, ...others], (space) => space.has(keys), { concurrency: 1 }), (found) => {
              const held = new Set(found.flat())
              return Arr.dedupe(keys).filter((key) => held.has(key))
            }),
          }
        },
      })))),
      // A drop that drops nothing, and so counts no generation either.
      stubborn: await failedChecks(vectorSpacesConformance(careless(() => ({ drop: () => Effect.void })))),
      // A put that keeps its entries at whatever generation the space is now, not the one it was given.
      ageless: await failedChecks(vectorSpacesConformance(careless((stock) => ({
        space: (name, at) => ({ ...stock.space(name, at), put: (entries) => Effect.flatMap(Effect.orDie(stock.generation(name)), (now) => stock.space(name, now).put(entries)) }),
      })))),
      // Lists a space's keys in code-unit order, as `Order.String` sorts them.
      byUnits: await failedChecks(vectorSpacesConformance(careless((stock) => ({
        keys: (name, request) => Effect.map(stock.keys(name, { limit: 1000 }), (all) => {
          const sorted = Arr.sort(all.keys, Order.String).filter((one) => request.after === undefined || one > request.after)
          const keys = sorted.slice(0, request.limit)
          return { keys, next: sorted.length > request.limit ? Option.fromNullishOr(keys.at(-1)) : Option.none() }
        }),
      })))),
      // Takes any limit, as many keys as asked.
      unbounded: await failedChecks(vectorSpacesConformance(careless((stock) => ({
        keys: (name, request) => stock.keys(name, { ...request, limit: Math.min(1000, Math.max(1, Math.floor(request.limit))) }),
      })))),
    }
    // A drop that keeps the space's vectors keeps its keys too.
    expect(failed).toEqual({ leaky: ["apart"], stubborn: ["drop", "generation", "keys"], ageless: ["generation"], byUnits: ["keys"], unbounded: ["keys"] })
  })
})
