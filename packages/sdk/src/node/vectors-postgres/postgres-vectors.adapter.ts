import { Array as Arr, Context, Effect, Layer, Option, Result, Schema } from "effect"
import type { SqlClient, SqlError } from "effect/sql"
import { unitVector } from "../../contracts/embedder/embedder.entity.functions.js"
import { Generation } from "../../contracts/erasure/erasure.entity.js"
import type { ErasureRefused } from "../../contracts/erasure/erasure.entity.js"
import { Scored, VectorKey, VectorsRefused, VectorsUnavailable } from "../../contracts/vector-store/vector-store.entity.js"
import type { SpaceName } from "../../contracts/vector-store/vector-store.entity.js"
import { bestFirst, refusedKeys, refusedPut, refusedSearch } from "../../contracts/vector-store/vector-store.entity.functions.js"
import { VectorSpaces } from "../../contracts/vector-store/vector-spaces.port.js"
import { VectorStore } from "../../contracts/vector-store/vector-store.port.js"
import { openIndex } from "./postgres-index.adapter.js"
import type { OpenedIndex } from "./postgres-index.adapter.js"
import { DEFAULT_SPACE, DEFAULT_VECTORS_SCHEMA, DimsRow, POSTGRES_INDEX_LAYOUT, POSTGRES_VECTORS_STORE } from "./postgres-index.entity.js"
import type { IndexOpenFailed, PostgresVectorsOptions } from "./postgres-index.entity.js"
import { indexSqlMessageOf, isSqlError, vectorText } from "./postgres-index.entity.functions.js"

const decodeDims = Schema.decodeUnknownResult(DimsRow)
const decodeScored = Schema.decodeUnknownResult(Scored)
const decodeKey = Schema.decodeUnknownResult(Schema.Struct({ key: VectorKey }))

/** A database's failure as the store's contract says it: the medium failed. */
const unavailableOf = (what: string, error: SqlError.SqlError) => new VectorsUnavailable({ message: `${what}: ${indexSqlMessageOf(error)}`, cause: error })
const unavailable = (what: string) => <A, R>(call: Effect.Effect<A, VectorsRefused | SqlError.SqlError, R>): Effect.Effect<A, VectorsRefused | VectorsUnavailable, R> =>
  Effect.mapError(call, (error) => (isSqlError(error) ? unavailableOf(what, error) : error))
/** The same, for a call the store refuses nothing of. */
const medium = (what: string) => <A, R>(call: Effect.Effect<A, SqlError.SqlError, R>): Effect.Effect<A, VectorsUnavailable, R> =>
  Effect.mapError(call, (error) => unavailableOf(what, error))
/** The same, for a drop, which may be refused where it is asked (ADR 0048). */
const erasing = (what: string) => <A, R>(call: Effect.Effect<A, ErasureRefused | SqlError.SqlError, R>): Effect.Effect<A, ErasureRefused | VectorsUnavailable, R> =>
  Effect.mapError(call, (error) => (isSqlError(error) ? unavailableOf(what, error) : error))

/** The name a space's vectors' length is kept under in its generation row: a space has one model. */
const SPACE_LENGTH = ""
const BIND_CHUNK = 10_000

/** Rows decoded, or the store's defect: a row the store wrote that does not read back is no medium's failure. */
const decoded = <A>(rows: ReadonlyArray<unknown>, decode: (row: unknown) => Result.Result<A, unknown>, what: string) =>
  Effect.orDie(Effect.fromResult(Result.mapError(Result.all(rows.map(decode)), () => new Error(`${what} does not read back as the store wrote it`))))

/**
 * A space of the index, as the `VectorStore` contract says it: its puts held to the generation `at` when it has one
 * (a space of `VectorSpaces`), else taken whatever it is (the layer's own `VectorStore`).
 */
