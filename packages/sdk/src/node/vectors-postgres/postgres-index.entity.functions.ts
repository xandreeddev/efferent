import { Option, Predicate } from "effect"
import type { SqlError } from "effect/sql"

/**
 * Why a schema name is not one an index takes, or none: 1 to 63 lower-case letters, digits and underscores, not
 * starting with a digit or `pg_`, as the journal's (ADR 0038): a longer name Postgres would cut without a word, and
 * one of these characters means the same quoted or not.
 */
export const indexSchemaProblem = (name: string): Option.Option<string> =>
  !/^[a-z_][a-z0-9_]{0,62}$/.test(name)
    ? Option.some(`the index's schema "${name}" is not 1 to 63 lower-case letters, digits and underscores, starting with a letter or an underscore`)
    : name.startsWith("pg_")
      ? Option.some(`the index's schema "${name}" starts with pg_, which Postgres keeps for its own schemas`)
      : Option.none()

/** A name as a quoted Postgres identifier: what the extension's schema is written as, whatever it is called. */
export const quotedIdentifier = (name: string): string => `"${name.replaceAll(`"`, `""`)}"`

/**
 * A vector as pgvector reads it from text: its numbers, in brackets, each as JavaScript writes it, which is exact for
 * the single precision pgvector keeps. A vector is passed as text and cast, never through a driver's type.
 */
export const vectorText = (vector: ReadonlyArray<number>): string => `[${vector.map((number) => String(number)).join(",")}]`

/** Whether a failure is the client's `SqlError`: what an index's store turns into its contract's failure of the medium. */
export const isSqlError = (error: unknown): error is SqlError.SqlError => Predicate.isTagged(error, "SqlError")

/** What a database's failure says: the client's words, and the server's when the client wrapped them. */
export const indexSqlMessageOf = (error: SqlError.SqlError): string => {
  const cause = error.reason.cause
  return cause instanceof Error && cause.message.length > 0 && cause.message !== error.message ? `${error.message}: ${cause.message}` : error.message
}
