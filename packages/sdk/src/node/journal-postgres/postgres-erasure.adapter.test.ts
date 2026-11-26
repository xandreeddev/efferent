import { describe, expect, test } from "bun:test"
import { Context, Effect, Layer, Option } from "effect"
import { assistantMessage, JournalStorage, kernel, Owner, Sessions, TurnNumber, userMessage } from "@xandreed/core"
import type { Scope } from "effect"
import {
  conversationOwner, curate, Curator, eraseKnowledgeOf, eraseSources, JournalErasure, journalErasureConformance, knowledgeOf, ownedKnowledgeJournal, ownedKnowledgeSession, sessions,
  standing, turnSource, turnsOf,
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

const ana = Owner.make("ana")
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

  test.skipIf(postgresOff)("an owner's source erased, then the owner: no row holds what they said, and the session is gone", async () => {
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
          yield* curate(session, { said: said.said, context: said.context, at: Date.parse("2026-11-20T12:00:00Z") })
        }
        /** The rows of the owner's knowledge session that hold a text, as the database counts them. */
        const held = (text: string) => onDatabase((sql) => Effect.map(
          sql<{ readonly n: number }>`SELECT count(*)::int AS n FROM ${sql(`${schema}.events`)} WHERE session = ${session} AND position(${text} in event) > 0`,
          (rows) => rows[0]?.n ?? -1,
        ))
        const braga = yield* held("Braga")
        const second = knowledgeOf(yield* ownedKnowledgeJournal(ana)).sources.map((one) => one.source.id).slice(1)
        yield* eraseSources(session, second)
        const left = standing(knowledgeOf(yield* ownedKnowledgeJournal(ana))).map((one) => one.text)
        const bragaAfter = yield* held("Braga")
        const porto = yield* held("Porto")
        yield* eraseKnowledgeOf(ana)
        // The conversation is the host's to erase too (`JournalErasure.erase` of it); it is left here.
        const portoAfter = yield* held("Porto")
        const rowsLeft = yield* held("")
        const sessionsLeft = yield* rowsHolding(schema, "sessions", "id", "plugin.knowledge/ana")
        return { braga: braga > 0, left, bragaAfter, porto: porto > 0, sessionsLeft, rowsLeft, knowledge: (yield* ownedKnowledgeJournal(ana)).length, portoAfter }
      }).pipe(Effect.provide(Layer.mergeAll(curator).pipe(Layer.provideMerge(sessions()), Layer.provideMerge(storeIn(schema)), Layer.provideMerge(kernel()))))
    })))
    expect(result).toEqual({ braga: true, left: ["Ana Silva lives in Porto."], bragaAfter: 0, porto: true, sessionsLeft: 0, rowsLeft: 0, knowledge: 0, portoAfter: 0 })
  }, 30_000)
})
