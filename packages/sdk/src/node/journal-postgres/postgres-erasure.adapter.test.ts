import { describe, expect, test } from "bun:test"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Predicate, Schedule, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { assistantMessage, JOURNAL_FORMAT, JournalStorage, kernel, Owner, Seq, SessionId, Sessions, stored, StoredEvent, TurnNumber, userMessage } from "@xandreed/core"
import type { Scope } from "effect"
import {
  conversationOwner, curate, Curator, eraseKnowledgeOf, eraseSources, JournalErasure, journalErasureConformance, knowledgeErasedEvent, knowledgeOf, ownedKnowledgeId, ownedKnowledgeJournal,
  ownedKnowledgeSession, OwnerId, SessionIndex, sessionIndexConformance, sessions, SourceId, standing, turnSource, turnsOf,
} from "../../index.js"
import { failedChecks } from "../testing.js"
import { freshSchema, hostClient, onDatabase, pgClient, postgresOff, repeatableRead, rowsHolding } from "../vectors-postgres/postgres.testing.js"
import { erasablePostgresJournal, postgresJournalErasure } from "./postgres-erasure.adapter.js"
import { postgresJournal } from "./postgres-journal.adapter.js"

/*
 * Erasure of journals kept in Postgres (ADR 0046), over `@effect/sql-pg`, against the database
 * `EFFERENT_TEST_POSTGRES_URL` names: the erasure kit, a fresh schema per check; a schema with no journal refused; an
 * owner's knowledge curated, a source of it erased and then the owner, with no row left that holds their words.
 */

type StorageShape = Context.Service.Shape<typeof JournalStorage>
type ErasureShape = Context.Service.Shape<typeof JournalErasure>

/** The journal and its erasure over a schema, on one client of their own. */
const storeIn = (schema: string) => erasablePostgresJournal({ schema }).pipe(Layer.provide(pgClient()))
const openIn = (schema: string): Effect.Effect<{ readonly storage: StorageShape; readonly erasure: ErasureShape }, never, Scope.Scope> =>
  Effect.map(Effect.orDie(Layer.build(storeIn(schema))), (built) => ({ storage: Context.get(built, JournalStorage), erasure: Context.get(built, JournalErasure) }))

const ana = OwnerId.make("owner-a")
const anasHeader = Owner.make("owner-a")
const reply = (said: string) => said.includes("moved to Braga")
  ? `{"entities":[{"key":"a","name":"Braga","kind":"place"}],"aliases":[],"memories":[{"kind":"fact","text":"Ana Silva lives in Braga.","about":["n2","a"],"quote":"she moved to Braga last month","by":"user","on":null,"ends":["m1"],"why":"changed"}],"restates":[],"forget":[]}`
  : `{"entities":[{"key":"a","name":"Ana Silva","kind":"person"},{"key":"b","name":"Porto","kind":"place"}],"aliases":[],"memories":[{"kind":"fact","text":"Ana Silva lives in Porto.","about":["a","b"],"quote":"Ana Silva lives in Porto","by":"user","on":null,"ends":[],"why":null}],"restates":[],"forget":[]}`
const curator = Layer.succeed(Curator, Curator.of({ curate: ({ prompt }) => Effect.succeed(reply(prompt.slice(prompt.indexOf("<this-turn>"), prompt.indexOf("</this-turn>")))) }))

