import { describe, expect, test } from "bun:test"
import { Context, Deferred, Effect, Fiber, Layer, Option, Schedule, Schema } from "effect"
import { assistantMessage, JOURNAL_FORMAT, JournalStorage, kernel, Owner, Seq, SessionId, Sessions, StoredEvent, TurnNumber, userMessage } from "@xandreed/core"
import type { Scope } from "effect"
import {
  conversationOwner, curate, Curator, eraseKnowledgeOf, eraseSources, JournalErasure, journalErasureConformance, knowledgeOf, ownedKnowledgeId, ownedKnowledgeJournal,
  ownedKnowledgeSession, OwnerId, sessions, standing, turnSource, turnsOf,
} from "../../index.js"
import { failedChecks } from "../testing.js"
import { freshSchema, onDatabase, pgClient, postgresOff, rowsHolding } from "../vectors-postgres/postgres.testing.js"
import { erasablePostgresJournal, postgresJournalErasure } from "./postgres-erasure.adapter.js"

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
          yield* curate(session, { said: said.said, ...(said.context === undefined ? {} : { context: said.context }), at: Date.parse("2026-11-20T12:00:00Z") })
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
    expect(result).toEqual({ porto: true, left: ["Ana Silva lives in Braga."], portoAfter: 0, braga: true, bragaAfter: 0, sessionsLeft: 1, namesLeft: 0, knowledge: 0 })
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
})
