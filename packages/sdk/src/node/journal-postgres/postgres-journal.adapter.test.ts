import { describe, expect, test } from "bun:test"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Redacted, Ref, Schedule, Schema } from "effect"
import { Reactivity } from "effect/reactivity"
import { SqlClient, SqlError, Statement } from "effect/sql"
import { PgClient } from "@effect/sql-pg"
import {
  Core,
  JOURNAL_FORMAT,
  JournalStorage,
  journalStorageConformance,
  kernel,
  Owner,
  Seq,
  SessionId,
  Sessions,
  sessionsConformance,
  stored,
  storedEvent,
  StoredEvent,
  TurnNumber,
  turnEndedEvent,
  turnStartedEvent,
} from "@xandreed/core"
import type { JournalStorageSubject, SessionsSubject } from "@xandreed/core"
import type { Scope } from "effect"
import { sessions } from "../../plugins/session/sessions.adapter.js"
import { failedChecks } from "../testing.js"
import { postgresJournal } from "./postgres-journal.adapter.js"
import { PLACE_KEY, POSTGRES_LAYOUT, POSTGRES_STORE, SESSION_KEY } from "./postgres-journal.entity.js"
import { schemaProblem, storageErrorOf } from "./postgres-journal.entity.functions.js"

/*
 * The Postgres journal over `@effect/sql-pg`, against the database
 * `EFFERENT_TEST_POSTGRES_URL` names (CI sets it, and fails without it; a
 * workstation without one skips what needs it): the kernel's kits, a fresh
 * schema per check; the
 * primary key refusing an append another writer won the place of; two writers
 * racing to open a turn of one session; layers built at once over one schema;
 * the schemas and rows it refuses. The error mapping and the schema names run
 * without a database.
 */

const url = process.env["EFFERENT_TEST_POSTGRES_URL"] ?? ""
/** Skipped on a workstation with no database; never in CI, where a missing one fails the tests that need it. */
const off = url.length === 0 && process.env["CI"] === undefined

type StorageShape = Context.Service.Shape<typeof JournalStorage>
type SessionsShape = Context.Service.Shape<typeof Sessions>

/** A client of its own, a pool as another process would have. */
const client = () => PgClient.layer({ url: Redacted.make(url), maxConnections: 4 })

