import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Layer, Option, Result } from "effect"
import type { Prompt } from "effect/ai"
import { assistantMessage, JournalStorage, kernel, Owner, Sessions, TurnNumber, userMessage } from "@xandreed/core"
import type { SessionId } from "@xandreed/core"
import {
  conversationOwner, curate, Curator, Embedder, erasableInProcessJournal, eraseKnowledgeOf, eraseOwnedSources, eraseSources, flatMemory, inMemoryVectorSpaces, JournalErasure,
  knowledgeJournal, knowledgeOf, meaningKey, Memory, NOT_CURATED, ownedKnowledgeId, ownedKnowledgeJournal, ownedKnowledgeSession, recordedEmbedder, sessions, SourceId, SpaceName, standing,
  turnSource, turnsOf, VectorSpaces, withOwnedKnowledge, withOwnedKnowledgeByMeaning,
} from "./index.js"
import type { CurationFailed, CurationJob, CurationOutcome } from "./index.js"

/*
 * Knowledge kept per owner (ADR 0046), as a host that serves many people from one store keeps it: each person's
 * conversations curated into their own knowledge session, each request recalled from the conversation's owner's
 * knowledge alone, by words and by meaning (ADR 0047), and each person's knowledge, or one source of it, erased.
 */

const ana = Owner.make("ana")
const bruno = Owner.make("bruno")

/** A curator's reply: entities by key, and one memory about them. */
const reply = (entities: ReadonlyArray<readonly [key: string, name: string, kind: string]>, memory: { readonly text: string; readonly about: ReadonlyArray<string>; readonly quote: string; readonly ends?: ReadonlyArray<string> }) => JSON.stringify({
  entities: entities.map(([key, name, kind]) => ({ key, name, kind })),
  aliases: [],
  memories: [{ kind: "fact", text: memory.text, about: memory.about, quote: memory.quote, by: "user", on: null, ends: memory.ends ?? [], why: memory.ends === undefined ? null : "changed" }],
  restates: [],
  forget: [],
})

/** What a model would answer for a turn, by what the turn says. */
const REPLIES: ReadonlyArray<readonly [said: string, reply: string]> = [
  ["moved to Braga", reply([["a", "Braga", "place"]], { text: "Ana Silva lives in Braga.", about: ["n2", "a"], quote: "she moved to Braga last month", ends: ["m1"] })],
  ["lives in Porto", reply([["a", "Ana Silva", "person"], ["b", "Porto", "place"]], { text: "Ana Silva lives in Porto.", about: ["a", "b"], quote: "Ana Silva lives in Porto" })],
  ["lives in Lisbon", reply([["a", "Ana Silva", "person"], ["b", "Lisbon", "place"]], { text: "Ana Silva lives in Lisbon.", about: ["a", "b"], quote: "Ana Silva lives in Lisbon" })],
  ["parrot called Pip", reply([["a", "Ana Silva", "person"]], { text: "Ana Silva has parrot Pip.", about: ["a"], quote: "Ana Silva has a parrot called Pip" })],
  ["has a cat", reply([["a", "Bruno Reis", "person"]], { text: "Bruno Reis has a cat.", about: ["a"], quote: "Bruno Reis has a cat" })],
]

/** The turn a curation prompt is about: what its `<this-turn>` frame holds. */
const turnOf = (prompt: string) => prompt.slice(prompt.indexOf("<this-turn>"), prompt.indexOf("</this-turn>"))

/** The host's curator, scripted by what the turn says; a review answers the proposal unchanged. */
const scripted = (before: (job: CurationJob) => Effect.Effect<void> = () => Effect.void) => Layer.succeed(Curator, Curator.of({
  curate: ({ prompt, job }): Effect.Effect<string, CurationFailed> => Effect.as(before(job), REPLIES.find(([said]) => turnOf(prompt).includes(said))?.[1] ?? "{}"),
}))

/** A store kept in the process, that can erase, under the session plugin. */
const store = () => sessions().pipe(Layer.provideMerge(erasableInProcessJournal()), Layer.provideMerge(kernel()))

const NOON = Date.parse("2026-11-20T12:00:00Z")

/** A conversation of the owner's, a turn for each message. */
const talk = (owner: Owner, ...messages: ReadonlyArray<string>) => Effect.gen(function* () {
  const all = yield* Sessions
  const id = yield* all.create({ owner })
  for (const message of messages) yield* all.turn(id, (open) => Effect.andThen(open.append(userMessage(message)), open.append(assistantMessage("Noted."))))
  return id
})

