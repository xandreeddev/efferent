import { Array as Arr, Clock, Duration, Effect, Layer, Option, Result, Schema } from "effect"
import { SqlClient } from "effect/sql"
import type { SqlError } from "effect/sql"
import { byCreation, JournalStorage, JournalStorageError, Seq, SessionHeader, StoredEvent } from "@xandreed/core"
import type { JournalRead, SessionId } from "@xandreed/core"
import { JournalOpenFailed } from "../writer/writer.entity.js"
import {
  ClockRow,
  DEFAULT_POSTGRES_SCHEMA,
  EventRow,
  FoundSchema,
  PLACE_KEY,
  PlaceRow,
  POSTGRES_LAYOUT,
  POSTGRES_STORE,
  PostgresMarker,
  ReadHeaderRow,
  SESSION_KEY,
  SessionRow,
  StoreColumns,
} from "./postgres-journal.entity.js"
import type { PostgresJournalOptions, PostgresTimeouts } from "./postgres-journal.entity.js"
import { schemaProblem, sqlMessageOf, storageErrorOf } from "./postgres-journal.entity.functions.js"

const headerJson = Schema.fromJsonString(SessionHeader)
const eventJson = Schema.fromJsonString(StoredEvent)
const decodeHeader = Schema.decodeUnknownResult(headerJson)
const decodeEvent = Schema.decodeUnknownResult(eventJson)
const encodeHeader = Schema.encodeUnknownEffect(headerJson)
const encodeEvent = Schema.encodeUnknownEffect(eventJson)
const decodeFound = Schema.decodeUnknownResult(FoundSchema)

/**
 * The journal's own transactions on `sql`, its erasure's too (ADR 0038, amended), each at READ COMMITTED whatever the
 * host's client or the database sets as the default: each statement sees what other writers committed before it, so
 * the second of two appends at one place meets the first's key (a unique violation, `SeqConflict`) rather than a
 * serialization failure, and a layer that waited on the advisory lock sees the tables the first made. Each sets its own
 * bounds as it begins (`SET LOCAL statement_timeout` and `lock_timeout`, `PostgresTimeouts`, 30 and 10 seconds), so a
 * statement past them is cancelled, the transaction rolled back, and nothing it did committed. Inside a transaction the
 * host opened on the same client, it is a savepoint of that transaction, at its isolation and under the host's bounds,
 * committed or rolled back with it. A bound that is no finite time above zero dies here, where the layer is built.
 */
export const ownTransaction = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, timeouts: PostgresTimeouts | undefined) {
  /** The database's bounds on each own transaction, in whole milliseconds. */
  const statementMs = Math.ceil(Duration.toMillis(timeouts?.statement ?? "30 seconds"))
  const lockMs = Math.ceil(Duration.toMillis(timeouts?.lock ?? "10 seconds"))
  if (![statementMs, lockMs].every((millis) => Number.isFinite(millis) && millis > 0)) {
    return yield* Effect.die(new Error(`a Postgres journal's timeouts are finite times above zero, not ${statementMs} and ${lockMs} milliseconds`))
  }
  /** The bounds, set for the transaction that runs this alone. Whole milliseconds, checked above: no text of the host's. */
  const bounds = Effect.andThen(sql.unsafe(`SET LOCAL statement_timeout = ${statementMs}`), sql.unsafe(`SET LOCAL lock_timeout = ${lockMs}`))
  return <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.flatMap(Effect.serviceOption(sql.transactionService), (outer) =>
    sql.withTransaction(Option.isSome(outer) ? work : Effect.andThen(bounds, work)).pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN ISOLATION LEVEL READ COMMITTED")))
})
const decodeThere = Schema.decodeUnknownResult(Schema.Struct({ there: Schema.Boolean }))

/**
 * Whether `schema` holds a journal of this layout, its `store` row read and nothing else: a layer built over a journal's
 * tables (its erasure, its index of sessions by owner) refuses any other schema (`JournalOpenFailed`, `Format`), writing
 * nothing to it.
 */
