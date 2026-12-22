import { Array as Arr, Effect, Option, Result, Schema } from "effect"
import { SqlClient } from "effect/sql"
import type { SqlError, Statement } from "effect/sql"
import { ErasureRefused } from "../../contracts/erasure/erasure.entity.js"
import { ExtensionRow, FoundSchema, GenerationRow, INDEX_LOCK_NAMESPACE, IndexMarker, IndexOpenFailed, StoreColumns } from "./postgres-index.entity.js"
import { indexSchemaProblem, indexSqlMessageOf, quotedIdentifier } from "./postgres-index.entity.functions.js"

const decodeIsolation = Schema.decodeUnknownResult(Schema.Struct({ isolation: Schema.String }))
const decodeGeneration = Schema.decodeUnknownResult(GenerationRow)
const decodeFound = Schema.decodeUnknownResult(FoundSchema)
const decodeColumns = Schema.decodeUnknownResult(StoreColumns)
const decodeMarker = Schema.decodeUnknownResult(IndexMarker)
const decodeExtension = Schema.decodeUnknownResult(ExtensionRow)

/** The lock every index layer takes while it makes sure pgvector's extension is there: one for the whole database. */
const EXTENSION_LOCK = "efferent.kernel:extension:vector"

/** A name never erased, whose vectors have no length yet. */
const UNTOUCHED: GenerationRow = { generation: 0, dims: {} }

/** A generation's row read back, or the store's defect. */
const generationIn = (rows: ReadonlyArray<unknown>) => Arr.match(rows, {
  onEmpty: () => Effect.succeed(UNTOUCHED),
  onNonEmpty: ([row]) => Effect.orDie(Effect.fromResult(decodeGeneration(row))),
})

/** An index schema, opened: its client, its tables, and pgvector's type, operator and norm, qualified by their schema. */
export interface OpenedIndex {
  readonly sql: SqlClient.SqlClient
  readonly schema: string
  readonly table: (name: string) => Statement.Identifier
  /** pgvector's `vector` type, to cast a vector's text to. */
  readonly vector: Statement.Fragment
  /** pgvector's cosine distance, `<=>`, as an operator. */
  readonly distance: Statement.Fragment
  /** pgvector's `vector_norm`. */
  readonly norm: Statement.Fragment
  /** One of the index's own transactions, at READ COMMITTED whatever the database's default, as the journal's are. */
  readonly own: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E | SqlError.SqlError, R>
  /**
   * The advisory lock of a name (a space, an owner's hash) in the open transaction, held until it ends, under the
   * index's own namespace of locks (`INDEX_LOCK_NAMESPACE`): `exclusive` for a write or an erasure, shared for a read
   * that must not see a write between two of its statements.
   */
  readonly lock: (name: string, exclusive: boolean) => Effect.Effect<void, SqlError.SqlError>
  /** How many times a name was erased (0 before the first), as a plain read: what a writer reads before it works. */
  readonly generationOf: (name: string) => Effect.Effect<number, SqlError.SqlError>
  /**
   * The name's generation row locked in the open transaction until it ends (made at 0, with no length, when there is
   * none), its generation and its vectors' lengths, read as the database holds them now (ADR 0048): a change since a
   * host's transaction began fails the statement at REPEATABLE READ or above, which is none (`Option.none`), and is the
   * latest at READ COMMITTED. A writer checks the generation it carries and its vectors' length against this, in the
   * transaction it writes in, never against a read of its snapshot.
   */
  readonly holdGeneration: (name: string) => Effect.Effect<Option.Option<GenerationRow>, SqlError.SqlError>
  /** The length of a name's vectors of `model` set, by the first put after an erasure, its row held. */
  readonly claimLength: (name: string, model: string, length: number) => Effect.Effect<void, SqlError.SqlError>
  /** One more erasure of a name counted and its lengths forgotten, its generation row locked until the open transaction ends. */
  readonly countErased: (name: string) => Effect.Effect<void, SqlError.SqlError>
  /** Whether the open transaction is at READ COMMITTED, as the index's own are: a host's may read from a snapshot. */
  readonly readCommitted: Effect.Effect<boolean, SqlError.SqlError>
  /**
   * An erasure refused before it changes anything when the open transaction reads from a snapshot (ADR 0048): a host's
   * at REPEATABLE READ or SERIALIZABLE, whose delete could not see a row another connection put since it began.
   */
  readonly refuseSnapshot: (what: string) => Effect.Effect<void, ErasureRefused | SqlError.SqlError>
}

