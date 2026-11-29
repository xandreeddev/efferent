import { Array as Arr, Effect, Layer, Option, Result, Schema } from "effect"
import { SqlClient } from "effect/sql"
import type { SqlError } from "effect/sql"
import { JournalStorageError, StoredEvent } from "@xandreed/core"
import type { JournalStorage } from "@xandreed/core"
import type { SessionId } from "@xandreed/core"
import { draftsByPlace, redactedEvent, refusedChanged, refusedPlaces } from "../../contracts/erasure/erasure.entity.functions.js"
import { ErasureRefused } from "../../contracts/erasure/erasure.entity.js"
import { JournalErasure } from "../../contracts/erasure/erasure.port.js"
import { JournalOpenFailed } from "../writer/writer.entity.js"
import { ownTransaction, postgresJournal } from "./postgres-journal.adapter.js"
import { DEFAULT_POSTGRES_SCHEMA, EventRow, PlaceRow, POSTGRES_LAYOUT, POSTGRES_STORE, PostgresMarker } from "./postgres-journal.entity.js"
import type { PostgresJournalOptions } from "./postgres-journal.entity.js"
import { schemaProblem, sqlMessageOf, storageErrorOf } from "./postgres-journal.entity.functions.js"

const eventJson = Schema.fromJsonString(StoredEvent)
const decodeEvent = Schema.decodeUnknownResult(eventJson)
const encodeEvent = Schema.encodeUnknownEffect(eventJson)
const decodeMarker = Schema.decodeUnknownResult(PostgresMarker)
const decodeEventRow = Schema.decodeUnknownResult(EventRow)
const decodePlace = Schema.decodeUnknownResult(PlaceRow)
const decodeThere = Schema.decodeUnknownResult(Schema.Struct({ there: Schema.Boolean }))
const decodeIsolation = Schema.decodeUnknownResult(Schema.Struct({ isolation: Schema.String }))

/** How many places a redaction reads in one statement: Postgres takes at most 65,535 parameters in one. */
const REDACT_CHUNK = 10_000

const missing = (id: SessionId) => new JournalStorageError({ reason: "SessionMissing", message: `no session ${id}` })
const unreadable = (what: string) => new JournalStorageError({ reason: "Unreadable", message: `${what} is not a journal's` })

/**
 * Erasure of the journals in a Postgres schema (ADR 0046): `JournalErasure` over the tables `postgresJournal` keeps in
 * the same schema (`efferent` unless the host names another), on the host's `SqlClient`. As the layer is built it
 * checks the schema's `store` row: a schema that holds no journal of this layout is refused (`JournalOpenFailed`,
 * `Format`), and nothing is written to it. It makes no table: `erasablePostgresJournal` builds it over the journal,
 * which does.
 *
 * - `erase(id)`: in one transaction, the session's row held (`FOR UPDATE`: an append, whose event's key checks that
 *   row, waits for it, and one under way is waited for and erased too), then its events and its header deleted.
 * - `redact(id, changes)`: in one transaction, the session's row held and its place checked, each event at a change's
 *   place read and held (`FOR UPDATE`), each checked to be the one its change was made from (`refusedChanged`, ADR
 *   0048), then written again as its draft at its place, with its turn and time (`redactedEvent`); a place the
 *   journal does not hold, or an event changed since, refuses the whole (`SeqConflict`) before anything is written.
 *
 * Each runs at READ COMMITTED under the journal's bounds (`timeouts`: `SET LOCAL statement_timeout` and `lock_timeout`
 * as it begins, so a lock held past them fails the call as `Unavailable` with nothing changed), and inside a
 * transaction the host opened on the same client is a savepoint of it under the host's bounds, as the journal's own
 * calls are (ADR 0038); inside a host's transaction above READ COMMITTED each is refused, with
 * nothing changed (`ErasureRefused`, ADR 0048), since its snapshot could not see an event appended since it began. A
 * redaction reads its places 10,000 at a time, under the limit of parameters of one statement, in its one
 * transaction. Every `SqlError` is the journal's `storageErrorOf`. Each call is one span, `journal_postgres.<call>`.
 */