export const journalMarked = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, schema: string, why: string) {
  const marked = yield* sql`SELECT to_regclass(${`${schema}.store`}) IS NOT NULL AS there`.pipe(
    Effect.flatMap((rows) => Result.getOrElse(decodeThere(rows[0]), () => ({ there: false })).there
      ? sql`SELECT store, layout FROM ${sql(`${schema}.store`)}`
      : Effect.succeed([])),
    Effect.catchTag("SqlError", (cause) => Effect.fail(new JournalOpenFailed({ reason: "Unavailable", store: schema, message: `the journal's schema ${schema} could not be read: ${sqlMessageOf(cause)}`, cause }))),
  )
  const marker = marked.length === 1 ? decodeMarker(marked[0]) : Result.fail(undefined)
  if (Result.isFailure(marker) || marker.success.store !== POSTGRES_STORE || marker.success.layout !== POSTGRES_LAYOUT) {
    return yield* Effect.fail(new JournalOpenFailed({ reason: "Format", store: schema, message: `the schema ${schema} holds no journal of layout ${POSTGRES_LAYOUT}: ${why}` }))
  }
})
const decodeColumns = Schema.decodeUnknownResult(StoreColumns)
const decodeMarker = Schema.decodeUnknownResult(PostgresMarker)
const decodeSessionRow = Schema.decodeUnknownResult(SessionRow)
const decodeReadHeader = Schema.decodeUnknownResult(ReadHeaderRow)
const decodeEventRow = Schema.decodeUnknownResult(EventRow)
const decodePlace = Schema.decodeUnknownResult(PlaceRow)
const decodeClock = Schema.decodeUnknownResult(ClockRow)

const missing = (id: SessionId) => new JournalStorageError({ reason: "SessionMissing", message: `no session ${id}` })
const exists = (id: SessionId) => new JournalStorageError({ reason: "SessionExists", message: `session ${id} exists` })
const unreadable = (what: string) => new JournalStorageError({ reason: "Unreadable", message: `${what} is not a journal's` })

/** Rows a query gives, each decoded; a row that does not decode is `Unreadable`. */
const decodedRows = <A>(rows: ReadonlyArray<unknown>, decode: (row: unknown) => Result.Result<A, unknown>, what: string): Result.Result<ReadonlyArray<A>, JournalStorageError> =>
  Result.all(rows.map((row) => Result.mapError(decode(row), () => unreadable(what))))

/**
 * Journals in a schema of a Postgres database, over the `SqlClient` the host
 * provides (a Postgres client's layer: the connection, its pool and its
 * credentials are the host's). Node 24 and Bun alike: it imports no driver.
 *
 * - Three tables in the schema (`efferent` unless the host names another):
 *   `store`, `sessions` and `events`, a header and an event each a row of JSON
 *   text, the core schemas' encoding. An append is one transaction that checks
 *   the place and inserts the event; a branch is one transaction too. Each of
 *   the journal's transactions runs at READ COMMITTED, whatever the host's or
 *   the database's default. What a call returns is committed when it returns,
 *   unless it was called inside a transaction the host opened on the same
 *   client: then it is a savepoint of that transaction, at its isolation, and
 *   commits or rolls back with it (a host may put a turn's claim inside its
 *   own transaction).
 * - Many writers: several processes may write one schema at once, and no
 *   process takes it. Two appends at one place are refused by the events'
 *   primary key (`journal_place`): the second is `SeqConflict` and writes
 *   nothing, so of two writers that race to open a turn of one session, one
 *   gets `SessionBusy`. That needs a client that reports a unique violation
 *   with the constraint's name, as `@effect/sql-pg` does; with one that does
 *   not, the race's loser is `Unavailable`. A turn whose writer died stays
 *   open until the host closes it (`Sessions.recover`): which writers are
 *   gone is the host's to know (ADR 0038). An event's `at` is the database's
 *   clock (`clock_timestamp()`, read in the append's transaction), the clock
 *   `now` reads, which every writer shares (ADR 0043).
 * - The schema and its tables are made as the layer is built, when they are
 *   not there, under an advisory lock, so layers built at once agree. The
 *   `store` table's one row (`POSTGRES_STORE`, `POSTGRES_LAYOUT`) is checked
 *   as it opens: another layout or store, a `store` table of other columns, or
 *   a schema that holds other tables and no such row, is refused
 *   (`JournalOpenFailed`, `Format`), left as it was. A client that is no
 *   Postgres client is refused too.
 *
 * A row that does not decode is `Unreadable`; a database that fails is
 * `Unavailable`. Each call is one span, `journal_postgres.<call>`.
 *
 * @public
 */