/** The isolations that read no snapshot: Postgres runs READ UNCOMMITTED as READ COMMITTED. */
const READ_COMMITTED: ReadonlySet<string> = new Set(["read committed", "read uncommitted"])

/** The isolation of the open transaction, as Postgres names it (`read committed`, `repeatable read`, `serializable`). */
const isolationOf = (sql: SqlClient.SqlClient) =>
  Effect.flatMap(sql`SELECT current_setting('transaction_isolation') AS isolation`, (rows) => Effect.orDie(Effect.fromResult(decodeIsolation(rows[0]))))

/**
 * Open an index schema (ADR 0047): the client checked to be Postgres's; under a database-wide advisory lock, pgvector's
 * extension created when it is not there and the schema it lives in read; then, under a lock of the schema's, the
 * schema and its tables made when it holds none (`create`, then the store row), or checked to be this store's at
 * `layout` (`POSTGRES_INDEX_LAYOUT` for vectors, `POSTGRES_PASSAGES_LAYOUT` for passages). All in one transaction at
 * READ COMMITTED. A schema of anything else is refused (`Format`) and left as it was; a database that fails or refuses
 * is `Unavailable`, with its words.
 */
export const openIndex = Effect.fn("postgres_index.open")(function* (
  schema: string,
  store: string,
  layout: number,
  create: (index: OpenedIndex) => Effect.Effect<void, SqlError.SqlError>,
): Effect.fn.Return<OpenedIndex, IndexOpenFailed, SqlClient.SqlClient> {
  yield* Option.match(indexSchemaProblem(schema), { onNone: () => Effect.void, onSome: (problem) => Effect.die(new Error(problem)) })
  // The host's client may rename columns as it reads them; the index's names are its own.
  const sql = (yield* SqlClient.SqlClient).withoutTransforms()
  const format = (message: string) => new IndexOpenFailed({ reason: "Format", schema, message })
  if (!sql.onDialectOrElse({ pg: () => true, orElse: () => false })) {
    return yield* Effect.fail(format(`the client of the index's schema ${schema} is not a Postgres client`))
  }
  const own = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    sql.withTransaction(work).pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN ISOLATION LEVEL READ COMMITTED"))
  const table = (name: string) => sql(`${schema}.${name}`)
  const opened = Effect.gen(function* () {
    const findExtension = sql`SELECT n.nspname AS schema FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector'`
    let extension = yield* findExtension
    if (extension.length === 0) {
      yield* sql`SELECT pg_advisory_xact_lock(${INDEX_LOCK_NAMESPACE}::int, hashtext(${EXTENSION_LOCK}))`
      extension = yield* findExtension
      if (extension.length === 0) {
        yield* sql`CREATE EXTENSION IF NOT EXISTS vector`
        extension = yield* findExtension
      }
    }
    const where = yield* Effect.mapError(Effect.fromResult(decodeExtension(extension[0])), () => format("where pgvector's extension lives could not be read"))
    const qualified = quotedIdentifier(where.schema)
    const generations = table("generations")
    const index: OpenedIndex = {
      sql,
      schema,
      table,
      vector: sql.literal(`${qualified}.vector`),
      distance: sql.literal(`OPERATOR(${qualified}.<=>)`),
      norm: sql.literal(`${qualified}.vector_norm`),
      own,
      lock: (name, exclusive) => Effect.asVoid(exclusive
        ? sql`SELECT pg_advisory_xact_lock(${INDEX_LOCK_NAMESPACE}::int, hashtext(${`${store}:${schema}:${name}`}))`
        : sql`SELECT pg_advisory_xact_lock_shared(${INDEX_LOCK_NAMESPACE}::int, hashtext(${`${store}:${schema}:${name}`}))`),
      generationOf: (name) => Effect.map(Effect.flatMap(sql`SELECT generation, dims FROM ${generations} WHERE name = ${name}`, generationIn), (row) => row.generation),
      // The row is locked without being written, so puts change nothing another transaction's snapshot can trip on: a
      // `FOR UPDATE` of it, or, when there is none, an insert of it at 0 (whose conflict with a row made since a
      // REPEATABLE READ snapshot fails as a drop since it does), then the `FOR UPDATE` again. Only the first put after
      // an erasure writes it, to set its vectors' length (`claimLength`).
      holdGeneration: (name) => Effect.gen(function* () {
        const locked = sql`SELECT generation, dims FROM ${generations} WHERE name = ${name} FOR UPDATE`
        const held = yield* locked
        if (held.length > 0) return yield* generationIn(held)
        const made = yield* sql`INSERT INTO ${generations} (name, generation) VALUES (${name}, 0) ON CONFLICT (name) DO NOTHING RETURNING generation, dims`
        return yield* generationIn(made.length > 0 ? made : yield* locked)
      }).pipe(
        Effect.map(Option.some),
        Effect.catchIf((error) => error.reason._tag === "SerializationError", () => Effect.succeed(Option.none<GenerationRow>())),
      ),
      claimLength: (name, model, length) => Effect.asVoid(sql`UPDATE ${generations} SET dims = dims || jsonb_build_object(${model}::text, ${length}::int) WHERE name = ${name}`),
      countErased: (name) => Effect.asVoid(sql`INSERT INTO ${generations} (name, generation) VALUES (${name}, 1)
        ON CONFLICT (name) DO UPDATE SET generation = ${generations}.generation + 1, dims = '{}'::jsonb`),
      readCommitted: Effect.map(isolationOf(sql), (row) => READ_COMMITTED.has(row.isolation)),
      refuseSnapshot: (what) => Effect.flatMap(isolationOf(sql), ({ isolation }) => READ_COMMITTED.has(isolation)
        ? Effect.void
        : Effect.fail(new ErasureRefused({
          reason: "isolation",
          message: `${what} was refused: it was asked inside a transaction at ${isolation.toUpperCase()}, whose delete could not see a row another connection put since it began. Erase outside the transaction, or in one at READ COMMITTED.`,
        }))),
    }
    yield* sql`SELECT pg_advisory_xact_lock(${INDEX_LOCK_NAMESPACE}::int, hashtext(${`${store}:${schema}`}))`
    const read = yield* sql`
      SELECT
        EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = ${schema}) AS there,
        count(c.oid)::int AS tables,
        coalesce(bool_or(c.relname = 'store'), false) AS marked
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`
    const found = yield* Effect.mapError(Effect.fromResult(decodeFound(read[0])), () => format(`what the schema ${schema} holds could not be read`))
    if (found.tables === 0) {
      if (!found.there) yield* sql`CREATE SCHEMA ${sql(schema)}`
      yield* sql`CREATE TABLE ${table("store")} (store text NOT NULL, layout integer NOT NULL)`
      yield* sql`CREATE TABLE ${generations} (name text NOT NULL PRIMARY KEY, generation integer NOT NULL, dims jsonb NOT NULL DEFAULT '{}'::jsonb)`
      yield* create(index)
      yield* sql`INSERT INTO ${table("store")} (store, layout) VALUES (${store}, ${layout})`
      return index
    }
    if (!found.marked) return yield* Effect.fail(format(`the schema ${schema} holds other tables and no index's store row: it is not this index's schema`))
    const columns = yield* sql`
      SELECT count(*)::int AS columns, count(*) FILTER (WHERE attname IN ('store', 'layout'))::int AS ours
      FROM pg_catalog.pg_attribute
      WHERE attrelid = to_regclass(${`${schema}.store`}) AND attnum > 0 AND NOT attisdropped`
    const shape = yield* Effect.mapError(Effect.fromResult(decodeColumns(columns[0])), () => format(`what the store table of the schema ${schema} holds could not be read`))
    if (shape.columns !== 2 || shape.ours !== 2) return yield* Effect.fail(format(`the schema ${schema} holds a store table that is not an index's: it is not this index's schema`))
    const markers = yield* sql`SELECT store, layout FROM ${table("store")}`
    const marker = Arr.match(markers, {
      onEmpty: () => Result.fail("it has no row"),
      onNonEmpty: (rows) => rows.length > 1 ? Result.fail("it has more than one row") : Result.mapError(decodeMarker(rows[0]), () => "its row is no store's"),
    })
    if (Result.isFailure(marker)) return yield* Effect.fail(format(`the store table of the schema ${schema} does not say what it holds: ${marker.failure}`))
    if (marker.success.store !== store) return yield* Effect.fail(format(`the schema ${schema} is another store's (${marker.success.store}), not ${store}'s`))
    if (marker.success.layout !== layout) {
      return yield* Effect.fail(format(`the schema ${schema} is at layout ${marker.success.layout}; this release reads layout ${layout} only, and does not migrate`))
    }
    return index
  })
  return yield* own(opened).pipe(
    Effect.catchTag("SqlError", (cause) => Effect.fail(new IndexOpenFailed({ reason: "Unavailable", schema, message: `the index's schema ${schema} could not be opened: ${indexSqlMessageOf(cause)}`, cause }))),
  )
})
