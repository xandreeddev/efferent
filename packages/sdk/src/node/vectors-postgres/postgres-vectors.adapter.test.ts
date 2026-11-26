import { describe, expect, test } from "bun:test"
import { Context, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { Reactivity } from "effect/reactivity"
import { SqlClient, Statement } from "effect/sql"
import type { Scope } from "effect"
import { Generation, SpaceName, VectorKey, VectorSpaces, vectorSpacesConformance, VectorStore, vectorStoreConformance } from "../../index.js"
import { postgresJournal } from "../journal-postgres/postgres-journal.adapter.js"
import { failedChecks } from "../testing.js"
import { postgresPassages } from "./postgres-passages.adapter.js"
import { POSTGRES_INDEX_LAYOUT, POSTGRES_VECTORS_STORE } from "./postgres-index.entity.js"
import { indexSchemaProblem, vectorText } from "./postgres-index.entity.functions.js"
import { postgresVectors } from "./postgres-vectors.adapter.js"
import { freshSchema, hostClient, onDatabase, pgClient, postgresOff, repeatableRead, rowsHolding, waitsOnLock } from "./postgres.testing.js"

/*
 * Vectors in Postgres with pgvector (ADR 0047), over `@effect/sql-pg`, against the database `EFFERENT_TEST_POSTGRES_URL`
 * names: the store's kit and the kit of spaces, a fresh schema per check; layers built at once over a new schema; a
 * dropped space gone from the table; the schemas refused. The names and the vector's text run without a database.
 */

type SpacesShape = Context.Service.Shape<typeof VectorSpaces>

/** The layer over a schema, on a client of its own, built in the scope. */
const builtIn = (schema: string) => Effect.orDie(Layer.build(postgresVectors({ schema }).pipe(Layer.provide(pgClient()))))
const spacesIn = (schema: string): Effect.Effect<SpacesShape, never, Scope.Scope> => Effect.map(builtIn(schema), (built) => Context.get(built, VectorSpaces))
/** The layer's spaces over a host's client, whose transactions it joins. */
const spacesOn = (schema: string, host: SqlClient.SqlClient): Effect.Effect<SpacesShape, never, Scope.Scope> =>
  Effect.map(Effect.orDie(Layer.build(postgresVectors({ schema }).pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, host))))), (built) => Context.get(built, VectorSpaces))

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect))

