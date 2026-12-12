import { describe, expect, test } from "bun:test"
import { Context, Deferred, Effect, Fiber, Layer, Result } from "effect"
import { SqlClient } from "effect/sql"
import type { Scope } from "effect"
import {
  findPassages, Generation, indexPassages, OwnerId, ownerKeyOf, passagesOf, PassageSource, PassageStore, passageStoreConformance, PassageText, recordedEmbedder,
} from "../../index.js"
import { failedChecks } from "../testing.js"
import { postgresPassages } from "./postgres-passages.adapter.js"
import { POSTGRES_PASSAGES_LAYOUT, POSTGRES_PASSAGES_STORE } from "./postgres-index.entity.js"
import { freshSchema, hostClient, onDatabase, pgClient, postgresOff, repeatableRead, rowsHolding, waitsOnLock } from "./postgres.testing.js"

/*
 * Passages in Postgres (ADR 0047), over `@effect/sql-pg` and pgvector, against the database
 * `EFFERENT_TEST_POSTGRES_URL` names: the kit, a fresh schema per check; a document indexed and found by meaning and by
 * Postgres's own words; an erased source and an erased owner gone from the table.
 */

type StoreShape = Context.Service.Shape<typeof PassageStore>

const storeIn = (schema: string): Effect.Effect<StoreShape, never, Scope.Scope> =>
  Effect.map(Effect.orDie(Layer.build(postgresPassages({ schema }).pipe(Layer.provide(pgClient())))), (built) => Context.get(built, PassageStore))
/** The store over a host's client, whose transactions it joins. */
const storeOn = (schema: string, host: SqlClient.SqlClient): Effect.Effect<StoreShape, never, Scope.Scope> =>
  Effect.map(Effect.orDie(Layer.build(postgresPassages({ schema }).pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, host))))), (built) => Context.get(built, PassageStore))

