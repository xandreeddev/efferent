import { Array as Arr, Context, Effect, Layer, Option, Result, Schema } from "effect"
import type { SqlClient, SqlError } from "effect/sql"
import { Scored, VectorKey, VectorsUnavailable } from "../../contracts/vector-store/vector-store.entity.js"
import type { SpaceName, VectorsRefused } from "../../contracts/vector-store/vector-store.entity.js"
import { bestFirst, refusedPut, refusedSearch } from "../../contracts/vector-store/vector-store.entity.functions.js"
import { VectorSpaces } from "../../contracts/vector-store/vector-spaces.port.js"
import { VectorStore } from "../../contracts/vector-store/vector-store.port.js"
import { openIndex } from "./postgres-index.adapter.js"
import type { OpenedIndex } from "./postgres-index.adapter.js"
import { DEFAULT_SPACE, DEFAULT_VECTORS_SCHEMA, DimsRow, POSTGRES_VECTORS_STORE } from "./postgres-index.entity.js"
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

/** Rows decoded, or the store's defect: a row the store wrote that does not read back is no medium's failure. */
const decoded = <A>(rows: ReadonlyArray<unknown>, decode: (row: unknown) => Result.Result<A, unknown>, what: string) =>
  Effect.orDie(Effect.fromResult(Result.mapError(Result.all(rows.map(decode)), () => new Error(`${what} does not read back as the store wrote it`))))

/** A space of the index, as the `VectorStore` contract says it. */
const spaceOf = (index: OpenedIndex, space: SpaceName | string) => {
  const { sql, table, vector, distance, norm, own } = index
  const vectors = table("vectors")
  /** The length of the space's vectors, when it holds one. */
  const dimensionOf = Effect.flatMap(sql`SELECT dims FROM ${vectors} WHERE space = ${space} LIMIT 1`,
    (rows) => Effect.map(decoded(rows, decodeDims, "a vector's length"), (read) => Option.map(Arr.head(read), (row) => row.dims)))
  const store = VectorStore.of({
    put: (entries) => unavailable(`vectors could not be put in the space ${space}`)(own(Effect.gen(function* () {
      // One put of a space at a time, so the first vector of a space sets its length once.
      yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`${POSTGRES_VECTORS_STORE}:${index.schema}:${space}`}))`
      yield* Option.match(refusedPut(yield* dimensionOf, entries), { onNone: () => Effect.void, onSome: Effect.fail })
      for (const entry of entries) {
        yield* sql`INSERT INTO ${vectors} (space, key, dims, vector) VALUES (${space}, ${entry.key}, ${entry.vector.length}, ${vectorText(entry.vector)}::${vector})
          ON CONFLICT (space, key) DO UPDATE SET dims = EXCLUDED.dims, vector = EXCLUDED.vector`
      }
    }))),
    search: (searched, options) => unavailable(`the space ${space} could not be searched`)(Effect.gen(function* () {
      yield* Option.match(refusedSearch(yield* dimensionOf, searched, options), { onNone: () => Effect.void, onSome: Effect.fail })
      if (options.among !== undefined && options.among.length === 0) return []
      const asked = vectorText(searched)
      const among = options.among === undefined ? sql.literal("TRUE") : sql.in("key", Arr.dedupe(options.among))
      // Every candidate's cosine, worked out by the database (0 for a vector of zeros, which pgvector gives none for);
      // the rows at or above the `limit`-th score are read, and ordered here, so ties are in code-unit order.
      const rows = yield* sql`
        WITH scored AS (
          SELECT key, CASE WHEN ${norm}(vector) = 0 OR ${norm}(${asked}::${vector}) = 0 THEN 0::float8
            ELSE 1 - (vector ${distance} ${asked}::${vector}) END AS score
          FROM ${vectors} WHERE space = ${space} AND ${among}
        )
        SELECT key, score FROM scored
        WHERE score >= coalesce((SELECT score FROM scored ORDER BY score DESC LIMIT 1 OFFSET ${options.limit - 1}), '-Infinity'::float8)`
      const read = yield* decoded(rows, decodeScored, "a found key")
      return Arr.sort(read, bestFirst).slice(0, options.limit)
    })),
    has: (keys) => medium(`the space ${space} could not be read`)(Effect.gen(function* () {
      if (keys.length === 0) return []
      const rows = yield* sql`SELECT key FROM ${vectors} WHERE space = ${space} AND ${sql.in("key", Arr.dedupe(keys))}`
      const held = new Set((yield* decoded(rows, decodeKey, "a key")).map((row) => row.key))
      return Arr.dedupe(keys).filter((key) => held.has(key))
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
 * - A put is one transaction at READ COMMITTED under a lock of its space, so the first vector of a space sets its
 *   length once; whole or nothing. A search is exact: every candidate row's cosine (`1 - <=>`, 0 for a vector of
 *   zeros), the rows at or above the `limit`-th score read and ordered in code, ties by key in code-unit order. A drop
 *   deletes the space's rows.
 *
 * A database that fails is `VectorsUnavailable`, with its words.
 *
 * @public
 */
export const postgresVectors = (options: PostgresVectorsOptions = {}): Layer.Layer<VectorSpaces | VectorStore, IndexOpenFailed, SqlClient.SqlClient> =>
  Layer.effectContext(Effect.gen(function* () {
    const index = yield* openIndex(options.schema ?? DEFAULT_VECTORS_SCHEMA, POSTGRES_VECTORS_STORE, ({ sql, table, vector }) =>
      Effect.asVoid(sql`CREATE TABLE ${table("vectors")} (
        space text NOT NULL,
        key text NOT NULL,
        dims integer NOT NULL,
        vector ${vector} NOT NULL,
        CONSTRAINT index_vector PRIMARY KEY (space, key)
      )`))
    const spaces = VectorSpaces.of({
      space: (name) => spaceOf(index, name),
      drop: (name) => medium(`the space ${name} could not be dropped`)(Effect.asVoid(index.sql`DELETE FROM ${index.table("vectors")} WHERE space = ${name}`))
        .pipe(Effect.withSpan("postgres_vectors.drop")),
    })
    return Context.make(VectorSpaces, spaces).pipe(Context.add(VectorStore, spaceOf(index, options.space ?? DEFAULT_SPACE)))
  }))