const spaceOf = (index: OpenedIndex, space: SpaceName | string, at: Option.Option<Generation>) => {
  const { sql, table, vector, distance, norm, own, lock } = index
  const vectors = table("vectors")
  /** The length of the space's vectors, when it holds one. */
  const dimensionOf = Effect.flatMap(sql`SELECT dims FROM ${vectors} WHERE space = ${space} LIMIT 1`,
    (rows) => Effect.map(decoded(rows, decodeDims, "a vector's length"), (read) => Option.map(Arr.head(read), (row) => row.dims)))
  const store = VectorStore.of({
    put: (entries) => unavailable(`vectors could not be put in the space ${space}`)(own(Effect.gen(function* () {
      yield* lock(space, true)
      // The space's generation row is locked until the put commits, and read as the database holds it now (ADR 0048):
      // a drop waits for the put, and a drop committed since a host's transaction began is seen, whatever its isolation.
      // The row holds the length of the space's vectors too, so two puts can never keep two lengths.
      const held = yield* index.holdGeneration(space)
      if (Option.isNone(held) || (Option.isSome(at) && held.value.generation !== at.value)) {
        return yield* Effect.fail(new VectorsRefused({
          reason: "erased",
          message: `The space ${space} was dropped since ${Option.match(at, { onNone: () => "this transaction began", onSome: (one) => `generation ${one} was read` })}: nothing of this put was kept.`,
        }))
      }
      const length = Object.hasOwn(held.value.dims, SPACE_LENGTH) ? Option.fromNullishOr(held.value.dims[SPACE_LENGTH]) : Option.none<number>()
      yield* Option.match(refusedPut(length, entries), { onNone: () => Effect.void, onSome: Effect.fail })
      const first = entries[0]
      if (Option.isNone(length) && first !== undefined) yield* index.claimLength(space, SPACE_LENGTH, first.vector.length)
      // Each vector is kept at length 1 (or as the zeros it is), so pgvector's cosine never meets a square past a float.
      for (const entry of entries) {
        yield* sql`INSERT INTO ${vectors} (space, key, dims, vector) VALUES (${space}, ${entry.key}, ${entry.vector.length}, ${vectorText(unitVector(entry.vector))}::${vector})
          ON CONFLICT (space, key) DO UPDATE SET dims = EXCLUDED.dims, vector = EXCLUDED.vector`
      }
    }))),
    // The length is checked and the vectors scored under a shared lock of the space, in one transaction: no put
    // commits between the two statements, so the length checked is the length scored.
    search: (searched, options) => unavailable(`the space ${space} could not be searched`)(own(Effect.gen(function* () {
      yield* lock(space, false)
      yield* Option.match(refusedSearch(yield* dimensionOf, searched, options), { onNone: () => Effect.void, onSome: Effect.fail })
      const asked = vectorText(unitVector(searched))
      const scoreWhere = (amongClause: ReturnType<typeof sql.literal> | ReturnType<typeof sql.in>) => sql`
        WITH scored AS (
          SELECT key, CASE WHEN ${norm}(vector) = 0 OR ${norm}(${asked}::${vector}) = 0 THEN 0::float8
            ELSE 1 - (vector ${distance} ${asked}::${vector}) END AS score
          FROM ${vectors} WHERE space = ${space} AND ${amongClause}
        )
        SELECT key, score FROM scored
        WHERE score >= coalesce((SELECT score FROM scored ORDER BY score DESC LIMIT 1 OFFSET ${options.limit - 1}), '-Infinity'::float8)`
      if (options.among === undefined) {
        const read = yield* decoded(yield* scoreWhere(sql.literal("TRUE")), decodeScored, "a found key")
        return Arr.sort(read, bestFirst).slice(0, options.limit)
      }
      const unique = Arr.dedupe(options.among)
      if (unique.length === 0) return []
      // Every candidate's cosine, worked out by the database in chunks under the bind limit, then ordered here so ties are in code-unit order.
      const chunks = yield* Effect.forEach(Arr.chunksOf(unique, BIND_CHUNK), (chunk) => scoreWhere(sql.in("key", chunk)), { concurrency: 1 })
      const read = yield* decoded(chunks.flat(), decodeScored, "a found key")
      return Arr.sort(read, bestFirst).slice(0, options.limit)
    }))),
    has: (keys) => medium(`the space ${space} could not be read`)(Effect.gen(function* () {
      if (keys.length === 0) return []
      const unique = Arr.dedupe(keys)
      const chunks = yield* Effect.forEach(
        Arr.chunksOf(unique, BIND_CHUNK),
        (chunk) => sql`SELECT key FROM ${vectors} WHERE space = ${space} AND ${sql.in("key", chunk)}`,
        { concurrency: 1 },
      )
      const held = new Set((yield* decoded(chunks.flat(), decodeKey, "a key")).map((row) => row.key))
      return unique.filter((key) => held.has(key))
    })),
  })
  // Each call is one span, `postgres_vectors.<call>`.
  return VectorStore.of({
    put: (entries) => store.put(entries).pipe(Effect.withSpan("postgres_vectors.put")),
    search: (vector, options) => store.search(vector, options).pipe(Effect.withSpan("postgres_vectors.search")),
    has: (keys) => store.has(keys).pipe(Effect.withSpan("postgres_vectors.has")),
  })
}

