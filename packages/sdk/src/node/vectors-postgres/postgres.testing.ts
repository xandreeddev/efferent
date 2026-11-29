import { Context, Effect, Layer, Redacted, Schedule } from "effect"
import { SqlClient } from "effect/sql"
import { PgClient } from "@effect/sql-pg"
import { INDEX_LOCK_NAMESPACE } from "./postgres-index.entity.js"

/*
 * What the Postgres tests of the indexes and of erasure share: the database `EFFERENT_TEST_POSTGRES_URL` names (CI sets
 * it, on an image with pgvector, and fails without it; a workstation without one skips what needs it), a client of a
 * test's own, and a fresh schema dropped with the scope.
 */

export const postgresUrl = process.env["EFFERENT_TEST_POSTGRES_URL"] ?? ""
/** Skipped on a workstation with no database; never in CI, where a missing one fails the tests that need it. */
export const postgresOff = postgresUrl.length === 0 && process.env["CI"] === undefined

/** A client of its own, a pool as another process would have. */
export const pgClient = () => PgClient.layer({ url: Redacted.make(postgresUrl), maxConnections: 4 })

/** A host's client, built in the scope: a layer built over it joins the transaction the host has open. */
export const hostClient = Effect.map(Effect.orDie(Layer.build(pgClient())), (built) => Context.get(built, SqlClient.SqlClient))

/** Run `work` in a transaction of the host's client at REPEATABLE READ, as a host whose transactions are that would. */
export const repeatableRead = <A, E, R>(host: SqlClient.SqlClient, work: Effect.Effect<A, E, R>) =>
  host.withTransaction(work).pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN ISOLATION LEVEL REPEATABLE READ"))

/**
 * Wait until a connection waits for the index's own lock of `name` in `schema` of `store` (its two keys, as
 * `OpenedIndex.lock` takes it), not granted: what a test of a lock waits for, never a sleep, and never another lock.
 */
export const waitsOnLock = (store: string, schema: string, name: string) => Effect.suspend(() => onDatabase((sql) => sql<{ readonly waiting: number }>`
  SELECT count(*)::int AS waiting FROM pg_locks
  WHERE locktype = 'advisory' AND NOT granted AND objsubid = 2
    AND classid::bigint = ${INDEX_LOCK_NAMESPACE} AND objid::bigint = (hashtext(${`${store}:${schema}:${name}`})::bigint & 4294967295)`.pipe(
  Effect.repeat({ until: (rows) => (rows[0]?.waiting ?? 0) > 0, schedule: Schedule.spaced("20 millis") }),
  Effect.timeout("10 seconds"),
)))

/** Run statements on a client of their own. */
export const onDatabase = <A, E>(work: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  Effect.scoped(Effect.flatMap(Effect.orDie(Layer.build(pgClient())), (built) => work(Context.get(built, SqlClient.SqlClient))))

/** A fresh schema's name for the scope, dropped with everything in it when the scope closes. */
export const freshSchema = Effect.acquireRelease(
  Effect.sync(() => `efferent_test_${crypto.randomUUID().replaceAll("-", "")}`),
  (schema) => Effect.orDie(onDatabase((sql) => sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`)),
)

/** How many rows of a table of a schema hold `text` anywhere in a text column, as the database counts them. */
export const rowsHolding = (schema: string, table: string, column: string, text: string) =>
  onDatabase((sql) => Effect.map(
    sql<{ readonly n: number }>`SELECT count(*)::int AS n FROM ${sql(`${schema}.${table}`)} WHERE position(${text} in ${sql(column)}) > 0`,
    (rows) => rows[0]?.n ?? -1,
  ))