// #region owned-curate
/** After a turn is answered: the turn as a source, curated into the knowledge of the conversation's owner. */
const keepTurn = (conversation: SessionId, turn: number) => Effect.gen(function* () {
  const all = yield* Sessions
  const said = turnSource(turnsOf((yield* all.read(conversation)).events), TurnNumber.make(turn))
  if (Option.isNone(said)) return Option.none<CurationOutcome>()
  const session = yield* ownedKnowledgeSession(yield* conversationOwner(conversation))
  return Option.some(yield* curate(session, { said: said.value.said, context: said.value.context, at: NOON, from: { session: conversation, turn: TurnNumber.make(turn) } }))
})
// #endregion owned-curate

const promptText = (message: Prompt.MessageEncoded): string =>
  typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("")

/** What memory gives a new conversation of the owner's, one turn, the message its question: the note, or none. */
const ask = (owner: Owner, question: string, parent?: SessionId) => Effect.gen(function* () {
  const all = yield* Sessions
  const id = yield* all.create(parent === undefined ? { owner } : { owner: "plugin.tasks", parent })
  const context = yield* all.turn(id, (session) => Effect.andThen(session.append(userMessage(question)), Effect.flatMap(Memory, (wrapped) => wrapped.context(session))))
  return Option.fromNullishOr(context.map(promptText).find((text) => text.includes("<known-memories>")))
})

const words = withOwnedKnowledge({ speaker: ["i", "me", "my"], stopWords: ["where", "does", "do", "in", "is", "the"] })(flatMemory)
const notes = (note: Option.Option<string>) => Option.getOrElse(note, () => "(no note)")

