import { Effect, Layer, Option, Result, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { JournalStorageError, SessionHeader } from "@xandreed/core"
import { SESSION_PAGE_LIMIT } from "../../contracts/session-index/session-index.entity.js"
import { cursorOf, pageLimitOf } from "../../contracts/session-index/session-index.entity.functions.js"
import { SessionIndex } from "../../contracts/session-index/session-index.port.js"
import { JournalOpenFailed } from "../writer/writer.entity.js"
import { journalMarked, ownTransaction } from "./postgres-journal.adapter.js"
import { DEFAULT_POSTGRES_SCHEMA, POSTGRES_STORE, SessionRow } from "./postgres-journal.entity.js"
import type { PostgresJournalOptions } from "./postgres-journal.entity.js"
import { schemaProblem, sqlMessageOf, storageErrorOf } from "./postgres-journal.entity.functions.js"

const decodeHeader = Schema.decodeUnknownResult(Schema.fromJsonString(SessionHeader))
const decodeSessionRow = Schema.decodeUnknownResult(SessionRow)

/** The name of the index an owner's sessions are found by: their owner and when each was created, read from the header. */
const OWNER_INDEX = "sessions_by_owner_text"
/** The name of the partial index a parent's child sessions are found by: their parent and when each was created. */
const PARENT_INDEX = "sessions_by_parent_text"
/** The index an earlier build of this release made over `jsonb`, which a header holding an escaped NUL fails: dropped. */
const JSONB_INDEX = "sessions_by_owner"

/**
 * The owner and optional parent as the header's text holds them, JSON-escaped and never decoded, and when the session
 * was created, read with regular expressions and never as JSON (ADRs 0049 and 0051): Postgres's `json` and `jsonb` both
 * refuse a string holding an escaped NUL (`\u0000`), which a header may, and one such row would fail the index and every
 * page. A header is what the journal's encoder wrote, so `,"owner":"`, `,"parent":"` and `,"createdAt":` are top-level
 * keys wherever they are found: a quote inside any string value is escaped as `\"`. All three are immutable, so they
 * can be indexed.
 */
const OWNER_OF = `substring(header FROM ',"owner":"((?:[^"\\\\]|\\\\.)*)"')`
const PARENT_OF = `substring(header FROM ',"parent":"((?:[^"\\\\]|\\\\.)*)"')`
const CREATED_OF = `(substring(header FROM ',"createdAt":(-?[0-9][0-9.eE+-]*)')::float8)`

/** A JSON string field as `OWNER_OF` or `PARENT_OF` reads it from a header: the encoder's JSON string, without its quotes. */
const escapedText = (value: string): string => JSON.stringify(value).slice(1, -1)

/**
 * An owner's sessions and a parent's direct child sessions in a Postgres journal's schema (ADRs 0049 and 0051):
 * `SessionIndex` over the `sessions` table `postgresJournal` keeps, on the host's `SqlClient`. As the layer is built it
 * checks the schema's `store` row (a schema with no journal of this layout is refused, `JournalOpenFailed`, `Format`)
 * and makes, when the schema has none, expression indexes of the sessions by the owner and by the parent their header
 * holds, under the journal's advisory lock: an index changes no row and no answer, so the journal's layout is the same.
 * A page is one statement at READ COMMITTED under the journal's `timeouts`: the matching rows after the cursor, by when
 * each was created, then by id as UTF-8 bytes (`convert_to`, never a collation), at most one more than the limit, so it
 * knows whether more follow. Every `SqlError` is the journal's `storageErrorOf`. Each call is one span,
 * `journal_postgres.owned` or `journal_postgres.children`.
 *
 * @public
 */
export const postgresSessionIndex = (options: PostgresJournalOptions = {}): Layer.Layer<SessionIndex, JournalOpenFailed, SqlClient.SqlClient> => Layer.effect(SessionIndex, Effect.gen(function* () {
  const schema = options.schema ?? DEFAULT_POSTGRES_SCHEMA
  yield* Option.match(schemaProblem(schema), { onNone: () => Effect.void, onSome: (problem) => Effect.die(new Error(problem)) })
  const sql = (yield* SqlClient.SqlClient).withoutTransforms()
  if (!sql.onDialectOrElse({ pg: () => true, orElse: () => false })) {
    return yield* Effect.fail(new JournalOpenFailed({ reason: "Format", store: schema, message: `the client of the journal's schema ${schema} is not a Postgres client` }))
  }
  const own = yield* ownTransaction(sql, options.timeouts)
  const sessions = sql(`${schema}.sessions`)
  yield* journalMarked(sql, schema, "there are no sessions of a journal's to list")
  // The indexes, made once under the lock the journal is made under, so layers built at once make them once.
  const ownerOf = sql.literal(OWNER_OF)
  const parentOf = sql.literal(PARENT_OF)
  const createdOf = sql.literal(CREATED_OF)
  yield* own(Effect.gen(function* () {
    yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`${POSTGRES_STORE}:${schema}`}))`
    yield* sql`DROP INDEX IF EXISTS ${sql(`${schema}.${JSONB_INDEX}`)}`
    yield* sql`CREATE INDEX IF NOT EXISTS ${sql(OWNER_INDEX)} ON ${sessions} (${ownerOf}, ${createdOf})`
    yield* sql`CREATE INDEX IF NOT EXISTS ${sql(PARENT_INDEX)} ON ${sessions} (${parentOf}, ${createdOf}) WHERE ${parentOf} IS NOT NULL`
  })).pipe(Effect.catchTag("SqlError", (cause) => Effect.fail(new JournalOpenFailed({ reason: "Unavailable", store: schema, message: `the index of the sessions of the schema ${schema} could not be made: ${sqlMessageOf(cause)}`, cause }))))

  const unreadable = new JournalStorageError({ reason: "Unreadable", message: "a session row is not a journal's" })
  const pageFrom = (rows: ReadonlyArray<unknown>, limit: number) => Effect.map(
    Effect.fromResult(Result.mapError(
      Result.all(rows.map((row) => Result.flatMap(decodeSessionRow(row), (read) => decodeHeader(read.header)))),
      () => unreadable,
    )),
    (headers) => {
      const page = headers.slice(0, limit)
      const last = page.at(-1)
      return { sessions: page, next: headers.length > limit && last !== undefined ? Option.some(cursorOf(last)) : Option.none() }
    },
  )
  return SessionIndex.of({
    owned: Effect.fn("journal_postgres.owned")(function* (owner, request = {}) {
      const limit = yield* Option.match(pageLimitOf(request), {
        onNone: () => Effect.die(new Error(`a page of sessions holds a whole number of 1 to ${SESSION_PAGE_LIMIT} sessions, not ${String(request.limit)}`)),
        onSome: Effect.succeed,
      })
      const after = request.after
      const named = escapedText(owner)
      const rows = yield* own(after === undefined
        ? sql`SELECT header FROM ${sessions} WHERE ${ownerOf} = ${named}
            ORDER BY ${createdOf}, convert_to(id, 'UTF8') LIMIT ${limit + 1}`
        : sql`SELECT header FROM ${sessions} WHERE ${ownerOf} = ${named}
            AND (${createdOf}, convert_to(id, 'UTF8')) > (${after.createdAt}::float8, convert_to(${after.id}::text, 'UTF8'))
            ORDER BY ${createdOf}, convert_to(id, 'UTF8') LIMIT ${limit + 1}`,
      ).pipe(Effect.catchTag("SqlError", (error) => Effect.fail(storageErrorOf(`the sessions of ${owner} could not be listed`, error))))
      return yield* pageFrom(rows, limit)
    }),
    children: Effect.fn("journal_postgres.children")(function* (parent, request = {}) {
      const limit = yield* Option.match(pageLimitOf(request), {
        onNone: () => Effect.die(new Error(`a page of sessions holds a whole number of 1 to ${SESSION_PAGE_LIMIT} sessions, not ${String(request.limit)}`)),
        onSome: Effect.succeed,
      })
      const after = request.after
      const named = escapedText(parent)
      const rows = yield* own(after === undefined
        ? sql`SELECT header FROM ${sessions} WHERE ${parentOf} = ${named}
            ORDER BY ${createdOf}, convert_to(id, 'UTF8') LIMIT ${limit + 1}`
        : sql`SELECT header FROM ${sessions} WHERE ${parentOf} = ${named}
            AND (${createdOf}, convert_to(id, 'UTF8')) > (${after.createdAt}::float8, convert_to(${after.id}::text, 'UTF8'))
            ORDER BY ${createdOf}, convert_to(id, 'UTF8') LIMIT ${limit + 1}`,
      ).pipe(Effect.catchTag("SqlError", (error) => Effect.fail(storageErrorOf(`the child sessions of ${parent} could not be listed`, error))))
      return yield* pageFrom(rows, limit)
    }),
  })
}))