export const postgresJournal = (options: PostgresJournalOptions = {}): Layer.Layer<JournalStorage, JournalOpenFailed, SqlClient.SqlClient> => Layer.effect(JournalStorage, Effect.gen(function* () {
  const schema = options.schema ?? DEFAULT_POSTGRES_SCHEMA
  yield* Option.match(schemaProblem(schema), { onNone: () => Effect.void, onSome: (problem) => Effect.die(new Error(problem)) })
  // The host's client may rename columns as it reads them; the journal's names are its own.
  const sql = (yield* SqlClient.SqlClient).withoutTransforms()
  const own = yield* ownTransaction(sql, options.timeouts)
  const table = (name: string) => sql(`${schema}.${name}`)
  const store = table("store")
  const sessions = table("sessions")
  const events = table("events")
  const format = (message: string) => new JournalOpenFailed({ reason: "Format", store: schema, message })

  if (!sql.onDialectOrElse({ pg: () => true, orElse: () => false })) {
    return yield* Effect.fail(format(`the client of the journal's schema ${schema} is not a Postgres client`))
  }

  /**
   * Make the schema and its tables when they are not there, or check that what is there is a journal of this
   * layout: one transaction under an advisory lock of the schema's, so layers built at once make the tables once.
   */
  const opened = Effect.gen(function* () {
    yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`${POSTGRES_STORE}:${schema}`}))`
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
      yield* sql`CREATE TABLE ${store} (store text NOT NULL, layout integer NOT NULL)`
      yield* sql`CREATE TABLE ${sessions} (id text NOT NULL, header text NOT NULL, CONSTRAINT ${sql(SESSION_KEY)} PRIMARY KEY (id))`
      yield* sql`CREATE TABLE ${events} (
        session text NOT NULL,
        seq integer NOT NULL,
        event text NOT NULL,
        CONSTRAINT ${sql(PLACE_KEY)} PRIMARY KEY (session, seq),
        FOREIGN KEY (session) REFERENCES ${sessions} (id)
      )`
      yield* sql`INSERT INTO ${store} (store, layout) VALUES (${POSTGRES_STORE}, ${POSTGRES_LAYOUT})`
      return
    }
    if (!found.marked) {
      return yield* Effect.fail(format(`the schema ${schema} holds other tables and no journal's store row: it is not a journal's schema`))
    }
    // A `store` table of another's, with other columns, is no journal's: its columns are read before its rows.
    const columns = yield* sql`
      SELECT count(*)::int AS columns, count(*) FILTER (WHERE attname IN ('store', 'layout'))::int AS ours
      FROM pg_catalog.pg_attribute
      WHERE attrelid = to_regclass(${`${schema}.store`}) AND attnum > 0 AND NOT attisdropped`
    const shape = yield* Effect.mapError(Effect.fromResult(decodeColumns(columns[0])), () => format(`what the store table of the schema ${schema} holds could not be read`))
    if (shape.columns !== 2 || shape.ours !== 2) {
      return yield* Effect.fail(format(`the schema ${schema} holds a store table that is not a journal's: it is not a journal's schema`))
    }
    const markers = yield* sql`SELECT store, layout FROM ${store}`
    const marker = Arr.match(markers, {
      onEmpty: () => Result.fail("it has no row"),
      onNonEmpty: (rows) => rows.length > 1 ? Result.fail("it has more than one row") : Result.mapError(decodeMarker(rows[0]), () => "its row is no store's"),
    })
    if (Result.isFailure(marker)) {
      return yield* Effect.fail(format(`the store table of the schema ${schema} does not say what it holds: ${marker.failure}`))
    }
    if (marker.success.store !== POSTGRES_STORE) {
      return yield* Effect.fail(format(`the schema ${schema} is another store's (${marker.success.store}), not a journal's`))
    }
    if (marker.success.layout !== POSTGRES_LAYOUT) {
      return yield* Effect.fail(format(`the schema ${schema} is at layout ${marker.success.layout}; this release reads layout ${POSTGRES_LAYOUT} only, and does not migrate`))
    }
  })
  yield* own(opened).pipe(
    Effect.catchTag("SqlError", (cause) => Effect.fail(new JournalOpenFailed({ reason: "Unavailable", store: schema, message: `the journal's schema ${schema} could not be opened: ${sqlMessageOf(cause)}`, cause }))),
  )

  /** Whether a session is there, and the place of its last event. */
  const placeOf = (id: SessionId) => Effect.flatMap(
    sql`SELECT EXISTS (SELECT 1 FROM ${sessions} WHERE id = ${id}) AS there, (SELECT max(seq) FROM ${events} WHERE session = ${id}) AS last`,
    (rows) => Effect.fromResult(Result.mapError(decodePlace(rows[0]), () => unreadable(`the place of ${id}`))),
  )
  /**
   * The journal's clock (ADR 0043): the database's, which every writer of the schema shares, `clock_timestamp()`, the
   * time of the statement, never `now()`, which inside a transaction is the time it began; or, as the host asked,
   * Effect's (`clock: "effect"`). `at`, `now` and an append's `before` all read this one.
   */
  const clock: Effect.Effect<number, JournalStorageError | SqlError.SqlError> = options.clock === "effect" ? Clock.currentTimeMillis : Effect.flatMap(
    sql`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now`,
    (rows) => Effect.fromResult(Result.mapBoth(decodeClock(rows[0]), { onFailure: () => unreadable("the database's clock"), onSuccess: (row) => row.now })),
  )
  /** A call's database failure as the contract says it. */
  const refused = (what: string) => <A, R>(call: Effect.Effect<A, JournalStorageError | SqlError.SqlError, R>) =>
    Effect.catchTag(call, "SqlError", (error) => Effect.fail(storageErrorOf(what, error)))

  return JournalStorage.of({
    create: Effect.fn("journal_postgres.create")(function* (header) {
      const text = yield* Effect.orDie(encodeHeader(header))
      yield* refused(`session ${header.id} could not be created`)(own(sql`INSERT INTO ${sessions} (id, header) VALUES (${header.id}, ${text})`))
    }),
    append: Effect.fn("journal_postgres.append")(function* (id, expectedSeq, turn, event, options) {
      return yield* refused(`an event could not be appended to ${id}`)(own(Effect.gen(function* () {
        const place = yield* placeOf(id)
        if (!place.there) return yield* Effect.fail(missing(id))
        const last = place.last ?? 0
        if (last !== expectedSeq) return yield* Effect.fail(new JournalStorageError({ reason: "SeqConflict", message: `the journal is at ${last}, not ${expectedSeq}` }))
        // Stamped with the database's clock, in the transaction that stores it: the clock `now` reads (ADR 0043). An
        // append due before a time is refused, in that transaction, when its stamp is at or past it (ADR 0044).
        const at = yield* clock
        if (options?.before !== undefined && at >= options.before) {
          return yield* Effect.fail(new JournalStorageError({ reason: "PastDeadline", message: `an append at ${at} was to be stored before ${options.before}` }))
        }
        const stored: StoredEvent = { seq: Seq.make(expectedSeq + 1), at, turn, ...event }
        const text = yield* Effect.orDie(encodeEvent(stored))
        yield* sql`INSERT INTO ${events} (session, seq, event) VALUES (${id}, ${stored.seq}, ${text})`
        return stored
      })))
    }),
    read: Effect.fn("journal_postgres.read")(function* (id, from, request) {
      return yield* refused(`session ${id} could not be read`)(own(Effect.gen(function* () {
        const limit = request?.limit
        const bounded = limit !== undefined && Number.isSafeInteger(limit) && limit > 0
        // READ COMMITTED gives each statement its own snapshot. Reading these separately could
        // pair an erased session's owner with records of its replacement. Place zero carries the
        // header once, even for an empty page. Limit the event scan before combining the rows.
        const last = bounded ? sql`(SELECT max(seq) FROM ${events} WHERE session = ${id})` : sql.literal("NULL::integer")
        const [first, ...rows] = yield* sql`
          SELECT 0 AS seq, header, ${last} AS last, NULL::text AS event FROM ${sessions} WHERE id = ${id}
          UNION ALL
          (SELECT seq, NULL, NULL, event FROM ${events} WHERE session = ${id} AND seq >= ${from ?? 1}
           ORDER BY seq LIMIT ${bounded ? limit : null})
          ORDER BY seq`
        if (first === undefined) return yield* Effect.fail(missing(id))
        const row = yield* Effect.fromResult(Result.mapError(decodeReadHeader(first), () => unreadable(`the session row of ${id}`)))
        const header = yield* Effect.fromResult(Result.mapError(decodeHeader(row.header), () => unreadable(`the header of ${id}`)))
        return yield* Effect.fromResult(Result.flatMap(
          decodedRows(rows, decodeEventRow, `an event row of ${id}`),
          (read) => Result.map(
            Result.all(read.map((row) => Result.mapError(
              Result.filterOrFail(decodeEvent(row.event), (one) => one.seq === row.seq, () => undefined),
              () => unreadable(`the event at place ${row.seq} of ${id}`),
            ))),
            (stored): JournalRead => ({ header, events: stored, ...(bounded ? { last: Seq.make(row.last ?? 0) } : {}) }),
          ),
        ))
      })))
    }),
    list: refused("the sessions could not be listed")(own(Effect.flatMap(
      sql`SELECT header FROM ${sessions}`,
      (rows) => Effect.fromResult(Result.flatMap(
        decodedRows(rows, decodeSessionRow, "a session row"),
        (read) => Result.map(
          Result.all(read.map((row) => Result.mapError(decodeHeader(row.header), () => unreadable("a session header")))),
          (headers) => Arr.sort(headers, byCreation),
        ),
      )),
    ))).pipe(Effect.withSpan("journal_postgres.list")),
    fork: Effect.fn("journal_postgres.fork")(function* (header) {
      const text = yield* Effect.orDie(encodeHeader(header))
      const { of, through } = header.branch
      yield* refused(`a branch of ${of} could not be made`)(own(Effect.gen(function* () {
        const own = yield* placeOf(header.id)
        if (own.there) return yield* Effect.fail(exists(header.id))
        const source = yield* placeOf(of)
        if (!source.there) return yield* Effect.fail(missing(of))
        const last = source.last ?? 0
        if (through > last) return yield* Effect.fail(new JournalStorageError({ reason: "SeqConflict", message: `the journal of ${of} is at ${last}, not ${through}` }))
        yield* sql`INSERT INTO ${sessions} (id, header) VALUES (${header.id}, ${text})`
        // The events as they were stored: each row's JSON as it is, under the branch's id.
        yield* sql`INSERT INTO ${events} (session, seq, event) SELECT ${header.id}, seq, event FROM ${events} WHERE session = ${of} AND seq <= ${through}`
      })))
    }),
    now: refused("the journal's clock could not be read")(options.clock === "effect" ? clock : own(clock)).pipe(Effect.withSpan("journal_postgres.now")),
  })
}))