/**
 * Vectors in a schema of a Postgres database (ADR 0047), over the `SqlClient` the host provides and pgvector:
 * `VectorSpaces`, and a `VectorStore` that is its space `space` (`default` unless named). Node 24 and Bun alike: it
 * imports no driver.
 *
 * - Two tables in the schema (`efferent_vectors` unless the host names another): `store`, its one row
 *   (`POSTGRES_VECTORS_STORE`, `POSTGRES_INDEX_LAYOUT`), and `vectors`, a row a key of a space, the vector pgvector's
 *   `vector`, passed as text. Made under advisory locks as the layer is built, with pgvector's extension when the
 *   database has none; a schema of anything else is refused (`IndexOpenFailed`, `Format`), left as it was.
 * - A third table, `generations`, counts each space's drops.
 * - A put is one transaction at READ COMMITTED (a savepoint of the host's transaction, when it is in one) under an
 *   advisory lock of its space, so the first vector of a space sets its length once; a put of a space of
 *   `VectorSpaces` locks the space's generation row and checks it, as the database holds it now, against the one it
 *   carries (ADR 0048), so a drop committed since the host's transaction began is seen whatever its isolation; whole
 *   or nothing. Each vector is kept at length 1 (`unitVector`), so a cosine is always finite. A search is exact, its
 *   length checked and its rows scored in one transaction under a shared lock of the space: every candidate row's
 *   cosine (`1 - <=>`, 0 for a vector of zeros), the rows at or above the `limit`-th score read and ordered in code,
 *   ties by key in code-unit order. A drop counts one more generation, locking its row, then deletes the space's rows,
 *   in one transaction under the space's lock; inside a host's transaction above READ COMMITTED it is refused, with
 *   nothing changed (`ErasureRefused`, ADR 0048), since its delete could not see a row put since the snapshot.
 * - A page of a space's keys (ADR 0049) is one statement: the keys after the cursor by their UTF-8 bytes
 *   (`convert_to`, never a collation), one more than the limit; the database sorts the space's keys for it, as a
 *   search scores its rows.
 *
 * A database that fails is `VectorsUnavailable`, with its words.
 *
 * @public
 */
export const postgresVectors = (options: PostgresVectorsOptions = {}): Layer.Layer<VectorSpaces | VectorStore, IndexOpenFailed, SqlClient.SqlClient> =>
  Layer.effectContext(Effect.gen(function* () {
    const index = yield* openIndex(options.schema ?? DEFAULT_VECTORS_SCHEMA, POSTGRES_VECTORS_STORE, POSTGRES_INDEX_LAYOUT, ({ sql, table, vector }) =>
      Effect.asVoid(sql`CREATE TABLE ${table("vectors")} (
        space text NOT NULL,
        key text NOT NULL,
        dims integer NOT NULL,
        vector ${vector} NOT NULL,
        CONSTRAINT index_vector PRIMARY KEY (space, key)
      )`))
    const spaces = VectorSpaces.of({
      generation: (name) => medium(`the generation of the space ${name} could not be read`)(Effect.map(index.generationOf(name), Generation.make))
        .pipe(Effect.withSpan("postgres_vectors.generation")),
      space: (name, at) => spaceOf(index, name, Option.some(at)),
      // Under the lock every put of the space takes: a put not yet committed is erased with the rest, or waits for the
      // drop and then finds the generation moved.
      drop: (name) => erasing(`the space ${name} could not be dropped`)(index.own(Effect.gen(function* () {
        // In a host's transaction that reads from a snapshot, the delete could not see a vector another connection put
        // since it began: refused, before anything is changed (ADR 0048).
        yield* index.refuseSnapshot(`The drop of the space ${name}`)
        yield* index.lock(name, true)
        // The generation row first: a put that holds it is waited for, and then finds the generation moved.
        yield* index.countErased(name)
        yield* index.sql`DELETE FROM ${index.table("vectors")} WHERE space = ${name}`
      }))).pipe(Effect.withSpan("postgres_vectors.drop")),
      // A page in one statement, ordered by the keys' UTF-8 bytes (`convert_to`), never by a collation, so it pages as
      // the store in memory does; one more key than the limit read, to know whether more follow (ADR 0049).
      keys: (name, request) => unavailable(`the keys of the space ${name} could not be listed`)(Effect.gen(function* () {
        yield* Option.match(refusedKeys(request), { onNone: () => Effect.void, onSome: Effect.fail })
        const vectors = index.table("vectors")
        const rows = yield* (request.after === undefined
          ? index.sql`SELECT key FROM ${vectors} WHERE space = ${name} ORDER BY convert_to(key, 'UTF8') LIMIT ${request.limit + 1}`
          : index.sql`SELECT key FROM ${vectors} WHERE space = ${name} AND convert_to(key, 'UTF8') > convert_to(${request.after}::text, 'UTF8')
              ORDER BY convert_to(key, 'UTF8') LIMIT ${request.limit + 1}`)
        const read = (yield* decoded(rows, decodeKey, "a key")).map((row) => row.key)
        const page = read.slice(0, request.limit)
        const last = page.at(-1)
        return { keys: page, next: read.length > request.limit && last !== undefined ? Option.some(last) : Option.none() }
      })).pipe(Effect.withSpan("postgres_vectors.keys")),
    })
    return Context.make(VectorSpaces, spaces).pipe(Context.add(VectorStore, spaceOf(index, options.space ?? DEFAULT_SPACE, Option.none())))
  }))