describe("knowledge kept per owner", () => {
  test("each owner's conversations are curated into their own knowledge, and a request is sent its conversation's owner's alone", async () => {
    const { fromAna, fromBruno, fromCarla, fromTask, ids, shared } = await Effect.runPromise(Effect.gen(function* () {
      const anas = yield* talk(ana, "My friend Ana Silva lives in Porto.")
      const brunos = yield* talk(bruno, "My friend Ana Silva lives in Lisbon.")
      yield* keepTurn(anas, 1)
      yield* keepTurn(brunos, 1)
      return {
        fromAna: yield* ask(ana, "Where does Ana Silva live?"),
        fromBruno: yield* ask(bruno, "Where does Ana Silva live?"),
        fromCarla: yield* ask(Owner.make("carla"), "Where does Ana Silva live?"),
        // A task's session, owned by its plugin, is its caller's person's.
        fromTask: yield* ask(ana, "Where does Ana Silva live?", anas),
        ids: (yield* Effect.flatMap(JournalStorage, (storage) => storage.list)).map((header) => header.id).filter((id) => id.startsWith("plugin.knowledge")),
        // The shared knowledge session is never an owner's.
        shared: yield* knowledgeJournal,
      }
    }).pipe(Effect.provide(Layer.mergeAll(words, scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(notes(fromAna)).toContain("Ana Silva lives in Porto.")
    expect(notes(fromAna)).not.toContain("Lisbon")
    expect(notes(fromBruno)).toContain("Ana Silva lives in Lisbon.")
    expect(notes(fromBruno)).not.toContain("Porto")
    expect(fromCarla).toEqual(Option.none())
    expect(notes(fromTask)).toContain("Ana Silva lives in Porto.")
    // Recall created no session for an owner who has none.
    expect<unknown>(ids).toEqual(["plugin.knowledge/ana", "plugin.knowledge/bruno"])
    expect(shared).toEqual([])
  })

  test("an owner's knowledge session is made once, by its id, whoever asks first", async () => {
    const made = await Effect.runPromise(Effect.gen(function* () {
      const twice = yield* Effect.all([ownedKnowledgeSession(ana), ownedKnowledgeSession(ana)], { concurrency: 2 })
      const listed = (yield* Effect.flatMap(JournalStorage, (storage) => storage.list)).map((header) => `${header.id} ${header.owner}`)
      return { twice, listed }
    }).pipe(Effect.provide(store()), Effect.orDie))
    expect<unknown>(made).toEqual({ twice: ["plugin.knowledge/ana", "plugin.knowledge/ana"], listed: ["plugin.knowledge/ana plugin.knowledge"] })
  })

  test("an owner's knowledge erased: recalled no more, gone from the store, and the other owner's as it was", async () => {
    const { erased, again, fromAna, fromBruno, stored } = await Effect.runPromise(Effect.gen(function* () {
      yield* keepTurn(yield* talk(ana, "My friend Ana Silva lives in Porto."), 1)
      yield* keepTurn(yield* talk(bruno, "My friend Ana Silva lives in Lisbon."), 1)
      const erased = yield* eraseKnowledgeOf(ana)
      const again = yield* eraseKnowledgeOf(ana)
      const storage = yield* JournalStorage
      const knowledge = yield* Effect.forEach(yield* storage.list, (header) => storage.read(header.id), { concurrency: 1 })
      return { erased, again, fromAna: yield* ask(ana, "Where does Ana Silva live?"), fromBruno: yield* ask(bruno, "Where does Ana Silva live?"), stored: JSON.stringify(knowledge.filter((one) => one.header.id.startsWith("plugin.knowledge"))) }
    }).pipe(Effect.provide(Layer.mergeAll(words, scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect([erased, again]).toEqual([true, false])
    expect(fromAna).toEqual(Option.none())
    expect(notes(fromBruno)).toContain("Lisbon")
    expect(stored).not.toContain("Porto")
  })

  test("a source erased: what it said is recalled no more and stored nowhere, and the memory it ended stands again", async () => {
    const { done, before, after, standingAfter, journal } = await Effect.runPromise(Effect.gen(function* () {
      const anas = yield* talk(ana, "My friend Ana Silva lives in Porto.", "And she moved to Braga last month.")
      yield* keepTurn(anas, 1)
      yield* keepTurn(anas, 2)
      const before = yield* ask(ana, "Where does Ana Silva live?")
      const session = yield* ownedKnowledgeSession(ana)
      const second = knowledgeOf(yield* ownedKnowledgeJournal(ana)).sources.filter((one) => one.source.from?.turn === 2).map((one) => one.source.id)
      const done = yield* eraseSources(session, second)
      const events = yield* ownedKnowledgeJournal(ana)
      return { done, before, after: yield* ask(ana, "Where does Ana Silva live?"), standingAfter: standing(knowledgeOf(events)).map((one) => one.text), journal: JSON.stringify(events) }
    }).pipe(Effect.provide(Layer.mergeAll(words, scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(notes(before)).toContain("Ana Silva lives in Braga.")
    // The source, the entity it named (Braga), its memory, the end of the memory it replaced, and its curation.
    expect<unknown>(done).toEqual({ sources: ["s2"], records: 5 })
    expect(standingAfter).toEqual(["Ana Silva lives in Porto."])
    expect(notes(after)).toContain("Ana Silva lives in Porto.")
    expect(notes(after)).not.toContain("Braga")
    expect(journal).not.toContain("Braga")
  })

  test("the first of three turns erased: its words are gone from the later turns' sources too, which kept them as context", async () => {
    const { standingAfter, journal, contexts } = await Effect.runPromise(Effect.gen(function* () {
      const anas = yield* talk(ana, "My friend Ana Silva lives in Porto.", "And she moved to Braga last month.", "Ana Silva has a parrot called Pip.")
      for (const turn of [1, 2, 3]) yield* keepTurn(anas, turn)
      const before = knowledgeOf(yield* ownedKnowledgeJournal(ana)).sources.map((one) => one.source.context ?? "")
      yield* eraseSources(yield* ownedKnowledgeSession(ana), [SourceId.make("s1")])
      const events = yield* ownedKnowledgeJournal(ana)
      return { standingAfter: standing(knowledgeOf(events)).map((one) => one.text), journal: JSON.stringify(events), contexts: before.map((text) => text.includes("Porto")) }
    }).pipe(Effect.provide(Layer.mergeAll(words, scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    // The second and third turns' sources held the first turn as their context.
    expect(contexts).toEqual([false, true, true])
    expect(standingAfter).toEqual(["Ana Silva lives in Braga.", "Ana Silva has parrot Pip."])
    expect(journal).not.toContain("Porto")
  })

  test("an owner's knowledge session erased while a turn of it is open in the same process: the next curation opens a turn of the session made again", async () => {
    const outcome = await Effect.runPromise(Effect.gen(function* () {
      const all = yield* Sessions
      const session = yield* ownedKnowledgeSession(ana)
      const opened = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const holding = yield* Effect.forkChild(all.turn(session, () => Effect.andThen(Deferred.succeed(opened, undefined), Deferred.await(release))))
      yield* Deferred.await(opened)
      yield* eraseKnowledgeOf(ana)
      yield* Deferred.succeed(release, undefined)
      // The turn's end cannot be stored in a session that is gone: its close fails as the store does.
      const closed = yield* Fiber.await(holding)
      const kept = yield* keepTurn(yield* talk(ana, "My friend Ana Silva lives in Porto."), 1)
      return { closed: Exit.isFailure(closed), kept: Option.map(kept, (one) => one._tag), standing: standing(knowledgeOf(yield* ownedKnowledgeJournal(ana))).map((one) => one.text) }
    }).pipe(Effect.provide(Layer.mergeAll(scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(outcome).toEqual({ closed: true, kept: Option.some("Curated"), standing: ["Ana Silva lives in Porto."] })
  })

  test("type-level: withOwnedKnowledge needs Sessions beside the memory it wraps; erasure needs JournalErasure, and with vectors VectorSpaces", () => {
    type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
    type Needs<L> = L extends Layer.Layer<infer _A, infer _E, infer R> ? R : never
    const wrapped = withOwnedKnowledge()(Layer.succeed(Memory, Memory.of({ context: () => Effect.succeed([]) })))
    const needs: Same<Needs<typeof wrapped>, Sessions> = true
    const owner: Same<Effect.Services<ReturnType<typeof eraseKnowledgeOf>>, JournalErasure> = true
    const withVectors: Same<Effect.Services<ReturnType<typeof eraseOwnedSources>>, Sessions | JournalErasure | VectorSpaces> = true
    const made: Same<Effect.Services<ReturnType<typeof ownedKnowledgeSession>>, JournalStorage> = true
    expect([needs, owner, withVectors, made]).toEqual([true, true, true, true])
  })

  test("a source erased while its curator is asked: the curation stores nothing more, not even its failure, and says why", async () => {
    const { outcome, journal } = await Effect.runPromise(Effect.gen(function* () {
      const asked = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const curator = scripted((job) => (job.purpose === "extract" ? Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(release)) : Effect.void))
      return yield* Effect.gen(function* () {
        const anas = yield* talk(ana, "My friend Ana Silva lives in Porto.")
        const curating = yield* Effect.forkChild(keepTurn(anas, 1))
        yield* Deferred.await(asked)
        yield* eraseSources(yield* ownedKnowledgeSession(ana), [SourceId.make("s1")])
        yield* Deferred.succeed(release, undefined)
        const outcome = yield* Fiber.join(curating)
        return { outcome, journal: JSON.stringify(yield* ownedKnowledgeJournal(ana)) }
      }).pipe(Effect.provide(curator))
    }).pipe(Effect.provide(store()), Effect.orDie))
    expect(Option.map(outcome, (one) => (one._tag === "Failed" ? one.reason : one._tag))).toEqual(Option.some(NOT_CURATED.erased))
    expect(journal).not.toContain("Porto")
    expect(journal).not.toContain("plugin.knowledge.memory")
    expect(journal).not.toContain("plugin.knowledge.failed")
  })

  test("an owner erased while a curator is asked: the curation fails as the store does, and the session is not made again", async () => {
    const { exit, ids } = await Effect.runPromise(Effect.gen(function* () {
      const asked = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const curator = scripted((job) => (job.purpose === "extract" ? Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(release)) : Effect.void))
      return yield* Effect.gen(function* () {
        const anas = yield* talk(ana, "My friend Ana Silva lives in Porto.")
        const curating = yield* Effect.forkChild(keepTurn(anas, 1))
        yield* Deferred.await(asked)
        yield* eraseKnowledgeOf(ana)
        yield* Deferred.succeed(release, undefined)
        const exit = yield* Fiber.await(curating)
        const ids = (yield* Effect.flatMap(JournalStorage, (storage) => storage.list)).map((header) => header.id)
        return { exit, ids }
      }).pipe(Effect.provide(curator))
    }).pipe(Effect.provide(store()), Effect.orDie))
    expect(Exit.isFailure(exit)).toBe(true)
    expect(ids.some((id) => id.startsWith("plugin.knowledge"))).toBe(false)
  })
})

describe("knowledge kept per owner, found by meaning", () => {
  const embedder = recordedEmbedder({
    model: "owners-model",
    vectors: {
      query: { "Who keeps a bird?": [1, 0] },
      passage: { "Ana Silva has parrot Pip.": [0.9, 0.1], "Bruno Reis has a cat.": [0.1, 0.9] },
    },
  })
  const meaning = withOwnedKnowledgeByMeaning({ limit: 1, walk: 0 })(flatMemory)

  test("each owner's vectors are kept in a space of their own, searched for their requests alone, and dropped with them", async () => {
    const key = (text: string) => Result.getOrThrow(meaningKey("owners-model", text))
    const result = await Effect.runPromise(Effect.gen(function* () {
      yield* keepTurn(yield* talk(ana, "Ana Silva has a parrot called Pip."), 1)
      yield* keepTurn(yield* talk(bruno, "Bruno Reis has a cat."), 1)
      const fromAna = yield* ask(ana, "Who keeps a bird?")
      const fromBruno = yield* ask(bruno, "Who keeps a bird?")
      const spaces = yield* VectorSpaces
      const anas = spaces.space(SpaceName.make(ownedKnowledgeId(ana)))
      const brunos = spaces.space(SpaceName.make(ownedKnowledgeId(bruno)))
      const held = { ana: yield* anas.has([key("Ana Silva has parrot Pip."), key("Bruno Reis has a cat.")]), bruno: yield* brunos.has([key("Ana Silva has parrot Pip."), key("Bruno Reis has a cat.")]) }
      // Erasing an owner: their knowledge session, and their space.
      yield* eraseKnowledgeOf(ana)
      yield* spaces.drop(SpaceName.make(ownedKnowledgeId(ana)))
      const left = { found: yield* anas.search([1, 0], { limit: 10 }), brunos: yield* brunos.search([1, 0], { limit: 10 }) }
      return { fromAna, fromBruno, held, left }
    }).pipe(Effect.provide(Layer.mergeAll(meaning, scripted()).pipe(Layer.provideMerge(Layer.mergeAll(embedder, inMemoryVectorSpaces())), Layer.provideMerge(store()))), Effect.orDie))
    expect(notes(result.fromAna)).toContain("Ana Silva has parrot Pip.")
    // Bruno's request ranks among Bruno's memories alone: the parrot is nearer the question, and is not his.
    expect(notes(result.fromBruno)).toContain("Bruno Reis has a cat.")
    expect(notes(result.fromBruno)).not.toContain("parrot")
    expect<unknown>(result.held).toEqual({ ana: [key("Ana Silva has parrot Pip.")], bruno: [key("Bruno Reis has a cat.")] })
    expect(result.left.found).toEqual([])
    expect(result.left.brunos.map((one) => one.key)).toEqual([key("Bruno Reis has a cat.")])
  })

  test("a source erased with its vectors: no vector of its sentence is kept, and the next request embeds what stands again", async () => {
    const key = (text: string) => Result.getOrThrow(meaningKey("owners-model", text))
    const keys = [key("Ana Silva has parrot Pip."), key("Bruno Reis has a cat.")]
    const result = await Effect.runPromise(Effect.gen(function* () {
      const anas = yield* talk(ana, "Ana Silva has a parrot called Pip.", "Bruno Reis has a cat.")
      yield* keepTurn(anas, 1)
      yield* keepTurn(anas, 2)
      yield* ask(ana, "Who keeps a bird?")
      const space = (yield* VectorSpaces).space(SpaceName.make(ownedKnowledgeId(ana)))
      const before = yield* space.has(keys)
      const done = yield* eraseOwnedSources(ana, [SourceId.make("s1")])
      const erased = { has: yield* space.has(keys), found: yield* space.search([1, 0], { limit: 10 }) }
      const asked = yield* ask(ana, "Who keeps a bird?")
      const after = yield* space.has(keys)
      return { before, done: done.sources, erased, asked, after }
    }).pipe(Effect.provide(Layer.mergeAll(meaning, scripted()).pipe(Layer.provideMerge(Layer.mergeAll(embedder, inMemoryVectorSpaces())), Layer.provideMerge(store()))), Effect.orDie))
    expect<unknown>(result.before).toEqual(keys)
    expect<unknown>(result.done).toEqual(["s1"])
    expect(result.erased).toEqual({ has: [], found: [] })
    expect(notes(result.asked)).toContain("Bruno Reis has a cat.")
    expect(notes(result.asked)).not.toContain("parrot")
    expect<unknown>(result.after).toEqual([key("Bruno Reis has a cat.")])
  })

  test("type-level: withOwnedKnowledgeByMeaning needs Sessions, an Embedder and VectorSpaces", () => {
    type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
    type Needs<L> = L extends Layer.Layer<infer _A, infer _E, infer R> ? R : never
    const wrapped = withOwnedKnowledgeByMeaning()(Layer.succeed(Memory, Memory.of({ context: () => Effect.succeed([]) })))
    const needs: Same<Needs<typeof wrapped>, Sessions | Embedder | VectorSpaces> = true
    expect(needs).toBe(true)
  })
})