describe("vectors in Postgres", () => {
  test("a schema's name is 1 to 63 lower-case letters, digits and underscores, and a vector is passed as its numbers' text", () => {
    expect(["efferent_vectors", "_v2"].map(indexSchemaProblem).every((problem) => problem._tag === "None")).toBe(true)
    expect(["", "Vectors", "2v", "a-b", "pg_vectors", "a".repeat(64)].map(indexSchemaProblem).every((problem) => problem._tag === "Some")).toBe(true)
    expect(vectorText([1, -0.5, 0.25, 1e-7])).toBe("[1,-0.5,0.25,1e-7]")
  })

  test("a client that is no Postgres client is refused, and nothing is sent to it", async () => {
    const sent = { statements: 0 }
    const sqlite = Layer.effect(SqlClient.SqlClient, SqlClient.make({
      acquirer: Effect.suspend(() => { sent.statements += 1; return Effect.die(new Error("no connection")) }),
      compiler: Statement.makeCompilerSqlite(),
      driver: "sqlite-stand-in",
      spanAttributes: [],
    })).pipe(Layer.provide(Reactivity.layer))
    const refusal = await Effect.runPromise(Effect.scoped(Effect.flip(Layer.build(postgresVectors().pipe(Layer.provide(sqlite))))))
    expect([refusal.reason, refusal.schema, refusal.message, sent.statements]).toEqual(["Format", "efferent_vectors", "the client of the index's schema efferent_vectors is not a Postgres client", 0])
  })

  test.skipIf(postgresOff)("a drop while a host's transaction holds a put into the space, not yet committed, waits for it, and drops what it put", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const host = yield* hostClient
      const mine = yield* spacesOn(schema, host)
      const other = yield* spacesIn(schema)
      const space = SpaceName.make("plugin.knowledge/owner-a")
      const put = yield* Deferred.make<void>()
      const commit = yield* Deferred.make<void>()
      // The store's own put, in a transaction of the host's that is not yet committed.
      const holding = yield* Effect.forkScoped(host.withTransaction(Effect.gen(function* () {
        yield* mine.space(space, Generation.make(0)).put([{ key: VectorKey.make("a late vector"), vector: [1, 0] }])
        yield* Deferred.succeed(put, undefined)
        yield* Deferred.await(commit)
      })))
      yield* Deferred.await(put)
      // Another connection's drop waits on what the put holds.
      const dropping = yield* Effect.forkScoped(other.drop(space))
      yield* waitsOnLock(POSTGRES_VECTORS_STORE, schema, space)
      yield* Deferred.succeed(commit, undefined)
      yield* Fiber.join(holding)
      yield* Fiber.join(dropping)
      return { left: yield* rowsHolding(schema, "vectors", "key", "late vector"), generation: yield* other.generation(space) }
    }))
    expect<unknown>(result).toEqual({ left: 0, generation: 1 })
  }, 30_000)

  test.skipIf(postgresOff)("a put in a host's REPEATABLE READ transaction, the space dropped by another connection since it began, is refused: at the first drop and a later one", async () => {
    const outcomes = await run(Effect.forEach([0, 1], (droppedBefore) => Effect.gen(function* () {
      const schema = yield* freshSchema
      const host = yield* hostClient
      const mine = yield* spacesOn(schema, host)
      const other = yield* spacesIn(schema)
      const space = SpaceName.make("plugin.knowledge/owner-a")
      for (let at = 0; at < droppedBefore; at += 1) yield* other.drop(space)
      const put = yield* repeatableRead(host, Effect.gen(function* () {
        // The host's transaction reads the generation, so its snapshot is taken before the drop.
        const at = yield* mine.generation(space)
        yield* other.drop(space)
        return yield* Effect.result(mine.space(space, at).put([{ key: VectorKey.make("a vector read before the drop"), vector: [1, 0] }]))
      }))
      return { put: put._tag === "Failure" ? (put.failure._tag === "VectorsRefused" ? put.failure.reason : put.failure.message) : "put", left: yield* rowsHolding(schema, "vectors", "key", "before the drop") }
    }), { concurrency: 1 }))
    expect<unknown>(outcomes).toEqual([{ put: "erased", left: 0 }, { put: "erased", left: 0 }])
  }, 30_000)

  test.skipIf(postgresOff)("a drop inside a host's REPEATABLE READ transaction is refused, with nothing changed: its delete could not see a vector put since the snapshot", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const host = yield* hostClient
      const mine = yield* spacesOn(schema, host)
      const other = yield* spacesIn(schema)
      const space = SpaceName.make("plugin.knowledge/owner-a")
      yield* other.space(space, Generation.make(0)).put([{ key: VectorKey.make("an early vector"), vector: [1, 0] }])
      const dropped = yield* repeatableRead(host, Effect.gen(function* () {
        // The host's snapshot is taken; another connection then puts a vector.
        yield* mine.generation(space)
        yield* other.space(space, Generation.make(0)).put([{ key: VectorKey.make("a vector put since"), vector: [0, 1] }])
        return yield* Effect.result(mine.drop(space))
      }))
      const kept = { generation: yield* other.generation(space), left: yield* rowsHolding(schema, "vectors", "key", "vector") }
      // At READ COMMITTED, the host's own transaction drops, the vector put since included.
      yield* host.withTransaction(mine.drop(space))
      return { refused: dropped._tag === "Failure" && dropped.failure._tag === "ErasureRefused" ? dropped.failure.reason : dropped._tag, kept, after: yield* rowsHolding(schema, "vectors", "key", "vector") }
    }))
    expect<unknown>(result).toEqual({ refused: "isolation", kept: { generation: 0, left: 2 }, after: 0 })
  }, 30_000)

  test.skipIf(postgresOff)("a put in a host's REPEATABLE READ transaction after another connection's put into the space, and no drop, is kept", async () => {
    const outcomes = await run(Effect.forEach([0, 1], (droppedBefore) => Effect.gen(function* () {
      const schema = yield* freshSchema
      const host = yield* hostClient
      const mine = yield* spacesOn(schema, host)
      const other = yield* spacesIn(schema)
      const space = SpaceName.make("plugin.knowledge/owner-a")
      for (let at = 0; at < droppedBefore; at += 1) yield* other.drop(space)
      const before = yield* other.generation(space)
      yield* other.space(space, before).put([{ key: VectorKey.make("first"), vector: [1, 0] }])
      const put = yield* repeatableRead(host, Effect.gen(function* () {
        const at = yield* mine.generation(space)
        yield* other.space(space, at).put([{ key: VectorKey.make("another's"), vector: [0, 1] }])
        return yield* Effect.result(mine.space(space, at).put([{ key: VectorKey.make("mine"), vector: [1, 1] }]))
      }))
      return put._tag === "Failure" ? (put.failure._tag === "VectorsRefused" ? put.failure.reason : put.failure.message) : "put"
    }), { concurrency: 1 }))
    expect<unknown>(outcomes).toEqual(["put", "put"])
  }, 30_000)

  test.skipIf(postgresOff)("a host's REPEATABLE READ transaction never keeps a second length: another connection's first vector, put since its snapshot, refuses its own of another length", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const host = yield* hostClient
      const mine = yield* spacesOn(schema, host)
      const other = yield* spacesIn(schema)
      const space = SpaceName.make("plugin.knowledge/owner-a")
      // A space dropped once holds no vector, and its generation row is there before the host's snapshot.
      yield* other.drop(space)
      const put = yield* repeatableRead(host, Effect.gen(function* () {
        // The host's snapshot is taken before the space holds a vector; another connection then puts one of two numbers.
        const at = yield* mine.generation(space)
        yield* other.space(space, at).put([{ key: VectorKey.make("two numbers"), vector: [1, 0] }])
        return yield* Effect.result(mine.space(space, at).put([{ key: VectorKey.make("three numbers"), vector: [1, 0, 0] }]))
      }))
      const lengths = yield* onDatabase((sql) => sql<{ readonly dims: number }>`SELECT DISTINCT dims FROM ${sql(`${schema}.vectors`)} ORDER BY dims`)
      return { refused: put._tag === "Failure", lengths: lengths.map((row) => row.dims) }
    }))
    expect<unknown>(result).toEqual({ refused: true, lengths: [2] })
  }, 30_000)

  test.skipIf(postgresOff)("puts in a host's REPEATABLE READ transaction with no drop are kept, and a vector of numbers near a float's limit scores a finite cosine", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const host = yield* hostClient
      const mine = yield* spacesOn(schema, host)
      const space = SpaceName.make("plugin.knowledge/owner-a")
      yield* repeatableRead(host, Effect.gen(function* () {
        const at = yield* mine.generation(space)
        yield* mine.space(space, at).put([{ key: VectorKey.make("large"), vector: [1e20, 1e20] }])
        yield* mine.space(space, at).put([{ key: VectorKey.make("opposite"), vector: [1e20, -1e20] }])
      }))
      const found = yield* mine.space(space, Generation.make(0)).search([3e38, 0], { limit: 5 })
      return found.map((one) => [one.key, Number(one.score.toFixed(6))])
    }))
    expect<unknown>(result).toEqual([["large", 0.707107], ["opposite", 0.707107]])
  }, 30_000)

  test.skipIf(postgresOff)("a schema of an earlier layout is refused, never migrated", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      yield* builtIn(schema)
      yield* onDatabase((sql) => sql`UPDATE ${sql(`${schema}.store`)} SET layout = 1`)
      const refused = yield* Effect.flip(Layer.build(postgresVectors({ schema }).pipe(Layer.provide(pgClient()))))
      return [refused.reason, refused.message]
    }))
    expect<unknown>(result).toEqual(["Format", expect.stringContaining(`is at layout 1; this release reads layout ${POSTGRES_INDEX_LAYOUT} only`)])
  }, 30_000)

  test.skipIf(postgresOff)("its VectorStore passes the store's kit", async () => {
    const checks = vectorStoreConformance({ open: Effect.flatMap(freshSchema, (schema) => Effect.map(builtIn(schema), (built) => Context.get(built, VectorStore))) })
    expect(await failedChecks(checks)).toEqual([])
  }, 60_000)

  test.skipIf(postgresOff)("its spaces pass the kit of spaces", async () => {
    expect(await failedChecks(vectorSpacesConformance({ open: Effect.flatMap(freshSchema, spacesIn) }))).toEqual([])
  }, 60_000)

  test.skipIf(postgresOff)("a vector of zeros scores 0, and a dropped space leaves no row of its own in the table", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const spaces = yield* spacesIn(schema)
      const owner = spaces.space(SpaceName.make("plugin.knowledge/ana"), Generation.make(0))
      yield* owner.put([{ key: VectorKey.make("owners-model\nAna Silva has parrot Pip."), vector: [0.9, 0.1] }, { key: VectorKey.make("zeros"), vector: [0, 0] }])
      yield* spaces.space(SpaceName.make("plugin.knowledge/bruno"), Generation.make(0)).put([{ key: VectorKey.make("owners-model\nBruno Reis has a cat."), vector: [0.1, 0.9] }])
      const found = yield* owner.search([1, 0], { limit: 5 })
      const zero = yield* owner.search([0, 0], { limit: 5 })
      const before = yield* rowsHolding(schema, "vectors", "key", "parrot")
      yield* spaces.drop(SpaceName.make("plugin.knowledge/ana"))
      const after = yield* rowsHolding(schema, "vectors", "key", "parrot")
      const left = yield* rowsHolding(schema, "vectors", "key", "cat")
      return { found: found.map((one) => [one.key, Number(one.score.toFixed(6))]), zero: zero.map((one) => one.score), before, after, left }
    }))
    expect<unknown>(result).toEqual({ found: [["owners-model\nAna Silva has parrot Pip.", 0.993884], ["zeros", 0]], zero: [0, 0], before: 1, after: 0, left: 1 })
  }, 30_000)

  test.skipIf(postgresOff)("four layers built at once over a new schema make it once, and a fifth finds it as theirs", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      yield* Effect.all([builtIn(schema), builtIn(schema), builtIn(schema), builtIn(schema)], { concurrency: 4 })
      yield* builtIn(schema)
      return yield* onDatabase((sql) => sql<{ readonly store: string; readonly layout: number }>`SELECT store, layout FROM ${sql(`${schema}.store`)}`)
    }))
    expect(result).toEqual([{ store: POSTGRES_VECTORS_STORE, layout: POSTGRES_INDEX_LAYOUT }])
  }, 60_000)

  test.skipIf(postgresOff)("a schema of a journal, of passages, or of other tables is refused and left as it was", async () => {
    const result = await run(Effect.gen(function* () {
      const journal = yield* freshSchema
      yield* Effect.orDie(Layer.build(postgresJournal({ schema: journal }).pipe(Layer.provide(pgClient()))))
      const passages = yield* freshSchema
      yield* Effect.orDie(Layer.build(postgresPassages({ schema: passages }).pipe(Layer.provide(pgClient()))))
      const other = yield* freshSchema
      yield* onDatabase((sql) => Effect.andThen(sql`CREATE SCHEMA ${sql(other)}`, sql`CREATE TABLE ${sql(`${other}.notes`)} (text text)`))
      const refused = (schema: string) => Effect.map(Effect.exit(Layer.build(postgresVectors({ schema }).pipe(Layer.provide(pgClient())))), (exit) =>
        Exit.match(exit, { onSuccess: () => "opened", onFailure: (cause) => (cause.reasons[0]?._tag === "Fail" ? `${cause.reasons[0].error.reason}` : "died") }))
      const tables = yield* onDatabase((sql) => sql<{ readonly n: number }>`SELECT count(*)::int AS n FROM pg_catalog.pg_tables WHERE schemaname = ${other}`)
      return { journal: yield* refused(journal), passages: yield* refused(passages), other: yield* refused(other), tables: tables[0]?.n }
    }))
    expect(result).toEqual({ journal: "Format", passages: "Format", other: "Format", tables: 1 })
  }, 30_000)
})