export const postgresJournalErasure = (options: PostgresJournalOptions = {}): Layer.Layer<JournalErasure, JournalOpenFailed, SqlClient.SqlClient> => Layer.effect(JournalErasure, Effect.gen(function* () {
  const schema = options.schema ?? DEFAULT_POSTGRES_SCHEMA
  yield* Option.match(schemaProblem(schema), { onNone: () => Effect.void, onSome: (problem) => Effect.die(new Error(problem)) })
  const sql = (yield* SqlClient.SqlClient).withoutTransforms()
  const table = (name: string) => sql(`${schema}.${name}`)
  const sessions = table("sessions")
  const events = table("events")
  const format = (message: string) => new JournalOpenFailed({ reason: "Format", store: schema, message })
  if (!sql.onDialectOrElse({ pg: () => true, orElse: () => false })) {
    return yield* Effect.fail(format(`the client of the journal's schema ${schema} is not a Postgres client`))
  }
  /** One of the erasure's own transactions, at READ COMMITTED and under the journal's `timeouts`, as the journal's are. */
  const own = yield* ownTransaction(sql, options.timeouts)

  // The schema must hold a journal of this layout: its store row is read, and nothing else is.
  const marked = yield* sql`SELECT to_regclass(${`${schema}.store`}) IS NOT NULL AS there`.pipe(
    Effect.flatMap((rows) => Result.getOrElse(decodeThere(rows[0]), () => ({ there: false })).there
      ? sql`SELECT store, layout FROM ${table("store")}`
      : Effect.succeed([])),
    Effect.catchTag("SqlError", (cause) => Effect.fail(new JournalOpenFailed({ reason: "Unavailable", store: schema, message: `the journal's schema ${schema} could not be read: ${sqlMessageOf(cause)}`, cause }))),
  )
  const marker = marked.length === 1 ? decodeMarker(marked[0]) : Result.fail(undefined)
  if (Result.isFailure(marker) || marker.success.store !== POSTGRES_STORE || marker.success.layout !== POSTGRES_LAYOUT) {
    return yield* Effect.fail(format(`the schema ${schema} holds no journal of layout ${POSTGRES_LAYOUT}: there is nothing of a journal's to erase`))
  }

  /** A call's database failure as the contract says it. */
  const refused = (what: string) => <A, R>(call: Effect.Effect<A, JournalStorageError | ErasureRefused | SqlError.SqlError, R>) =>
    Effect.catchTag(call, "SqlError", (error) => Effect.fail(storageErrorOf(what, error)))

  /**
   * An erasure refused before it changes anything when the open transaction reads from a snapshot (ADR 0048): a host's
   * at REPEATABLE READ or SERIALIZABLE, whose delete could not see an event another connection appended since it began.
   */
  const refuseSnapshot = (what: string) => Effect.flatMap(sql`SELECT current_setting('transaction_isolation') AS isolation`, (rows) => Effect.flatMap(
    Effect.orDie(Effect.fromResult(decodeIsolation(rows[0]))),
    // Postgres runs READ UNCOMMITTED as READ COMMITTED: neither reads a snapshot.
    ({ isolation }) => isolation === "read committed" || isolation === "read uncommitted"
      ? Effect.void
      : Effect.fail(new ErasureRefused({
        reason: "isolation",
        message: `${what} was refused: it was asked inside a transaction at ${isolation.toUpperCase()}, which could not see an event another connection appended since it began. Erase outside the transaction, or in one at READ COMMITTED.`,
      })),
  ))

  return JournalErasure.of({
    erase: Effect.fn("journal_postgres.erase")(function* (id) {
      return yield* refused(`session ${id} could not be erased`)(own(Effect.gen(function* () {
        yield* refuseSnapshot(`The erasure of session ${id}`)
        // The session's row is held first: an append, whose event's key checks that row, waits for the erase, and one
        // under way when the erase began is waited for and erased with the rest.
        yield* sql`SELECT id FROM ${sessions} WHERE id = ${id} FOR UPDATE`
        yield* sql`DELETE FROM ${events} WHERE session = ${id}`
        const deleted = yield* sql`DELETE FROM ${sessions} WHERE id = ${id} RETURNING id`
        return deleted.length > 0
      })))
    }),
    redact: Effect.fn("journal_postgres.redact")(function* (id, changes) {
      return yield* refused(`events of ${id} could not be redacted`)(own(Effect.gen(function* () {
        yield* refuseSnapshot(`The redaction of session ${id}`)
        // The session's row is held for the transaction, so its place does not move under the check.
        const held = yield* sql`SELECT id FROM ${sessions} WHERE id = ${id} FOR UPDATE`
        if (held.length === 0) return yield* Effect.fail(missing(id))
        const place = yield* Effect.fromResult(Result.mapError(decodePlace((yield* sql`SELECT true AS there, (SELECT max(seq) FROM ${events} WHERE session = ${id}) AS last`)[0]), () => unreadable(`the place of ${id}`)))
        yield* Option.match(refusedPlaces(id, place.last ?? 0, changes), { onNone: () => Effect.void, onSome: Effect.fail })
        const drafts = draftsByPlace(changes)
        if (drafts.size === 0) return
        // Read a chunk of places at a time, under the limit of parameters one statement takes, all in this transaction.
        const rows = (yield* Effect.forEach(Arr.chunksOf([...drafts.keys()], REDACT_CHUNK), (chunk) =>
          sql`SELECT seq, event FROM ${events} WHERE session = ${id} AND seq IN ${sql.in(chunk)} FOR UPDATE`, { concurrency: 1 })).flat()
        const current = new Map<number, StoredEvent>()
        for (const row of rows) {
          const read = yield* Effect.fromResult(Result.mapError(decodeEventRow(row), () => unreadable(`an event row of ${id}`)))
          const event = yield* Effect.fromResult(Result.mapError(decodeEvent(read.event), () => unreadable(`the event at place ${read.seq} of ${id}`)))
          current.set(event.seq, event)
        }
        // Every event is checked against the one its change was made from, under the rows' locks, before any is written.
        yield* Option.match(refusedChanged(id, (place) => Option.fromNullishOr(current.get(place)), changes), { onNone: () => Effect.void, onSome: Effect.fail })
        for (const [place, draft] of drafts) {
          const event = current.get(place)
          if (event === undefined) continue
          const text = yield* Effect.orDie(encodeEvent(redactedEvent(event, draft)))
          yield* sql`UPDATE ${events} SET event = ${text} WHERE session = ${id} AND seq = ${place}`
        }
      })))
    }),
  })
}))

/**
 * Journals in a schema of a Postgres database that can also be erased (ADR 0046): `postgresJournal`, which makes or
 * checks the schema as it is built, then its `JournalErasure` over the same tables (`postgresJournalErasure`), on the
 * host's `SqlClient`. The options and the refusals are the journal's.
 *
 * @public
 */
export const erasablePostgresJournal = (options: PostgresJournalOptions = {}): Layer.Layer<JournalStorage | JournalErasure, JournalOpenFailed, SqlClient.SqlClient> =>
  postgresJournalErasure(options).pipe(Layer.provideMerge(postgresJournal(options)))
