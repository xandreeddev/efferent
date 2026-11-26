import { Match, Option } from "effect"
import type { SqlError } from "effect/sql"
import { JournalStorageError } from "@xandreed/core"
import { PLACE_KEY, SESSION_KEY } from "./postgres-journal.entity.js"

/**
 * Why a schema name is not one the journal takes, or none: 1 to 63 lower-case letters, digits and underscores, not
 * starting with a digit. Postgres cuts a longer name to 63 bytes without a word, so two names a host told apart
 * would be one schema; a name of these characters means the same quoted or not. A name that starts with `pg_` is
 * Postgres's own, which it refuses to make.
 */
export const schemaProblem = (name: string): Option.Option<string> =>
  !/^[a-z_][a-z0-9_]{0,62}$/.test(name)
    ? Option.some(`the journal's schema "${name}" is not 1 to 63 lower-case letters, digits and underscores, starting with a letter or an underscore`)
    : name.startsWith("pg_")
      ? Option.some(`the journal's schema "${name}" starts with pg_, which Postgres keeps for its own schemas`)
      : Option.none()

/** What a database's failure says: the client's words, and the server's when the client wrapped them. */
export const sqlMessageOf = (error: SqlError.SqlError): string => {
  const cause = error.reason.cause
  return cause instanceof Error && cause.message.length > 0 && cause.message !== error.message ? `${error.message}: ${cause.message}` : error.message
}

/**
 * A database's failure as the storage contract says it, for the call `what`: the journal's two keys refuse the call
 * (another writer stored a session under the id first, `SessionExists`, or an event at the place first,
 * `SeqConflict`), and anything else is `Unavailable`. The one place a `SqlError` becomes a `JournalStorageError`.
 */
export const storageErrorOf = (what: string, error: SqlError.SqlError): JournalStorageError =>
  Match.value(error.reason).pipe(
    Match.tag("UniqueViolation", (violation) =>
      violation.constraint === PLACE_KEY
        ? new JournalStorageError({ reason: "SeqConflict", message: `${what}: an event is stored at that place` })
        : violation.constraint === SESSION_KEY
          ? new JournalStorageError({ reason: "SessionExists", message: `${what}: a session is stored under that id` })
          : new JournalStorageError({ reason: "Unavailable", message: `${what}: ${sqlMessageOf(error)}` })),
    Match.orElse(() => new JournalStorageError({ reason: "Unavailable", message: `${what}: ${sqlMessageOf(error)}` })),
  )
