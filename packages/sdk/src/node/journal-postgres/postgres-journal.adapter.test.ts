import { describe, expect, test } from "bun:test"
import { Clock, Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Redacted, Ref, Schedule, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { Reactivity } from "effect/reactivity"
import { SqlClient, SqlError, Statement } from "effect/sql"
import { PgClient } from "@effect/sql-pg"
import {
  Core,
  JOURNAL_FORMAT,
  JournalStorage,
  JournalStorageError,
  journalStorageConformance,
  kernel,
  Owner,
  Seq,
  SessionId,
  NotAdmitted,
  Sessions,
  sessionsConformance,
  stored,
  storedEvent,
  StoredEvent,
  TurnNumber,
  turnEndedEvent,
  turnStartedEvent,
  userMessageEvent,
} from "@xandreed/core"
import { enqueue, takeNext } from "../../contracts/queue/queue.usecase.js"
import { QueueId, queuedEvent } from "../../contracts/queue/queue.entity.js"
import type { JournalStorageSubject, OpenSession, SessionsSubject } from "@xandreed/core"
import type { Scope } from "effect"
import { sessions } from "../../plugins/session/sessions.adapter.js"
import type { SessionsOptions } from "../../plugins/session/sessions.adapter.js"
import { feed } from "../../plugins/feed/feed.adapter.js"
import { Feed } from "../../contracts/feed/feed.port.js"
import type { FeedProjection } from "../../contracts/feed/feed.port.js"
import { FeedEvent } from "../../contracts/feed/feed.entity.js"
import type { FeedPayload } from "../../contracts/feed/feed.entity.js"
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

/** An isolation level a database may set as its default for every transaction (`default_transaction_isolation`). */
type Isolation = "read committed" | "repeatable read" | "serializable"

/**
 * A client of its own, a pool as another process would have; with `isolation`, every connection's sessions start
 * with it as their default, as a database or a role set to it would.
 */
const client = (isolation?: Isolation) => PgClient.layer({
  url: Redacted.make(url),
  maxConnections: 4,
  ...(isolation === undefined ? {} : { startupParameters: { default_transaction_isolation: isolation } }),
})

/** Run statements on a client of their own. */
const onDatabase = <A, E>(work: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  Effect.scoped(Effect.flatMap(Effect.orDie(Layer.build(client())), (built) => work(Context.get(built, SqlClient.SqlClient))))

/** A fresh schema's name for the scope, dropped with everything in it when the scope closes. */
const freshSchema = Effect.acquireRelease(
  Effect.sync(() => `efferent_test_${crypto.randomUUID().replaceAll("-", "")}`),
  (schema) => Effect.orDie(onDatabase((sql) => sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`)),
)

/** The journal's layer over a schema, on a client of its own. */
const journalIn = (schema: string, isolation?: Isolation) => postgresJournal({ schema }).pipe(Layer.provide(client(isolation)))

/** The defaults the races and the build run under: the database's own (read committed), and the two stricter ones. */
const DEFAULTS: ReadonlyArray<Isolation | undefined> = [undefined, "repeatable read", "serializable"]
const named = (isolation?: Isolation) => isolation === undefined ? "the database's own default" : `a default of ${isolation}`

/** Build the journal over a schema in the scope and take its `JournalStorage`; one that does not open is the test's defect. */
const storageIn = (schema: string, isolation?: Isolation): Effect.Effect<StorageShape, never, Scope.Scope> =>
  Effect.map(Effect.orDie(Layer.build(journalIn(schema, isolation))), (built) => Context.get(built, JournalStorage))

/** The isolation a client's transactions start with, as the database says it: what a test under a default checks first. */
const defaultOf = (isolation?: Isolation) => Effect.scoped(Effect.flatMap(Effect.orDie(Layer.build(client(isolation))), (built) => {
  const sql = Context.get(built, SqlClient.SqlClient)
  return Effect.map(Effect.orDie(sql<{ readonly level: string }>`SELECT current_setting('default_transaction_isolation') AS level`), (rows) => rows[0]?.level)
}))

const storageSubject: JournalStorageSubject = {
  open: Effect.flatMap(freshSchema, storageIn),
  pair: Effect.flatMap(freshSchema, (schema) => Effect.all([storageIn(schema), storageIn(schema)], { concurrency: 1 })),
}

const sessionsSubject: SessionsSubject = {
  admits: true,
  claims: true,
  open: (core, around, options) => Effect.gen(function* () {
    const storage = yield* storageIn(yield* freshSchema)
    const built = yield* Layer.build(sessions(options).pipe(Layer.provide(Layer.merge(Layer.succeed(Core, core), Layer.succeed(JournalStorage, around(storage))))))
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
    expect(["", "Efferent", "2journals", "my-journal", "a.b", "a".repeat(64), "pg_journal"].map(schemaProblem).every(Option.isSome)).toBe(true)
    expect(schemaProblem("pg_journal")).toEqual(Option.some(`the journal's schema "pg_journal" starts with pg_, which Postgres keeps for its own schemas`))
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

  test.skipIf(off)("a page keeps the owner, last place and records of one snapshot across reuse of the session id", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const storage = yield* storageIn(schema)
      const sql = Context.get(yield* Layer.build(client()), SqlClient.SqlClient)
      yield* storage.create(header)
      yield* storage.append(header.id, Seq.make(0), turn, stored(noted, "first"))
      yield* storage.append(header.id, Seq.make(1), turn, stored(noted, "second"))
      // Pause the reader inside the statement that sees the original header. The writer can
      // replace the session in the meantime, before any subsequent statement gets its snapshot.
      const sessions = sql(`${schema}.sessions`)
      const headers = sql(`${schema}.headers`)
      const events = sql(`${schema}.events`)
      yield* sql`ALTER TABLE ${sessions} RENAME TO headers`
      yield* sql`CREATE VIEW ${sessions} AS SELECT s.id, s.header FROM ${headers} s
        CROSS JOIN LATERAL pg_advisory_xact_lock(s.tableoid::int, hashtext(s.id))`
      const page = storage.read(header.id, Seq.make(1), { limit: 1 }).pipe(
        Effect.map(({ header, last, events }) => [header.owner, last, events[0]?.data]),
      )
      const go = yield* Deferred.make<void>()
      const reading = yield* Effect.forkScoped(Effect.andThen(Deferred.await(go), page))
      yield* sql.withTransaction(Effect.gen(function* () {
        yield* sql`SELECT pg_advisory_xact_lock(tableoid::int, hashtext(id)) FROM ${headers}`
        yield* Deferred.succeed(go, undefined)
        yield* onDatabase((other) => other`SELECT 1 FROM pg_stat_activity
          WHERE wait_event = 'advisory' AND position(${schema} in query) > 0`.pipe(
          Effect.repeat({ until: (rows) => rows.length > 0, schedule: Schedule.spaced("20 millis") }),
          Effect.timeout("5 seconds"),
        ))
        const next = JSON.stringify({ ...header, owner: "another" })
        const event = yield* encodeEvent({ seq: Seq.make(1), at: 1, turn, ...stored(noted, "replacement") })
        yield* sql`DELETE FROM ${events} WHERE session = ${header.id}`
        yield* sql`DELETE FROM ${headers} WHERE id = ${header.id}`
        yield* sql`INSERT INTO ${headers} (id, header) VALUES (${header.id}, ${next})`
        yield* sql`INSERT INTO ${events} (session, seq, event) VALUES (${header.id}, 1, ${event})`
      }))
      return [yield* Fiber.join(reading), yield* page]
    }))
    expect<unknown>(result).toEqual([["learner", 2, "first"], ["another", 1, "replacement"]])
  }, 30_000)

  test.skipIf(off)("stamps an append with the database's clock, which its now reads, whatever the writer's clock says (ADR 0043)", async () => {
    // The writer's Effect clock is a test clock, pinned at 0: an append stamped by it would say 1970.
    const result = await run(Effect.gen(function* () {
      const storage = yield* storageIn(yield* freshSchema)
      yield* storage.create(header)
      const database = yield* onDatabase((sql) => sql<{ readonly now: number }>`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now`)
      const before = yield* storage.now
      const appended = yield* storage.append(header.id, Seq.make(0), turn, stored(noted, { n: 1 }))
      const after = yield* storage.now
      const writer = yield* Clock.currentTimeMillis
      return { writer, before, at: appended.at, after, database: database[0]?.now ?? 0 }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.writer).toBe(0)
    expect(result.before).toBeGreaterThanOrEqual(result.database)
    expect(result.at).toBeGreaterThanOrEqual(result.before)
    expect(result.after).toBeGreaterThanOrEqual(result.at)
  }, 30_000)

  test.skipIf(off)("passes the sessions kit under the stock session plugin", async () => {
    expect(await failedChecks(sessionsConformance(sessionsSubject))).toEqual([])
  }, 60_000)

  test.skipIf(off)("on Effect's clock (clock: effect), stamps, tells the time and holds a deadline by it, and passes the storage and sessions kits over it", async () => {
    const effectIn = (schema: string) => Effect.map(Effect.orDie(Layer.build(postgresJournal({ schema, clock: "effect" }).pipe(Layer.provide(client())))), (built) => Context.get(built, JournalStorage))
    // A host's reference clock, pinned at a fixed time: every time the journal says is its.
    const pinned = await run(Effect.gen(function* () {
      yield* TestClock.setTime(1_700_000_000_000)
      const storage = yield* effectIn(yield* freshSchema)
      yield* storage.create(header)
      const appended = yield* storage.append(header.id, Seq.make(0), turn, stored(noted, { n: 1 }), { before: 1_700_000_000_001 })
      const late = yield* Effect.flip(storage.append(header.id, Seq.make(1), turn, stored(noted, { n: 2 }), { before: 1_700_000_000_000 }))
      return { at: appended.at, now: yield* storage.now, late: late.reason, kept: (yield* storage.read(header.id)).events.length }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(pinned).toEqual({ at: 1_700_000_000_000, now: 1_700_000_000_000, late: "PastDeadline", kept: 1 })
    const storageOnEffect: JournalStorageSubject = { open: Effect.flatMap(freshSchema, effectIn) }
    const sessionsOnEffect: SessionsSubject = {
      ...sessionsSubject,
      open: (core, around, options) => Effect.gen(function* () {
        const storage = yield* effectIn(yield* freshSchema)
        const built = yield* Layer.build(sessions(options).pipe(Layer.provide(Layer.merge(Layer.succeed(Core, core), Layer.succeed(JournalStorage, around(storage))))))
        return { sessions: Context.get(built, Sessions), storage }
      }),
    }
    expect(await failedChecks(journalStorageConformance(storageOnEffect))).toEqual([])
    expect(await failedChecks(sessionsConformance(sessionsOnEffect))).toEqual([])
  }, 120_000)

  test.skipIf(off)("bounds its own calls: an append waiting on another connection's lock past its bound fails as Unavailable and commits nothing", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      // Two journals over the schema: one bounded by its lock wait, one by its statement time, the other generous.
      const bounded = (timeouts: { readonly statement?: Duration.Input; readonly lock?: Duration.Input }) =>
        Effect.map(Effect.orDie(Layer.build(postgresJournal({ schema, timeouts }).pipe(Layer.provide(client())))), (built) => Context.get(built, JournalStorage))
      const byLock = yield* bounded({ lock: "200 millis" })
      const byStatement = yield* bounded({ statement: "300 millis", lock: "1 minute" })
      yield* byLock.create(header)
      yield* byLock.append(header.id, Seq.make(0), turn, stored(noted, { n: 1 }))
      const theirs = yield* encodeEvent({ seq: Seq.make(2), at: 1, turn, ...stored(noted, { n: "theirs" }) })
      const inserted = yield* Deferred.make<void>()
      const rollBack = yield* Deferred.make<void>()
      // Another connection holds the row at place 2, uncommitted, for as long as the test says: a stuck writer.
      const other = yield* Effect.forkScoped(Effect.exit(onDatabase((sql) => sql.withTransaction(Effect.gen(function* () {
        yield* sql`INSERT INTO ${sql(`${schema}.events`)} (session, seq, event) VALUES (${header.id}, 2, ${theirs})`
        yield* Deferred.succeed(inserted, undefined)
        yield* Deferred.await(rollBack)
        return yield* Effect.fail("rolled back")
      })))))
      yield* Deferred.await(inserted)
      const lockBound = yield* Effect.flip(byLock.append(header.id, Seq.make(1), turn, stored(noted, { n: "mine" })))
      const statementBound = yield* Effect.flip(byStatement.append(header.id, Seq.make(1), turn, stored(noted, { n: "mine" })))
      yield* Deferred.succeed(rollBack, undefined)
      yield* Fiber.join(other)
      const after = yield* byLock.read(header.id)
      return { lock: lockBound.reason, statement: statementBound.reason, data: after.events.map((event) => event.data) }
    }))
    expect(result).toEqual({ lock: "Unavailable", statement: "Unavailable", data: [{ n: 1 }] })
  }, 30_000)

  test.skipIf(off)("refuses timeouts that are none where the layer is built", async () => {
    const built = (timeouts: { readonly statement?: Duration.Input; readonly lock?: Duration.Input }) =>
      Effect.runPromiseExit(Effect.scoped(Layer.build(postgresJournal({ timeouts }).pipe(Layer.provide(client())))))
    const exits = await Promise.all([built({ statement: 0 }), built({ lock: Duration.infinity })])
    expect(exits.map((exit) => Exit.isFailure(exit) && Exit.hasDies(exit))).toEqual([true, true])
  }, 30_000)

  // The journal's transactions run at READ COMMITTED whatever the database's default is: under a stricter one, a race's
  // loser would be a serialization failure, and a layer that waited on the advisory lock would not see the tables.
  for (const isolation of DEFAULTS) {
  test.skipIf(off)(`an append whose place another writer took while it was being checked is a conflict, and writes nothing, under ${named(isolation)}`, async () => {
    expect(await Effect.runPromise(defaultOf(isolation))).toBe(isolation ?? "read committed")
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const storage = yield* storageIn(schema, isolation)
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

  test.skipIf(off)(`of two processes that race to open a turn of one session, one opens it and the other is refused as busy, under ${named(isolation)}`, async () => {
    expect(await Effect.runPromise(defaultOf(isolation))).toBe(isolation ?? "read committed")
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const go = yield* Deferred.make<void>()
      /** A process's stack, its own pool and `Core`, whose next read of a journal waits, once armed, until both have read. */
      const processOf = Effect.gen(function* () {
        const storage = yield* storageIn(schema, isolation)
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

  test.skipIf(off)(`layers built at once over a new schema make it once, and all open, under ${named(isolation)}`, async () => {
    expect(await Effect.runPromise(defaultOf(isolation))).toBe(isolation ?? "read committed")
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const storages = yield* Effect.forEach([1, 2, 3, 4], () => storageIn(schema, isolation), { concurrency: 4 })
      yield* storages[0]!.create(header)
      const listed = yield* Effect.forEach(storages, (storage) => storage.list, { concurrency: 4 })
      const markers = yield* onDatabase((sql) => sql`SELECT store, layout FROM ${sql(`${schema}.store`)}`)
      return { listed: listed.map((headers) => headers.map((one) => String(one.id))), markers }
    }))
    expect(result).toEqual({ listed: [["s-1"], ["s-1"], ["s-1"], ["s-1"]], markers: [{ store: POSTGRES_STORE, layout: POSTGRES_LAYOUT }] })
  }, 30_000)
  }

  test.skipIf(off)("an append inside the host's own transaction on the same client commits with it, and rolls back with it", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      // The host's client is the journal's: the journal and the host's own statements share its transactions.
      const built = yield* Effect.orDie(Layer.build(postgresJournal({ schema }).pipe(Layer.provideMerge(client()))))
      const storage = Context.get(built, JournalStorage)
      const sql = Context.get(built, SqlClient.SqlClient)
      yield* storage.create(header)
      /** What another connection reads of the session: only what is committed. */
      const seenElsewhere = onDatabase((other) => other<{ readonly n: number }>`SELECT count(*)::int AS n FROM ${other(`${schema}.events`)}`)
      const setting = (name: string) => Effect.map(sql<{ readonly value: string }>`SELECT current_setting(${name}) AS value`, (rows) => rows[0]?.value)
      const kept = yield* sql.withTransaction(Effect.gen(function* () {
        const appended = yield* storage.append(header.id, Seq.make(0), turn, stored(noted, { n: "kept" }))
        const before = yield* seenElsewhere
        // The journal's own bounds are set for its own transactions alone: the host's keep the host's.
        const bounds = [yield* setting("lock_timeout"), yield* setting("statement_timeout")]
        return { seq: Number(appended.seq), before, bounds }
      }))
      const afterCommit = yield* seenElsewhere
      const undone = yield* Effect.flip(sql.withTransaction(Effect.gen(function* () {
        yield* storage.append(header.id, Seq.make(1), turn, stored(noted, { n: "undone" }))
        return yield* Effect.fail("the host changed its mind" as const)
      })))
      const journal = yield* storage.read(header.id)
      return { kept, afterCommit, undone, data: journal.events.map((event) => event.data) }
    }))
    expect(result).toEqual({
      kept: { seq: 1, before: [{ n: 0 }], bounds: ["0", "0"] },
      afterCommit: [{ n: 1 }],
      undone: "the host changed its mind",
      data: [{ n: "kept" }],
    })
  }, 30_000)

  test.skipIf(off)("a schema at another layout, another store's, one holding other tables and one whose store table has other columns are refused, and left as they were", async () => {
    const result = await run(Effect.gen(function* () {
      const later = yield* freshSchema
      const theirs = yield* freshSchema
      const notes = yield* freshSchema
      const shop = yield* freshSchema
      yield* Effect.scoped(storageIn(later))
      yield* onDatabase((sql) => Effect.all([
        sql`UPDATE ${sql(`${later}.store`)} SET layout = ${POSTGRES_LAYOUT + 1}`,
        sql`CREATE SCHEMA ${sql(theirs)}`,
        sql`CREATE TABLE ${sql(`${theirs}.store`)} (store text, layout integer)`,
        sql`INSERT INTO ${sql(`${theirs}.store`)} VALUES ('another.store', 1)`,
        sql`CREATE SCHEMA ${sql(notes)}`,
        sql`CREATE TABLE ${sql(`${notes}.notes`)} (text text)`,
        sql`INSERT INTO ${sql(`${notes}.notes`)} VALUES ('mine')`,
        // Another application's table that happens to be called `store`.
        sql`CREATE SCHEMA ${sql(shop)}`,
        sql`CREATE TABLE ${sql(`${shop}.store`)} (name text, city text)`,
        sql`INSERT INTO ${sql(`${shop}.store`)} VALUES ('corner', 'Porto')`,
      ], { concurrency: 1 }))
      const refusals = yield* Effect.forEach([later, theirs, notes, shop], (schema) => Effect.flip(Layer.build(journalIn(schema))), { concurrency: 1 })
      const kept = yield* onDatabase((sql) => sql`SELECT text FROM ${sql(`${notes}.notes`)}`)
      const tables = yield* onDatabase((sql) => sql`SELECT count(*)::int AS tables FROM pg_catalog.pg_tables WHERE schemaname = ${notes}`)
      const shops = yield* onDatabase((sql) => sql`SELECT name, city FROM ${sql(`${shop}.store`)}`)
      return {
        refusals: refusals.map((refusal) => refusal._tag === "JournalOpenFailed" ? [refusal.reason, refusal.store, refusal.message] : [refusal._tag]),
        kept,
        tables,
        shops,
      }
    }))
    expect(result.refusals).toEqual([
      ["Format", expect.any(String), expect.stringMatching(new RegExp(`is at layout ${POSTGRES_LAYOUT + 1}; this release reads layout ${POSTGRES_LAYOUT} only, and does not migrate$`))],
      ["Format", expect.any(String), expect.stringMatching(/is another store's \(another\.store\), not a journal's$/)],
      ["Format", expect.any(String), expect.stringMatching(/holds other tables and no journal's store row: it is not a journal's schema$/)],
      ["Format", expect.any(String), expect.stringMatching(/holds a store table that is not a journal's: it is not a journal's schema$/)],
    ])
    expect(result.kept).toEqual([{ text: "mine" }])
    expect(result.tables).toEqual([{ tables: 1 }])
    expect(result.shops).toEqual([{ name: "corner", city: "Porto" }])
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

/**
 * One instance of a host over a schema, as a process of its own would build it: a pool of its own, the journal over
 * it, a `Core` and the session plugin with `options`. Its `sql` is the client its journal is given, so a host's
 * transaction on it is the journal's too.
 */
const instance = (schema: string, options: (sql: SqlClient.SqlClient) => SessionsOptions = () => ({})) => Effect.gen(function* () {
  const below = yield* Effect.orDie(Layer.build(postgresJournal({ schema }).pipe(Layer.provideMerge(client()), Layer.merge(kernel()))))
  const sql = Context.get(below, SqlClient.SqlClient)
  const built = yield* Layer.build(sessions(options(sql)).pipe(Layer.provide(Layer.succeedContext(below))))
  return { sql, storage: Context.get(below, JournalStorage), core: Context.get(below, Core), sessions: Context.get(built, Sessions) }
})

describe("several instances of a host over one database", () => {
  /**
   * A turn of `holder` that appends, waits until it is released, then tries to append again: what came of it and, for
   * a write that was refused, what its closed gave, which must have completed by then.
   */
  const holding = (holder: SessionsShape, id: SessionId, under: "turn" | "open" = "turn") => Effect.gen(function* () {
    const inside = yield* Deferred.make<void>()
    const go = yield* Deferred.make<void>()
    const body = (session: OpenSession) => Effect.gen(function* () {
      yield* session.append(stored(noted, { n: "before" }))
      yield* Deferred.succeed(inside, undefined)
      yield* Deferred.await(go)
      const late = yield* session.append(stored(noted, { n: "after" })).pipe(Effect.as("stored"), Effect.catchTag("SessionRefused", (refused) => Effect.succeed(refused.reason)))
      const closed = late === "stored" ? "not asked" : yield* Effect.timeoutOrElse(session.closed, { duration: "5 seconds", orElse: () => Effect.succeed("pending" as const) })
      return { late, closed }
    })
    // Under `open` the holder is never interrupted: it learns what became of its turn from its writes and `closed`.
    const fiber = yield* Effect.forkScoped(under === "turn" ? holder.turn(id, body) : Effect.scoped(Effect.flatMap(holder.open(id), body)), { startImmediately: true })
    yield* Effect.timeout(Deferred.await(inside), "10 seconds")
    return Effect.andThen(Deferred.succeed(go, undefined), Effect.timeout(Fiber.join(fiber), "10 seconds"))
  })
  const endsOf = (events: ReadonlyArray<StoredEvent>) => events.filter((event) => event.name === turnEndedEvent.name).map((event) => event.data)

  test.skipIf(off)("open one turn of a session at a time, and a cancel by the one that does not hold it reaches the holder: its write is refused, its closed completes, and the other's turn opens", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const a = yield* instance(schema)
      const b = yield* instance(schema)
      const id = yield* a.sessions.create({ owner: "host" })
      const release = yield* holding(a.sessions, id)
      const busy = yield* Effect.flip(b.sessions.turn(id, () => Effect.void))
      const cancelled = yield* b.sessions.cancel(id, turn)
      const held = yield* release
      const next = yield* b.sessions.turn(id, (session) => Effect.succeed(Number(session.turn)))
      const journal = yield* b.storage.read(id)
      return { busy, cancelled, held, next, names: journal.events.map((event) => event.name), ends: endsOf(journal.events) }
    }))
    expect(result.busy).toMatchObject({ _tag: "SessionRefused", reason: "SessionBusy" })
    expect(result.cancelled).toBe(true)
    expect(result.held).toEqual({ late: "NoOpenTurn", closed: "cancelled" })
    expect(result.next).toBe(2)
    expect(result.names).toEqual([turnStartedEvent.name, noted.name, turnEndedEvent.name, turnStartedEvent.name, turnEndedEvent.name])
    expect(result.ends).toEqual([{ turn: 1, outcome: { _tag: "Interrupted", cancelled: true } }, { turn: 2, outcome: { _tag: "Completed" } }])
  }, 30_000)

  test.skipIf(off)("take a session whose turn is past its claim by the database's clock: the other instance's turn and the holder's write race, the turn is ended as abandoned once, nothing of it is stored past its claim, and the other's turn opens", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const claimed = () => ({ claim: { holdFor: "400 millis" } } as const)
      const a = yield* instance(schema, claimed)
      const b = yield* instance(schema, claimed)
      const id = yield* a.sessions.create({ owner: "host" })
      const release = yield* holding(a.sessions, id, "open")
      // Within the claim the session is held; then wait, on the database's clock, until the claim has run out.
      const busy = yield* Effect.flip(b.sessions.turn(id, () => Effect.void))
      const started = (yield* b.storage.read(id)).events[0]
      const deadline = (started?.at ?? 0) + 400
      yield* b.storage.now.pipe(Effect.repeat({ until: (now) => now >= deadline, schedule: Schedule.spaced("20 millis") }), Effect.timeout("10 seconds"))
      // The holder's next write and the other instance's turn, at once: whichever reaches the database first.
      const [held, next] = yield* Effect.all([release, b.sessions.turn(id, (session) => Effect.succeed(Number(session.turn)))], { concurrency: 2 })
      const journal = yield* b.storage.read(id)
      const pastClaim = journal.events.filter((event) => event.turn === 1 && event.name !== turnEndedEvent.name && event.at >= deadline).map((event) => event.name)
      return { busy, start: started?.data, next, held, pastClaim, ends: endsOf(journal.events) }
    }))
    expect(result.busy).toMatchObject({ _tag: "SessionRefused", reason: "SessionBusy" })
    expect(result.start).toEqual({ turn: 1, holdFor: 400 })
    expect(result.next).toBe(2)
    expect(result.held).toEqual({ late: "NoOpenTurn", closed: "expired" })
    expect(result.pastClaim).toEqual([])
    expect(result.ends).toEqual([{ turn: 1, outcome: { _tag: "Abandoned", expired: true } }, { turn: 2, outcome: { _tag: "Completed" } }])
  }, 30_000)

  test.skipIf(off)("take notes and queued input across instances: a note and an input queued by one while the other's turn runs are stored beside it, and the next turn of the other takes the input once", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const a = yield* instance(schema)
      const b = yield* instance(schema)
      const id = yield* a.sessions.create({ owner: "host" })
      const inside = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      const held = yield* Effect.forkScoped(a.sessions.turn(id, (session) => Effect.andThen(
        Effect.andThen(session.append(stored(noted, { n: "in the turn" })), Deferred.succeed(inside, undefined)),
        Deferred.await(go),
      )), { startImmediately: true })
      yield* Effect.timeout(Deferred.await(inside), "10 seconds")
      // Beside the turn A holds: B's note, and B's input queued for the next turn.
      const noted_ = yield* b.sessions.note(id, () => Effect.succeed({ draft: Option.some(stored(noted, { n: "beside" })), result: "noted" }))
      const queued = yield* Effect.provideService(enqueue(id, QueueId.make("input-1"), { text: "Is the archive open?", delivery: "next" }), Sessions, b.sessions)
      const again = yield* Effect.provideService(enqueue(id, QueueId.make("input-1"), { text: "Is the archive open?", delivery: "next" }), Sessions, b.sessions)
      yield* Deferred.succeed(go, undefined)
      yield* Effect.timeout(Fiber.join(held), "10 seconds")
      const taken = yield* a.sessions.turn(id, takeNext)
      const none = yield* a.sessions.turn(id, takeNext)
      const journal = yield* a.storage.read(id)
      return {
        noteTurn: Option.map(noted_.stored, (event): number => event.turn),
        fresh: [queued.fresh, again.fresh],
        taken: Option.map(taken, (input): string => input.id),
        none: Option.isNone(none),
        names: journal.events.map((event): string => event.name),
      }
    }))
    expect(result.noteTurn).toEqual(Option.some(1))
    expect(result.fresh).toEqual([true, false])
    expect(result.taken).toEqual(Option.some("input-1"))
    expect(result.none).toBe(true)
    expect(result.names).toEqual([
      turnStartedEvent.name, noted.name, noted.name, queuedEvent.name, turnEndedEvent.name,
      turnStartedEvent.name, userMessageEvent.name, turnEndedEvent.name, turnStartedEvent.name, turnEndedEvent.name,
    ])
  }, 30_000)

  test.skipIf(off)("follow a session on one instance's live feed while another writes it: the feed polls for records no announcement of its own brings", async () => {
    const owner = Owner.make("host")
    const everything: FeedProjection = (record) => Effect.succeed(Option.some<FeedPayload>({ event: FeedEvent.make(record.name), data: { seq: record.seq } }))
    const frames = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      const writer = yield* instance(schema)
      const reader = yield* instance(schema)
      const following = Context.get(yield* Layer.build(feed({ pollMs: 20, maxPollMs: 100 }).pipe(Layer.provide(Layer.merge(Layer.succeed(JournalStorage, reader.storage), Layer.succeed(Core, reader.core))))), Feed)
      const id = yield* writer.sessions.create({ owner })
      const caughtUp = yield* Deferred.make<void>()
      const reading = yield* Effect.forkChild(following.frames(id, owner, Seq.make(0), everything).pipe(
        Stream.tap((frame) => frame._tag === "FeedReady" ? Deferred.succeed(caughtUp, undefined) : Effect.void),
        Stream.takeUntil((frame) => frame._tag === "FeedRecord" && frame.seq === 3),
        Stream.runCollect,
        Effect.timeout("10 seconds"),
      ))
      yield* Effect.timeout(Deferred.await(caughtUp), "10 seconds")
      yield* writer.sessions.turn(id, (session) => session.append(stored(noted, { n: "written elsewhere" })))
      return Array.from(yield* Fiber.join(reading))
    }))
    expect(frames.map((frame): ReadonlyArray<number | string> => frame._tag === "FeedRecord" ? [frame.seq, frame.event] : [frame._tag])).toEqual([
      ["FeedReady"],
      [1, turnStartedEvent.name],
      [2, noted.name],
      [3, turnEndedEvent.name],
    ])
  }, 30_000)
  /**
   * A host's admission (ADR 0045) that takes one of a table's allowances in its own transaction, around the start:
   * none left is `NotAdmitted`, and a start that fails rolls its allowance back.
   */
  const allowances = (schema: string, after: Effect.Effect<void, NotAdmitted> = Effect.void) => (sql: SqlClient.SqlClient): SessionsOptions => ({
    admit: (start) => sql.withTransaction(Effect.gen(function* () {
      const taken = yield* sql`UPDATE ${sql(`${schema}_host.allowance`)} SET remaining = remaining - 1 WHERE remaining > 0 RETURNING remaining`
      if (taken.length === 0) return yield* Effect.fail(new NotAdmitted({ message: "the host has no turn left to give" }))
      const value = yield* start
      yield* after
      return value
    })).pipe(Effect.catchIf(SqlError.isSqlError, (cause) => Effect.fail(storageErrorOf("the allowance could not be taken", cause)))),
  })
  /** A schema of the host's own beside the journal's, holding `remaining` allowances, dropped with the scope. */
  const hostTable = (schema: string, remaining: number) => Effect.acquireRelease(
    Effect.orDie(onDatabase((sql) => Effect.all([
      sql`CREATE SCHEMA ${sql(`${schema}_host`)}`,
      sql`CREATE TABLE ${sql(`${schema}_host.allowance`)} (remaining integer NOT NULL)`,
      sql`INSERT INTO ${sql(`${schema}_host.allowance`)} VALUES (${remaining})`,
    ], { concurrency: 1 }))),
    () => Effect.orDie(onDatabase((sql) => sql`DROP SCHEMA IF EXISTS ${sql(`${schema}_host`)} CASCADE`)),
  )
  const remainingIn = (schema: string) => Effect.orDie(onDatabase((sql) => sql<{ readonly remaining: number }>`SELECT remaining FROM ${sql(`${schema}_host.allowance`)}`))

  test.skipIf(off)("count their turns in the host's own table, in the transaction of each turn's start: an allowance spent is a turn opened, and none left is NotAdmitted", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      yield* hostTable(schema, 1)
      const a = yield* instance(schema, allowances(schema))
      const b = yield* instance(schema, allowances(schema))
      const id = yield* a.sessions.create({ owner: "host" })
      const first = yield* a.sessions.turn(id, (session) => Effect.succeed(Number(session.turn)))
      const refused = yield* Effect.flip(b.sessions.turn(id, (session) => Effect.succeed(Number(session.turn))))
      const journal = yield* b.sessions.read(id)
      return { first, refused, names: journal.events.map((event) => event.name), remaining: yield* remainingIn(schema) }
    }))
    expect(result.first).toBe(1)
    expect(result.refused).toMatchObject({ _tag: "SessionRefused", reason: "NotAdmitted", message: "the host has no turn left to give" })
    expect(result.names).toEqual([turnStartedEvent.name, turnEndedEvent.name])
    expect(result.remaining).toEqual([{ remaining: 0 }])
  }, 30_000)

  test.skipIf(off)("roll a start back with the host's transaction: a host that refuses after the start was stored leaves no start, and its allowance untouched", async () => {
    const result = await run(Effect.gen(function* () {
      const schema = yield* freshSchema
      yield* hostTable(schema, 1)
      const refusesLate = yield* instance(schema, allowances(schema, Effect.fail(new NotAdmitted({ message: "the host changed its mind" }))))
      const id = yield* refusesLate.sessions.create({ owner: "host" })
      const refused = yield* Effect.flip(refusesLate.sessions.turn(id, () => Effect.void))
      const journal = yield* refusesLate.storage.read(id)
      const other = yield* instance(schema)
      const next = yield* other.sessions.turn(id, (session) => Effect.succeed(Number(session.turn)))
      return { refused, events: journal.events.length, remaining: yield* remainingIn(schema), next }
    }))
    expect(result.refused).toMatchObject({ _tag: "SessionRefused", reason: "NotAdmitted", message: "the host changed its mind" })
    expect(result.events).toBe(0)
    expect(result.remaining).toEqual([{ remaining: 1 }])
    expect(result.next).toBe(1)
  }, 30_000)
})
