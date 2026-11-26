import { describe, expect, test } from "bun:test"
import { Context, Effect, Layer } from "effect"
import { Owner } from "@xandreed/core"
import type { Scope } from "effect"
import { findPassages, indexPassages, PassageSource, PassageStore, passageStoreConformance, recordedEmbedder } from "../../index.js"
import { failedChecks } from "../testing.js"
import { postgresPassages } from "./postgres-passages.adapter.js"
import { freshSchema, pgClient, postgresOff, rowsHolding } from "./postgres.testing.js"

/*
 * Passages in Postgres (ADR 0047), over `@effect/sql-pg` and pgvector, against the database
 * `EFFERENT_TEST_POSTGRES_URL` names: the kit, a fresh schema per check; a document indexed and found by meaning and by
 * Postgres's own words; an erased source and an erased owner gone from the table.
 */

type StoreShape = Context.Service.Shape<typeof PassageStore>

const storeIn = (schema: string): Effect.Effect<StoreShape, never, Scope.Scope> =>
  Effect.map(Effect.orDie(Layer.build(postgresPassages({ schema }).pipe(Layer.provide(pgClient())))), (built) => Context.get(built, PassageStore))

const ana = Owner.make("ana")
const bruno = Owner.make("bruno")
const manual = PassageSource.make("house-manual")
const TEXT = "The boiler is serviced every October. The spare key is under the blue pot."
const embedder = recordedEmbedder({
  model: "passages-model",
  vectors: {
    query: { "Where is the key hidden?": [0.2, 1] },
    passage: { "The boiler is serviced every October.": [1, 0], "The spare key is under the blue pot.": [0, 1] },
  },
})

describe("passages in Postgres", () => {
  test.skipIf(postgresOff)("pass the passage store's kit", async () => {
    expect(await failedChecks(passageStoreConformance({ open: Effect.flatMap(freshSchema, storeIn) }))).toEqual([])
  }, 60_000)

  test.skipIf(postgresOff)("a document indexed is found by meaning and by words, and once erased, by source or by owner, no row of it is left", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const schema = yield* freshSchema
      const store = yield* storeIn(schema)
      return yield* Effect.gen(function* () {
        yield* indexPassages(ana, manual, TEXT, { size: 40, overlap: 0 })
        yield* indexPassages(bruno, manual, TEXT, { size: 40, overlap: 0 })
        const found = yield* findPassages(ana, "Where is the key hidden?", { limit: 2 })
        const before = yield* rowsHolding(schema, "passages", "text", "spare key")
        yield* store.erase(ana, manual)
        const afterSource = yield* rowsHolding(schema, "passages", "text", "spare key")
        yield* store.erase(bruno)
        const afterOwner = yield* rowsHolding(schema, "passages", "text", "spare key")
        return { found: found.found.map((one) => [one.text, one.words._tag === "Some" ? one.words.value.place : -1]), before, afterSource, afterOwner, sources: yield* store.sources(ana) }
      }).pipe(Effect.provide(Layer.mergeAll(embedder, Layer.succeed(PassageStore, store))))
    })))
    expect<unknown>(result).toEqual({
      found: [["The spare key is under the blue pot.", 0], ["The boiler is serviced every October.", 1]],
      before: 2,
      afterSource: 1,
      afterOwner: 0,
      sources: [],
    })
  }, 30_000)
})