const ana = OwnerId.make("owner-a")
const bruno = OwnerId.make("owner-b")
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
  test.skipIf(postgresOff)("keep where each passage sits in its document, and refuse a schema of the layout before it (ADR 0049)", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const schema = yield* freshSchema
      const store = yield* storeIn(schema)
      const text = "  Preface.\n\nThe spare key is under the blue pot."
      const pieces = Result.getOrThrow(passagesOf(text, { size: 20, overlap: 0 }))
      yield* store.put(ana, manual, "passages-model", pieces.map((piece) => ({ ...piece, vector: [1, 0] })), yield* store.generation(ana))
      const found = yield* store.matching(ana, "spare key preface", { limit: 10 })
      const sliced = found.map((one) => text.slice(one.offset, one.offset + one.length) === one.text)
      yield* onDatabase((sql) => sql`UPDATE ${sql(`${schema}.store`)} SET layout = 3`)
      const refused = yield* Effect.flip(Layer.build(postgresPassages({ schema }).pipe(Layer.provide(pgClient()))))
      return { sliced, refused: [refused.reason, refused.message] }
    })))
    expect(result.sliced.length).toBeGreaterThan(0)
    expect(result.sliced.every((one) => one)).toBe(true)
    expect<unknown>(result.refused).toEqual(["Format", expect.stringContaining(`is at layout 3; this release reads layout ${POSTGRES_PASSAGES_LAYOUT} only`)])
  }, 30_000)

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

  test.skipIf(postgresOff)("a hybrid search sees a concurrent replacement or erasure in both rankings together", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.forEach(["replace", "erase"], (change) => Effect.gen(function* () {
      const schema = yield* freshSchema
      const host = yield* hostClient
      const mine = yield* storeOn(schema, host)
      const other = yield* storeIn(schema)
      const put = (text: string) => mine.put(ana, manual, "model", [
        { offset: 0, length: text.length, text: PassageText.make(text), vector: [1, 0] },
      ], Generation.make(0))
      yield* put("earlier")
      const written = yield* Deferred.make<void>()
      const commit = yield* Deferred.make<void>()
      const holding = yield* Effect.forkScoped(host.withTransaction(Effect.gen(function* () {
        if (change === "erase") yield* mine.erase(ana, manual)
        else yield* put("replacement")
        yield* Deferred.succeed(written, undefined)
        yield* Deferred.await(commit)
      })))
      yield* Deferred.await(written)
      const searching = yield* Effect.forkScoped(other.hybrid(ana, "model", [1, 0], "replacement", { limit: 1 }))
      yield* waitsOnLock(POSTGRES_PASSAGES_STORE, schema, ownerKeyOf(ana))
      yield* Deferred.succeed(commit, undefined)
      yield* Fiber.join(holding)
      const { meaning, words } = yield* Fiber.join(searching)
      return [meaning.map((one) => one.text), words.map((one) => one.text)]
    }), { concurrency: 1 })))
    expect<unknown>(result).toEqual([[["replacement"], ["replacement"]], [[], []]])
  }, 30_000)

  test.skipIf(postgresOff)("an erasure while a host's transaction holds a put of the owner, not yet committed, waits for it, and erases what it put", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const schema = yield* freshSchema
      const host = yield* hostClient
      const mine = yield* storeOn(schema, host)
      const other = yield* storeIn(schema)
      const put = yield* Deferred.make<void>()
      const commit = yield* Deferred.make<void>()
      // The store's own put, in a transaction of the host's that is not yet committed.
      const holding = yield* Effect.forkScoped(host.withTransaction(Effect.gen(function* () {
        yield* mine.put(ana, PassageSource.make("late-doc"), "passages-model", [{ offset: 0, length: 1, text: PassageText.make("a late passage"), vector: [1, 0] }], Generation.make(0))
        yield* Deferred.succeed(put, undefined)
        yield* Deferred.await(commit)
      })))
      yield* Deferred.await(put)
      // Another connection's erasure waits on what the put holds.
      const erasing = yield* Effect.forkScoped(other.erase(ana))
      yield* waitsOnLock(POSTGRES_PASSAGES_STORE, schema, ownerKeyOf(ana))
      yield* Deferred.succeed(commit, undefined)
      yield* Fiber.join(holding)
      yield* Fiber.join(erasing)
      return { left: yield* rowsHolding(schema, "passages", "text", "late passage"), generation: yield* other.generation(ana) }
    })))
    expect<unknown>(result).toEqual({ left: 0, generation: 1 })
  }, 30_000)

  test.skipIf(postgresOff)("a put in a host's REPEATABLE READ transaction, the owner erased by another connection since it began, is refused: at the first erasure and a later one", async () => {
    const outcomes = await Effect.runPromise(Effect.scoped(Effect.forEach([0, 1], (erasedBefore) => Effect.gen(function* () {
      const schema = yield* freshSchema
      const host = yield* hostClient
      const mine = yield* storeOn(schema, host)
      const other = yield* storeIn(schema)
      for (let at = 0; at < erasedBefore; at += 1) yield* other.erase(ana)
      const put = yield* repeatableRead(host, Effect.gen(function* () {
        // The host's transaction reads the generation, so its snapshot is taken before the erasure.
        const at = yield* mine.generation(ana)
        yield* other.erase(ana)
        return yield* Effect.result(mine.put(ana, manual, "passages-model", [{ offset: 0, length: 1, text: PassageText.make("a passage read before the erasure"), vector: [1, 0] }], at))
      }))
      return { put: put._tag === "Failure" ? (put.failure._tag === "PassagesRefused" ? put.failure.reason : put.failure.message) : "put", left: yield* rowsHolding(schema, "passages", "text", "before the erasure") }
    }), { concurrency: 1 })))
    expect<unknown>(outcomes).toEqual([{ put: "erased", left: 0 }, { put: "erased", left: 0 }])
  }, 30_000)

  test.skipIf(postgresOff)("an erasure inside a host's REPEATABLE READ transaction is refused, with nothing changed: its delete could not see a passage put since the snapshot", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const schema = yield* freshSchema
      const host = yield* hostClient
      const mine = yield* storeOn(schema, host)
      const other = yield* storeIn(schema)
      yield* other.put(ana, PassageSource.make("doc-1"), "passages-model", [{ offset: 0, length: 1, text: PassageText.make("an early passage"), vector: [1, 0] }], yield* other.generation(ana))
      const erased = yield* repeatableRead(host, Effect.gen(function* () {
        // The host's snapshot is taken; another connection then puts a passage.
        const at = yield* mine.generation(ana)
        yield* other.put(ana, PassageSource.make("doc-2"), "passages-model", [{ offset: 0, length: 1, text: PassageText.make("a passage put since"), vector: [0, 1] }], at)
        return yield* Effect.result(mine.erase(ana))
      }))
      const kept = { generation: yield* other.generation(ana), left: yield* rowsHolding(schema, "passages", "text", "passage") }
      // At READ COMMITTED, the host's own transaction erases, the passage put since included.
      yield* host.withTransaction(mine.erase(ana))
      return { refused: erased._tag === "Failure" && erased.failure._tag === "ErasureRefused" ? erased.failure.reason : erased._tag, kept, after: yield* rowsHolding(schema, "passages", "text", "passage") }
    })))
    expect<unknown>(result).toEqual({ refused: "isolation", kept: { generation: 0, left: 2 }, after: 0 })
  }, 30_000)

  test.skipIf(postgresOff)("a host's REPEATABLE READ transaction never keeps a second length of a model: another connection's first passage, put since its snapshot, refuses its own of another length", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const schema = yield* freshSchema
      const host = yield* hostClient
      const mine = yield* storeOn(schema, host)
      const other = yield* storeIn(schema)
      // An owner erased once holds no passage, and their generation row is there before the host's snapshot.
      yield* other.erase(ana)
      const put = yield* repeatableRead(host, Effect.gen(function* () {
        // The host's snapshot is taken before the owner holds a passage; another connection then puts one of two numbers.
        const at = yield* mine.generation(ana)
        yield* other.put(ana, PassageSource.make("doc-1"), "passages-model", [{ offset: 0, length: 1, text: PassageText.make("two numbers long"), vector: [1, 0] }], at)
        return yield* Effect.result(mine.put(ana, PassageSource.make("doc-2"), "passages-model", [{ offset: 0, length: 1, text: PassageText.make("three numbers long"), vector: [1, 0, 0] }], at))
      }))
      const lengths = yield* onDatabase((sql) => sql<{ readonly dims: number }>`SELECT DISTINCT dims FROM ${sql(`${schema}.passages`)} ORDER BY dims`)
      return { refused: put._tag === "Failure", lengths: lengths.map((row) => row.dims) }
    })))
    expect<unknown>(result).toEqual({ refused: true, lengths: [2] })
  }, 30_000)

  test.skipIf(postgresOff)("a model's length stays while the owner holds a passage of it, and is free again once none is left", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const schema = yield* freshSchema
      const store = yield* storeIn(schema)
      const at = () => store.generation(ana)
      yield* store.put(ana, PassageSource.make("doc-1"), "passages-model", [{ offset: 0, length: 1, text: PassageText.make("two numbers long"), vector: [1, 0] }], yield* at())
      const replaced = yield* Effect.result(store.put(ana, PassageSource.make("doc-1"), "passages-model", [{ offset: 0, length: 1, text: PassageText.make("three numbers long"), vector: [1, 0, 0] }], yield* at()))
      yield* store.erase(ana, PassageSource.make("doc-1"))
      const after = yield* Effect.result(store.put(ana, PassageSource.make("doc-2"), "passages-model", [{ offset: 0, length: 1, text: PassageText.make("three numbers long"), vector: [1, 0, 0] }], yield* at()))
      return { replaced: replaced._tag === "Failure" ? (replaced.failure._tag === "PassagesRefused" ? replaced.failure.reason : replaced.failure.message) : "put", after: after._tag }
    })))
    expect<unknown>(result).toEqual({ replaced: "dimension", after: "Success" })
  }, 30_000)

  test.skipIf(postgresOff)("an owner is kept by their hash: no row or generation of the store holds their name, before or after an erasure", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const schema = yield* freshSchema
      const store = yield* storeIn(schema)
      const named = (table: string, column: string) => rowsHolding(schema, table, column, "owner-a")
      yield* store.put(ana, manual, "passages-model", [{ offset: 0, length: 1, text: PassageText.make("The spare key is under the blue pot."), vector: [0, 1] }], yield* store.generation(ana))
      const before = [yield* named("passages", "owner"), yield* rowsHolding(schema, "passages", "owner", ownerKeyOf(ana))]
      yield* store.erase(ana)
      const after = [yield* named("passages", "owner"), yield* named("generations", "name"), yield* rowsHolding(schema, "generations", "name", ownerKeyOf(ana))]
      return { before, after, generation: yield* store.generation(ana) }
    })))
    expect<unknown>(result).toEqual({ before: [0, 1], after: [0, 0, 1], generation: 1 })
  }, 30_000)
})
