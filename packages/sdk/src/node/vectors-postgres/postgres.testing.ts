import { Context, Effect, Layer, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { PgClient } from "@effect/sql-pg"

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