/** Run statements on a client of their own. */
const onDatabase = <A, E>(work: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  Effect.scoped(Effect.flatMap(Effect.orDie(Layer.build(client())), (built) => work(Context.get(built, SqlClient.SqlClient))))

/** A fresh schema's name for the scope, dropped with everything in it when the scope closes. */
const freshSchema = Effect.acquireRelease(
  Effect.sync(() => `efferent_test_${crypto.randomUUID().replaceAll("-", "")}`),
  (schema) => Effect.orDie(onDatabase((sql) => sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`)),
)

/** The journal's layer over a schema, on a client of its own. */
const journalIn = (schema: string) => postgresJournal({ schema }).pipe(Layer.provide(client()))

/** Build the journal over a schema in the scope and take its `JournalStorage`; one that does not open is the test's defect. */
const storageIn = (schema: string): Effect.Effect<StorageShape, never, Scope.Scope> =>
  Effect.map(Effect.orDie(Layer.build(journalIn(schema))), (built) => Context.get(built, JournalStorage))

const storageSubject: JournalStorageSubject = {
  open: Effect.flatMap(freshSchema, storageIn),
  pair: Effect.flatMap(freshSchema, (schema) => Effect.all([storageIn(schema), storageIn(schema)], { concurrency: 1 })),
}

const sessionsSubject: SessionsSubject = {
  open: (core) => Effect.gen(function* () {
    const storage = yield* storageIn(yield* freshSchema)
    const built = yield* Layer.build(sessions().pipe(Layer.provide(Layer.merge(Layer.succeed(Core, core), Layer.succeed(JournalStorage, storage)))))
    return { sessions: Context.get(built, Sessions), storage }
  }),
}

const header = { id: SessionId.make("s-1"), owner: Owner.make("learner"), createdAt: 1, format: JOURNAL_FORMAT }
const noted = storedEvent("kit", "noted", { data: Schema.Json, skippable: true, tags: ["kit.noted"] })
const turn = TurnNumber.make(1)
const encodeEvent = Schema.encodeUnknownEffect(Schema.fromJsonString(StoredEvent))

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect))

describe("the Postgres journal", () => {
  test("a database's failure is the contract's: the place's key a conflict, the session's an existing session, anything else unavailable", () => {
    const violation = (constraint: string) => new SqlError.SqlError({ reason: new SqlError.UniqueViolation({ cause: "duplicate key", constraint }) })
    const cases = [
      violation(PLACE_KEY),
      violation(SESSION_KEY),
      violation("another_key"),
      new SqlError.SqlError({ reason: new SqlError.ConnectionError({ cause: "refused", message: "the connection was refused" }) }),
      new SqlError.SqlError({ reason: new SqlError.SerializationError({ cause: "conflict" }) }),
      new SqlError.SqlError({ reason: new SqlError.UnknownError({ cause: new Error("relation does not exist"), message: "Query failed" }) }),
    ]
    expect(cases.map((error) => {
      const refused = storageErrorOf("an append", error)
      return [refused.reason, refused.message]
    })).toEqual([
      ["SeqConflict", "an append: an event is stored at that place"],
      ["SessionExists", "an append: a session is stored under that id"],
      ["Unavailable", "an append: UniqueViolation"],
      ["Unavailable", "an append: the connection was refused"],
      ["Unavailable", "an append: SerializationError"],
      ["Unavailable", "an append: Query failed: relation does not exist"],
    ])
  })

  test("a schema's name is 1 to 63 lower-case letters, digits and underscores, not starting with a digit", () => {
    expect(["efferent", "_journal_2", "a".repeat(63)].map(schemaProblem).every(Option.isNone)).toBe(true)
    expect(["", "Efferent", "2journals", "my-journal", "a.b", "a".repeat(64)].map(schemaProblem).every(Option.isSome)).toBe(true)
  })

  test("a schema's name it does not take dies where the layer is built", async () => {
    const exit = await Effect.runPromiseExit(Effect.scoped(Layer.build(postgresJournal({ schema: "My-Journal" }).pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, {} as SqlClient.SqlClient))))))
    expect(Exit.isFailure(exit) && Exit.hasDies(exit)).toBe(true)
  })

  test("a client that is no Postgres client is refused, and nothing is sent to it", async () => {
    const sent = { statements: 0 }
    const sqlite = Layer.effect(SqlClient.SqlClient, SqlClient.make({
      acquirer: Effect.suspend(() => { sent.statements += 1; return Effect.die(new Error("no connection")) }),
      compiler: Statement.makeCompilerSqlite(),
      driver: "sqlite-stand-in",
      spanAttributes: [],
    })).pipe(Layer.provide(Reactivity.layer))
    const refusal = await Effect.runPromise(Effect.scoped(Effect.flip(Layer.build(postgresJournal().pipe(Layer.provide(sqlite))))))
    expect([refusal.reason, refusal.store, refusal.message, sent.statements]).toEqual(["Format", "efferent", "the client of the journal's schema efferent is not a Postgres client", 0])
  })

  test.skipIf(off)("passes the storage kit, a second handle on another pool over the same schema included", async () => {
    const checks = journalStorageConformance(storageSubject)
    expect(checks.map((check) => check.id)).toContain("reopens")
    expect(await failedChecks(checks)).toEqual([])
  }, 60_000)

  test.skipIf(off)("passes the sessions kit under the stock session plugin", async () => {
    expect(await failedChecks(sessionsConformance(sessionsSubject))).toEqual([])
  }, 60_000)

  test.skipIf(off)("an append whose place another writer took while it was being checked is a conflict, and writes nothing", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const storage = yield* storageIn(schema)
      yield* storage.create(header)
      yield* storage.append(header.id, Seq.make(0), turn, stored(noted, { n: 1 }))
      const theirs = yield* encodeEvent({ seq: Seq.make(2), at: 1, turn, ...stored(noted, { n: "theirs" }) })
      const inserted = yield* Deferred.make<void>()
      const commit = yield* Deferred.make<void>()
      // Another writer's transaction holds an insert at place 2, not yet committed: the append sees the journal at 1.
      const other = yield* Effect.forkScoped(onDatabase((sql) => sql.withTransaction(Effect.gen(function* () {
        yield* sql`INSERT INTO ${sql(`${schema}.events`)} (session, seq, event) VALUES (${header.id}, 2, ${theirs})`
        yield* Deferred.succeed(inserted, undefined)
        yield* Deferred.await(commit)
      }))))
      yield* Deferred.await(inserted)
      const append = yield* Effect.forkScoped(Effect.flip(storage.append(header.id, Seq.make(1), turn, stored(noted, { n: "mine" }))))
      // The append has checked the place and waits on the other insert's key.
      yield* onDatabase((sql) => sql<{ readonly waiting: number }>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND position(${schema} in query) > 0 AND query LIKE 'INSERT%'`.pipe(
        Effect.repeat({ until: (rows) => (rows[0]?.waiting ?? 0) > 0, schedule: Schedule.spaced("20 millis") }),
        Effect.timeout("10 seconds"),
      ))
      yield* Deferred.succeed(commit, undefined)
      yield* Fiber.join(other)
      const refused = yield* Fiber.join(append)
      const after = yield* storage.read(header.id)
      return { reason: refused.reason, message: refused.message, data: after.events.map((event) => event.data) }
    }))
    expect(result).toEqual({ reason: "SeqConflict", message: "an event could not be appended to s-1: an event is stored at that place", data: [{ n: 1 }, { n: "theirs" }] })
  }, 30_000)

  test.skipIf(off)("of two processes that race to open a turn of one session, one opens it and the other is refused as busy", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const go = yield* Deferred.make<void>()
      /** A process's stack, its own pool and `Core`, whose next read of a journal waits, once armed, until both have read. */
      const processOf = Effect.gen(function* () {
        const storage = yield* storageIn(schema)
        const armed = yield* Ref.make(false)
        const arrived = yield* Deferred.make<void>()
        const latched: StorageShape = {
          ...storage,
          read: (id, from) => Effect.andThen(
            Effect.flatMap(Ref.getAndSet(armed, false), (first) => first ? Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(go)) : Effect.void),
            storage.read(id, from),
          ),
        }
        const built = yield* Layer.build(sessions().pipe(Layer.provide(Layer.merge(Layer.succeed(JournalStorage, latched), kernel()))))
        return { sessions: Context.get(built, Sessions) satisfies SessionsShape, armed, arrived }
      })
      const first = yield* processOf
      const second = yield* processOf
      const id = yield* first.sessions.create({ owner: "racer" })
      yield* Ref.set(first.armed, true)
      yield* Ref.set(second.armed, true)
      const release = yield* Deferred.make<void>()
      const lost = yield* Deferred.make<Exit.Exit<string, unknown>>()
      const racing = (one: typeof first) => Effect.forkScoped(one.sessions.turn(id, () => Effect.as(Deferred.await(release), "opened")).pipe(
        Effect.exit,
        Effect.tap((exit) => Exit.isFailure(exit) ? Deferred.succeed(lost, exit) : Effect.void),
      ))
      const fibers = [yield* racing(first), yield* racing(second)]
      // Both have read the journal free before either stores its claim.
      yield* Deferred.await(first.arrived)
      yield* Deferred.await(second.arrived)
      yield* Deferred.succeed(go, undefined)
      const refusal = yield* Effect.timeout(Deferred.await(lost), "10 seconds")
      yield* Deferred.succeed(release, undefined)
      const exits = yield* Effect.forEach(fibers, Fiber.join, { concurrency: 1 })
      const journal = yield* first.sessions.read(id)
      return {
        refusal: Exit.match(refusal, { onSuccess: () => "none", onFailure: (cause) => JSON.stringify(cause.reasons.map((reason) => reason._tag === "Fail" ? reason.error : reason._tag)) }),
        opened: exits.filter(Exit.isSuccess).length,
        names: journal.events.map((event) => event.name),
      }
    }))
    expect(JSON.parse(result.refusal)[0]).toMatchObject({ _tag: "SessionRefused", reason: "SessionBusy" })
    expect(result.opened).toBe(1)
    expect(result.names).toEqual([turnStartedEvent.name, turnEndedEvent.name])
  }, 30_000)

  test.skipIf(off)("layers built at once over a new schema make it once, and all open", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const storages = yield* Effect.forEach([1, 2, 3, 4], () => storageIn(schema), { concurrency: 4 })
      yield* storages[0]!.create(header)
      const listed = yield* Effect.forEach(storages, (storage) => storage.list, { concurrency: 4 })
      const markers = yield* onDatabase((sql) => sql`SELECT store, layout FROM ${sql(`${schema}.store`)}`)
      return { listed: listed.map((headers) => headers.map((one) => String(one.id))), markers }
    }))
    expect(result).toEqual({ listed: [["s-1"], ["s-1"], ["s-1"], ["s-1"]], markers: [{ store: POSTGRES_STORE, layout: POSTGRES_LAYOUT }] })
  }, 30_000)

  test.skipIf(off)("a schema at another layout, another store's and one holding other tables are refused, and left as they were", async () => {
    const result = await run(Effect.gen(function* () {
      const later = yield* freshSchema
      const theirs = yield* freshSchema
      const notes = yield* freshSchema
      yield* Effect.scoped(storageIn(later))
      yield* onDatabase((sql) => Effect.all([
        sql`UPDATE ${sql(`${later}.store`)} SET layout = ${POSTGRES_LAYOUT + 1}`,
        sql`CREATE SCHEMA ${sql(theirs)}`,
        sql`CREATE TABLE ${sql(`${theirs}.store`)} (store text, layout integer)`,
        sql`INSERT INTO ${sql(`${theirs}.store`)} VALUES ('another.store', 1)`,
        sql`CREATE SCHEMA ${sql(notes)}`,
        sql`CREATE TABLE ${sql(`${notes}.notes`)} (text text)`,
        sql`INSERT INTO ${sql(`${notes}.notes`)} VALUES ('mine')`,
      ], { concurrency: 1 }))
      const refusals = yield* Effect.forEach([later, theirs, notes], (schema) => Effect.flip(Layer.build(journalIn(schema))), { concurrency: 1 })
      const kept = yield* onDatabase((sql) => sql`SELECT text FROM ${sql(`${notes}.notes`)}`)
      const tables = yield* onDatabase((sql) => sql`SELECT count(*)::int AS tables FROM pg_catalog.pg_tables WHERE schemaname = ${notes}`)
      return {
        refusals: refusals.map((refusal) => refusal._tag === "JournalOpenFailed" ? [refusal.reason, refusal.store, refusal.message] : [refusal._tag]),
        kept,
        tables,
      }
    }))
    expect(result.refusals).toEqual([
      ["Format", expect.any(String), expect.stringMatching(new RegExp(`is at layout ${POSTGRES_LAYOUT + 1}; this release reads layout ${POSTGRES_LAYOUT} only, and does not migrate$`))],
      ["Format", expect.any(String), expect.stringMatching(/is another store's \(another\.store\), not a journal's$/)],
      ["Format", expect.any(String), expect.stringMatching(/holds other tables and no journal's store row: it is not a journal's schema$/)],
    ])
    expect(result.kept).toEqual([{ text: "mine" }])
    expect(result.tables).toEqual([{ tables: 1 }])
  }, 30_000)

  test.skipIf(off)("a row that is not a journal's is unreadable, never passed over", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const storage = yield* storageIn(schema)
      yield* storage.create(header)
      yield* storage.append(header.id, Seq.make(0), turn, stored(noted, { n: 1 }))
      // An event whose JSON names another place than its row's, and a session whose header is no JSON.
      const moved = yield* encodeEvent({ seq: Seq.make(5), at: 1, turn, ...stored(noted, { n: 2 }) })
      yield* onDatabase((sql) => Effect.all([
        sql`INSERT INTO ${sql(`${schema}.events`)} (session, seq, event) VALUES (${header.id}, 2, ${moved})`,
        sql`INSERT INTO ${sql(`${schema}.sessions`)} (id, header) VALUES ('s-2', 'not a header')`,
      ], { concurrency: 1 }))
      const read = yield* Effect.flip(storage.read(header.id))
      const other = yield* Effect.flip(storage.read(SessionId.make("s-2")))
      const listed = yield* Effect.flip(storage.list)
      return [read, other, listed].map((error) => [error.reason, error.message])
    }))
    expect(result).toEqual([
      ["Unreadable", "the event at place 2 of s-1 is not a journal's"],
      ["Unreadable", "the header of s-2 is not a journal's"],
      ["Unreadable", "a session header is not a journal's"],
    ])
  }, 30_000)

  test.skipIf(off)("a host's stack over a schema: one process's turn, and another's after it", async () => {
    // #region postgres
    /**
     * A host's stack over a Postgres schema, on a pool of its own. Several
     * processes may build it over one database at once: the schema is made
     * once, and of two that race to open a turn of one session, the second is
     * refused (`SessionBusy`). No process holds the store, so a turn a writer
     * that died left open is closed by the host (`Sessions.recover`) once it
     * knows that writer is gone.
     */
    const over = (url: Redacted.Redacted, schema: string) => sessions().pipe(
      Layer.provideMerge(postgresJournal({ schema })),
      Layer.provide(PgClient.layer({ url })),
      Layer.provideMerge(kernel()),
    )
    // #endregion postgres
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const process = (work: Effect.Effect<number, unknown, Sessions>) => Effect.provide(work, over(Redacted.make(url), schema))
      const id = yield* Ref.make(SessionId.make("none"))
      const first = yield* process(Effect.gen(function* () {
        const turns = yield* Sessions
        const created = yield* turns.create({ owner: "host" })
        yield* Ref.set(id, created)
        return yield* turns.turn(created, (session) => Effect.succeed(Number(session.turn)))
      }))
      const second = yield* process(Effect.gen(function* () {
        const turns = yield* Sessions
        return yield* turns.turn(yield* Ref.get(id), (session) => Effect.succeed(Number(session.turn)))
      }))
      return [first, second]
    }))
    expect(result).toEqual([1, 2])
  }, 30_000)
})