describe("erasure of journals in Postgres", () => {
  test.skipIf(postgresOff)("passes the erasure kit", async () => {
    expect(await failedChecks(journalErasureConformance({ open: Effect.flatMap(freshSchema, openIn) }))).toEqual([])
  }, 60_000)

  test.skipIf(postgresOff)("passes the session index kit (ADR 0049), and finds an owner's sessions by an index of the owner", async () => {
    const open = Effect.flatMap(freshSchema, (schema) => Effect.map(Effect.orDie(Layer.build(storeIn(schema))), (built) => ({ storage: Context.get(built, JournalStorage), index: Context.get(built, SessionIndex) })))
    expect(await failedChecks(sessionIndexConformance({ open }))).toEqual([])
    const indexed = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const schema = yield* freshSchema
      // Two layers built over one schema make the index once.
      yield* Effect.orDie(Layer.build(Layer.merge(storeIn(schema), storeIn(schema))))
      return yield* onDatabase((sql) => sql<{ readonly indexdef: string }>`SELECT indexdef FROM pg_catalog.pg_indexes WHERE schemaname = ${schema} AND indexname IN ('sessions_by_owner_text', 'sessions_by_parent_text')`)
    })))
    expect(indexed.length).toBe(2)
  }, 60_000)

  test.skipIf(postgresOff)("an owner or parent whose header holds an escaped NUL, a quote, a backslash or a character past the BMP opens the journal and is listed (ADRs 0049 and 0051)", async () => {
    const owners = ["team\u0000east", "q\"uote", "back\\slash", "smile \u{1F600}", "plain,\"parent\":\"spoof"].map((name) => Owner.make(name))
    const parents = ["parent\u0000one", "p\"quote", "p\\slash", "p-\u{1F600}"].map((id) => SessionId.make(id))
    const listed = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const schema = yield* freshSchema
      // Sessions stored by the plain journal, as a release before the index stored them, before the index is made.
      const plain = Context.get(yield* Effect.orDie(Layer.build(postgresJournal({ schema }).pipe(Layer.provide(pgClient())))), JournalStorage)
      yield* Effect.forEach(owners, (owner, at) => Effect.orDie(plain.create({ id: SessionId.make(`s-${at}`), owner, createdAt: at, format: JOURNAL_FORMAT })), { concurrency: 1, discard: true })
      yield* Effect.forEach(parents, (parent, at) => Effect.orDie(plain.create({ id: SessionId.make(`c-${at}`), owner: Owner.make("plugin.helper"), parent, createdAt: 100 + at, format: JOURNAL_FORMAT })), { concurrency: 1, discard: true })
      const index = Context.get(yield* Effect.orDie(Layer.build(storeIn(schema))), SessionIndex)
      const byOwner = yield* Effect.forEach(owners, (owner) => Effect.map(Effect.orDie(index.owned(owner)), (page) => page.sessions.map((header) => `${header.id} ${header.owner === owner}`)), { concurrency: 1 })
      const byParent = yield* Effect.forEach(parents, (parent) => Effect.map(Effect.orDie(index.children(parent)), (page) => page.sessions.map((header) => `${header.id} ${header.parent === parent}`)), { concurrency: 1 })
      const spoofed = yield* Effect.map(Effect.orDie(index.children(SessionId.make("spoof"))), (page) => page.sessions.map((header) => header.id))
      return { byOwner, byParent, spoofed }
    })))
    expect(listed.byOwner).toEqual([["s-0 true"], ["s-1 true"], ["s-2 true"], ["s-3 true"], ["s-4 true"]])
    expect(listed.byParent).toEqual([["c-0 true"], ["c-1 true"], ["c-2 true"], ["c-3 true"]])
    expect(listed.spoofed).toEqual([])
  }, 60_000)

  test.skipIf(postgresOff)("a schema that holds no journal is refused, and nothing is made in it", async () => {
    const refusal = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const schema = yield* freshSchema
      return yield* Effect.flip(Layer.build(postgresJournalErasure({ schema }).pipe(Layer.provide(pgClient()))))
    })))
    expect(refusal.reason).toBe("Format")
  }, 30_000)

  test.skipIf(postgresOff)("an owner's source erased, then the owner: no row holds what they said, and the session is left with no word of it", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const schema = yield* freshSchema
      return yield* Effect.gen(function* () {
        const all = yield* Sessions
        const conversation = yield* all.create({ owner: ana })
        for (const message of ["My friend Ana Silva lives in Porto.", "And she moved to Braga last month."]) {
          yield* all.turn(conversation, (open) => Effect.andThen(open.append(userMessage(message)), open.append(assistantMessage("Noted."))))
        }
        const session = yield* ownedKnowledgeSession(yield* conversationOwner(conversation))
        for (const turn of [1, 2]) {
          const said = Option.getOrThrow(turnSource(turnsOf((yield* all.read(conversation)).events), TurnNumber.make(turn)))
          yield* curate(session, { said: said.said, ...(said.context === undefined ? {} : { context: said.context }), at: Date.parse("2026-11-20T12:00:00Z"), from: { session: conversation, turn: TurnNumber.make(turn) } })
        }
        /** The rows of the owner's knowledge session that hold a text, as the database counts them. */
        const held = (text: string) => onDatabase((sql) => Effect.map(
          sql<{ readonly n: number }>`SELECT count(*)::int AS n FROM ${sql(`${schema}.events`)} WHERE session = ${session} AND position(${text} in event) > 0`,
          (rows) => rows[0]?.n ?? -1,
        ))
        // The first source: its turn is also the second source's context.
        const porto = yield* held("Porto")
        const first = knowledgeOf(yield* ownedKnowledgeJournal(ana)).sources.map((one) => one.source.id).slice(0, 1)
        yield* eraseSources(session, first)
        const left = standing(knowledgeOf(yield* ownedKnowledgeJournal(ana))).map((one) => one.text)
        const portoAfter = yield* held("Porto")
        const braga = yield* held("Braga")
        yield* eraseKnowledgeOf(ana)
        // The conversation is the host's to erase too (`JournalErasure.erase` of it); it is left here.
        const bragaAfter = yield* held("Braga")
        const namesLeft = yield* held("Ana Silva")
        // The session stays, its records stubs that name sources and turns: no word of what they held.
        const sessionsLeft = yield* rowsHolding(schema, "sessions", "id", ownedKnowledgeId(ana))
        const knowledge = knowledgeOf(yield* ownedKnowledgeJournal(ana))
        return { porto: porto > 1, left, portoAfter, braga: braga > 0, bragaAfter, sessionsLeft, namesLeft, knowledge: knowledge.memories.length + knowledge.sources.length }
      }).pipe(Effect.provide(Layer.mergeAll(curator).pipe(Layer.provideMerge(sessions()), Layer.provideMerge(storeIn(schema)), Layer.provideMerge(kernel()))))
    })))
    // The second turn's curation, made with the first in view, was reset with it: nothing stands until it is curated again.
    expect(result).toEqual({ porto: true, left: [], portoAfter: 0, braga: true, bragaAfter: 0, sessionsLeft: 1, namesLeft: 0, knowledge: 0 })
  }, 30_000)

  test.skipIf(postgresOff)("an erase while another connection's append to the session is not yet committed waits for it, and erases it too", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const schema = yield* freshSchema
      const { storage, erasure } = yield* openIn(schema)
      const header = { id: SessionId.make("s-erased"), owner: anasHeader, createdAt: 1, format: JOURNAL_FORMAT }
      yield* storage.create(header)
      yield* storage.append(header.id, Seq.make(0), TurnNumber.make(1), userMessage("first"))
      const theirs = yield* Schema.encodeUnknownEffect(Schema.fromJsonString(StoredEvent))({ seq: Seq.make(2), at: 1, turn: TurnNumber.make(1), ...userMessage("theirs") })
      const inserted = yield* Deferred.make<void>()
      const commit = yield* Deferred.make<void>()
      // Another writer's transaction holds an insert at place 2, not yet committed: its key holds the session's row.
      const other = yield* Effect.forkScoped(onDatabase((sql) => sql.withTransaction(Effect.gen(function* () {
        yield* sql`INSERT INTO ${sql(`${schema}.events`)} (session, seq, event) VALUES (${header.id}, 2, ${theirs})`
        yield* Deferred.succeed(inserted, undefined)
        yield* Deferred.await(commit)
      }))))
      yield* Deferred.await(inserted)
      const erasing = yield* Effect.forkScoped(erasure.erase(header.id))
      // The erase waits on the session's row, which the other insert's key holds.
      yield* onDatabase((sql) => sql<{ readonly waiting: number }>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND position(${schema} in query) > 0 AND query LIKE 'SELECT id FROM%'`.pipe(
        Effect.repeat({ until: (rows) => (rows[0]?.waiting ?? 0) > 0, schedule: Schedule.spaced("20 millis") }),
        Effect.timeout("10 seconds"),
      ))
      yield* Deferred.succeed(commit, undefined)
      yield* Fiber.join(other)
      const erased = yield* Fiber.join(erasing)
      return { erased, events: yield* rowsHolding(schema, "events", "session", "s-erased"), sessions: yield* rowsHolding(schema, "sessions", "id", "s-erased") }
    })))
    expect(result).toEqual({ erased: true, events: 0, sessions: 0 })
  }, 30_000)

  test.skipIf(postgresOff)("an erase or a redaction whose session's row another connection holds past the journal's lock bound fails as Unavailable, with nothing changed", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const schema = yield* freshSchema
      const { storage } = yield* openIn(schema)
      const bounded = Context.get(yield* Effect.orDie(Layer.build(postgresJournalErasure({ schema, timeouts: { lock: "200 millis" } }).pipe(Layer.provide(pgClient())))), JournalErasure)
      const header = { id: SessionId.make("s-locked"), owner: anasHeader, createdAt: 1, format: JOURNAL_FORMAT }
      yield* storage.create(header)
      const first = yield* storage.append(header.id, Seq.make(0), TurnNumber.make(1), userMessage("first"))
      const held = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      // Another connection holds the session's row, as an erase of its own would, until it is let go.
      const holder = yield* Effect.forkScoped(onDatabase((sql) => sql.withTransaction(Effect.gen(function* () {
        yield* sql`SELECT id FROM ${sql(`${schema}.sessions`)} WHERE id = ${header.id} FOR UPDATE`
        yield* Deferred.succeed(held, undefined)
        yield* Deferred.await(release)
      }))))
      yield* Deferred.await(held)
      // Bounded here, so a store that waits for the lock unbounded fails the test rather than hang it.
      const reasonOf = <A, E>(exit: Exit.Exit<A, E>) => Exit.match(exit, {
        onSuccess: () => "done",
        onFailure: (cause) => Option.match(Cause.findErrorOption(cause), {
          onNone: () => "defect",
          onSome: (error) => Predicate.isTagged(error, "JournalStorageError") && Predicate.hasProperty(error, "reason") && Predicate.hasProperty(error, "message")
            ? `${String(error.reason)}${String(error.message).includes("lock timeout") ? ", lock timeout" : ""}`
            : Predicate.hasProperty(error, "_tag") ? String(error._tag) : "failed",
        }),
      })
      const erase = reasonOf(yield* Effect.exit(bounded.erase(header.id).pipe(Effect.timeout("5 seconds"))))
      const redact = reasonOf(yield* Effect.exit(bounded.redact(header.id, [{ place: first.seq, was: first, draft: userMessage("redacted") }]).pipe(Effect.timeout("5 seconds"))))
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(holder)
      const events = (yield* storage.read(header.id)).events
      return { erase, redact, events: events.length, redacted: JSON.stringify(events).includes("redacted") }
    })))
    expect(result).toEqual({ erase: "Unavailable, lock timeout", redact: "Unavailable, lock timeout", events: 1, redacted: false })
  }, 30_000)

  test.skipIf(postgresOff)("an erase or a redaction inside a host's REPEATABLE READ transaction is refused, with nothing changed: its snapshot could not see an event appended since", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const schema = yield* freshSchema
      const { storage } = yield* openIn(schema)
      const host = yield* hostClient
      const mine = Context.get(yield* Effect.orDie(Layer.build(postgresJournalErasure({ schema }).pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, host))))), JournalErasure)
      const header = { id: SessionId.make("s-snapshot"), owner: anasHeader, createdAt: 1, format: JOURNAL_FORMAT }
      yield* storage.create(header)
      const first = yield* storage.append(header.id, Seq.make(0), TurnNumber.make(1), userMessage("first"))
      const reasonOf = <A, E extends { readonly _tag: string }>(exit: Exit.Exit<A, E>) =>
        Exit.match(exit, { onSuccess: () => "done", onFailure: (cause) => Option.match(Cause.findErrorOption(cause), { onNone: () => "defect", onSome: (error) => error._tag === "ErasureRefused" && Predicate.hasProperty(error, "reason") ? String(error.reason) : error._tag }) })
      const refused = yield* repeatableRead(host, Effect.gen(function* () {
        // The host's snapshot is taken; another connection then appends.
        yield* host`SELECT 1`
        yield* storage.append(header.id, Seq.make(1), TurnNumber.make(1), userMessage("appended since the snapshot"))
        const erase = reasonOf(yield* Effect.exit(mine.erase(header.id)))
        const redact = reasonOf(yield* Effect.exit(mine.redact(header.id, [{ place: first.seq, was: first, draft: userMessage("redacted") }])))
        return { erase, redact }
      }))
      // At READ COMMITTED, the host's own transaction erases, what was appended since included.
      const erased = yield* host.withTransaction(mine.erase(header.id))
      return { refused, erased, events: yield* rowsHolding(schema, "events", "session", "s-snapshot") }
    })))
    expect(result).toEqual({ refused: { erase: "isolation", redact: "isolation" }, erased: true, events: 0 })
  }, 30_000)

  test.skipIf(postgresOff)("a redaction of more places than one statement takes parameters for is carried out whole, in one transaction", async () => {
    const PLACES = 65_600
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const schema = yield* freshSchema
      const { storage, erasure } = yield* openIn(schema)
      const header = { id: SessionId.make("s-many"), owner: anasHeader, createdAt: 1, format: JOURNAL_FORMAT }
      yield* storage.create(header)
      const record = stored(knowledgeErasedEvent, { sources: [] })
      const eventAt = (seq: number): StoredEvent => ({ ...record, seq: Seq.make(seq), at: 1, turn: TurnNumber.make(1) })
      const text = yield* Schema.encodeUnknownEffect(Schema.fromJsonString(StoredEvent))(eventAt(1))
      // One event stored as the journal stores it, then its copies at every later place, made by the database.
      yield* onDatabase((sql) => sql`INSERT INTO ${sql(`${schema}.events`)} (session, seq, event)
        SELECT ${header.id}, g, jsonb_set(${text}::jsonb, '{seq}', to_jsonb(g))::text FROM generate_series(1, ${PLACES}) AS g`)
      const draft = stored(knowledgeErasedEvent, { sources: [SourceId.make("s1")] })
      yield* erasure.redact(header.id, Array.from({ length: PLACES }, (_, at) => ({ place: Seq.make(at + 1), was: eventAt(at + 1), draft })))
      return yield* rowsHolding(schema, "events", "event", `"s1"`)
    })))
    expect(result).toBe(PLACES)
  }, 180_000)
})
