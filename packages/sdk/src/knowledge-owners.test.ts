import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Layer, Option, Ref, Result } from "effect"
import type { Prompt } from "effect/ai"
import { assistantMessage, JournalStorage, kernel, Owner, Sessions, TurnNumber, userMessage } from "@xandreed/core"
import type { SessionId } from "@xandreed/core"
import {
  conversationOwner, curate, Curator, Embedder, erasableInProcessJournal, eraseKnowledgeOf, eraseOwnedKnowledge, eraseOwnedSources, eraseSources, flatMemory, inMemoryVectorSpaces,
  JournalErasure, KNOWLEDGE_OWNER, KNOWLEDGE_SESSION, knowledgeJournal, knowledgeOf, knowledgeSession, meaningKey, Memory, NOT_CURATED, ownedJournal, ownedKnowledgeId,
  ownedKnowledgeJournal, ownedKnowledgeSession, OwnerId, recordedEmbedder, sessions, SourceId, SpaceName, standing, turnSource, turnsOf, VectorSpaces, withOwnedKnowledge,
  withOwnedKnowledgeByMeaning,
} from "./index.js"
import type { CurationFailed, CurationJob, CurationOutcome } from "./index.js"

/*
 * Knowledge kept per owner (ADR 0046), as a host that serves many people from one store keeps it: each person's
 * conversations curated into their own knowledge session, each request recalled from the conversation's owner's
 * knowledge alone, by words and by meaning (ADR 0047), and each person's knowledge, or one source of it, erased.
 */

const ownerA = OwnerId.make("owner-a")
const ownerB = OwnerId.make("owner-b")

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
  ["moved to Braga", reply([["a", "Braga", "place"]], { text: "Person A lives in Braga.", about: ["n2", "a"], quote: "she moved to Braga last month", ends: ["m1"] })],
  ["lives in Porto", reply([["a", "Person A", "person"], ["b", "Porto", "place"]], { text: "Person A lives in Porto.", about: ["a", "b"], quote: "Person A lives in Porto" })],
  ["lives in Lisbon", reply([["a", "Person A", "person"], ["b", "Lisbon", "place"]], { text: "Person A lives in Lisbon.", about: ["a", "b"], quote: "Person A lives in Lisbon" })],
  ["parrot called Pip", reply([["a", "Person A", "person"]], { text: "Person A has parrot Pip.", about: ["a"], quote: "Person A has a parrot called Pip" })],
  ["has a cat", reply([["a", "Person B", "person"]], { text: "Person B has a cat.", about: ["a"], quote: "Person B has a cat" })],
]

/** The turn a curation prompt is about: what its `<this-turn>` frame holds. */
const turnOf = (prompt: string) => prompt.slice(prompt.indexOf("<this-turn>"), prompt.indexOf("</this-turn>"))

/** The host's curator, scripted by what the turn says; a review answers the proposal unchanged. */
const scripted = (before: (job: CurationJob) => Effect.Effect<void> = () => Effect.void) => Layer.succeed(Curator, Curator.of({
  curate: ({ prompt, job }): Effect.Effect<string, CurationFailed> => Effect.as(before(job), REPLIES.find(([said]) => turnOf(prompt).includes(said))?.[1] ?? "{}"),
}))

/** A curator whose first extraction waits for `release` once it said it was asked; every other call answers at once. */
const heldOnce = Effect.gen(function* () {
  const asked = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  const calls = yield* Ref.make(0)
  const curator = scripted((job) => job.purpose === "extract"
    ? Effect.flatMap(Ref.getAndUpdate(calls, (n) => n + 1), (n) => (n === 0 ? Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(release)) : Effect.void))
    : Effect.void)
  return { asked, release, curator }
})

/** A store kept in the process, that can erase, under the session plugin. */
const store = () => sessions().pipe(Layer.provideMerge(erasableInProcessJournal()), Layer.provideMerge(kernel()))

const NOON = Date.parse("2026-11-20T12:00:00Z")

/** A conversation of the owner's, a turn for each message. */
const talk = (owner: string, ...messages: ReadonlyArray<string>) => Effect.gen(function* () {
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

/**
 * What memory gives a new conversation of the owner's, one turn, the message its question: the note, or none. Under
 * `parent`, the conversation is a child of that session, owned by `child` (a task's plugin, unless said).
 */
const ask = (owner: string, question: string, parent?: SessionId, child = "plugin.tasks") => Effect.gen(function* () {
  const all = yield* Sessions
  const id = yield* all.create(parent === undefined ? { owner } : { owner: child, parent })
  const context = yield* all.turn(id, (session) => Effect.andThen(session.append(userMessage(question)), Effect.flatMap(Memory, (wrapped) => wrapped.context(session))))
  return Option.fromNullishOr(context.map(promptText).find((text) => text.includes("<known-memories>")))
})

const words = withOwnedKnowledge({ speaker: ["i", "me", "my"], stopWords: ["where", "does", "do", "in", "is", "the"] })(flatMemory)
const notes = (note: Option.Option<string>) => Option.getOrElse(note, () => "(no note)")
const owned = (owner: OwnerId) => ownedKnowledgeId(owner)
const sourceOfTurn = (events: Parameters<typeof knowledgeOf>[0], turn: number) =>
  knowledgeOf(events).sources.filter((one) => one.source.from?.turn === turn).map((one) => one.source.id)

describe("knowledge kept per owner", () => {
  test("each owner's conversations are curated into their own knowledge, and a request is sent its conversation's owner's alone", async () => {
    const { fromA, fromB, fromC, fromTask, ids, shared } = await Effect.runPromise(Effect.gen(function* () {
      const as = yield* talk(ownerA, "My friend Person A lives in Porto.")
      const bs = yield* talk(ownerB, "My friend Person A lives in Lisbon.")
      yield* keepTurn(as, 1)
      yield* keepTurn(bs, 1)
      return {
        fromA: yield* ask(ownerA, "Where does Person A live?"),
        fromB: yield* ask(ownerB, "Where does Person A live?"),
        fromC: yield* ask("owner-c", "Where does Person A live?"),
        // A task's session, owned by its plugin, is its caller's person's.
        fromTask: yield* ask(ownerA, "Where does Person A live?", as),
        ids: (yield* Effect.flatMap(JournalStorage, (storage) => storage.list)).map((header) => header.id).filter((id) => id.startsWith("plugin.knowledge")),
        // The shared knowledge session is never an owner's.
        shared: yield* knowledgeJournal,
      }
    }).pipe(Effect.provide(Layer.mergeAll(words, scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(notes(fromA)).toContain("Person A lives in Porto.")
    expect(notes(fromA)).not.toContain("Lisbon")
    expect(notes(fromB)).toContain("Person A lives in Lisbon.")
    expect(notes(fromB)).not.toContain("Porto")
    expect(fromC).toEqual(Option.none())
    expect(notes(fromTask)).toContain("Person A lives in Porto.")
    // Recall created no session for an owner who has none.
    expect<unknown>([...ids].sort()).toEqual([owned(ownerA), owned(ownerB)].sort())
    expect(shared).toEqual([])
  })

  test("an owner's knowledge session is made once, by its id, whoever asks first", async () => {
    const made = await Effect.runPromise(Effect.gen(function* () {
      const twice = yield* Effect.all([ownedKnowledgeSession(ownerA), ownedKnowledgeSession(ownerA)], { concurrency: 2 })
      const listed = (yield* Effect.flatMap(JournalStorage, (storage) => storage.list)).map((header) => `${header.id} ${header.owner}`)
      return { twice, listed }
    }).pipe(Effect.provide(store()), Effect.orDie))
    expect<unknown>(made).toEqual({ twice: [owned(ownerA), owned(ownerA)], listed: [`${owned(ownerA)} ${KNOWLEDGE_OWNER}`] })
  })

  test("the shared knowledge session is the one at its own id: a session a host made under the knowledge's owner is never taken for it", async () => {
    const { shared, journal, id } = await Effect.runPromise(Effect.gen(function* () {
      const all = yield* Sessions
      // A tenant's session that happens to bear the knowledge's owner, holding a curated source.
      const stray = yield* all.create({ owner: KNOWLEDGE_OWNER })
      yield* curate(stray, { said: [{ by: "user", text: "My friend Person A lives in Porto." }], at: NOON })
      return { shared: yield* knowledgeJournal, journal: (yield* all.read(stray)).events.length, id: yield* knowledgeSession }
    }).pipe(Effect.provide(Layer.mergeAll(scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(journal).toBeGreaterThan(0)
    expect(shared).toEqual([])
    expect<unknown>(id).toBe(KNOWLEDGE_SESSION)
  })

  test("an owner's knowledge session cannot be branched: a copy would outlive its erasure", async () => {
    const forked = await Effect.runPromise(Effect.gen(function* () {
      yield* keepTurn(yield* talk(ownerA, "My friend Person A lives in Porto."), 1)
      return yield* Effect.result(Effect.flatMap(Sessions, (all) => all.fork(owned(ownerA))))
    }).pipe(Effect.provide(Layer.mergeAll(scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(forked._tag === "Failure" && forked.failure._tag === "SessionRefused" ? forked.failure.reason : forked._tag).toBe("Unbranchable")
  })

  test("a conversation of another person under an owner's: neither one's knowledge is recalled for it", async () => {
    const { fromOther, fromTask } = await Effect.runPromise(Effect.gen(function* () {
      const as = yield* talk(ownerA, "My friend Person A lives in Porto.")
      yield* keepTurn(as, 1)
      return { fromOther: yield* ask(ownerA, "Where does Person A live?", as, ownerB), fromTask: yield* ask(ownerA, "Where does Person A live?", as) }
    }).pipe(Effect.provide(Layer.mergeAll(words, scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(fromOther).toEqual(Option.none())
    expect(notes(fromTask)).toContain("Porto")
  })

  test("a feed never serves an owner's knowledge session, even to a host that names the knowledge's owner", async () => {
    const fed = await Effect.runPromise(Effect.gen(function* () {
      yield* keepTurn(yield* talk(ownerA, "My friend Person A lives in Porto."), 1)
      return yield* Effect.result(ownedJournal(owned(ownerA), Owner.make(KNOWLEDGE_OWNER)))
    }).pipe(Effect.provide(Layer.mergeAll(scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(fed._tag === "Failure" && fed.failure._tag === "FeedRefused" ? fed.failure.reason : fed._tag).toBe("NotOwner")
  })

  test("an owner's knowledge erased: recalled no more, no word of it left in the store, and the other owner's as it was", async () => {
    const { erased, again, fromA, fromB, stored } = await Effect.runPromise(Effect.gen(function* () {
      yield* keepTurn(yield* talk(ownerA, "My friend Person A lives in Porto."), 1)
      yield* keepTurn(yield* talk(ownerB, "My friend Person A lives in Lisbon."), 1)
      const erased = yield* eraseKnowledgeOf(ownerA)
      const again = yield* eraseKnowledgeOf(ownerA)
      const storage = yield* JournalStorage
      const knowledge = yield* Effect.forEach(yield* storage.list, (header) => storage.read(header.id), { concurrency: 1 })
      return { erased, again, fromA: yield* ask(ownerA, "Where does Person A live?"), fromB: yield* ask(ownerB, "Where does Person A live?"), stored: JSON.stringify(knowledge.filter((one) => one.header.id.startsWith("plugin.knowledge"))) }
    }).pipe(Effect.provide(Layer.mergeAll(words, scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    // The session stays, its records stubs: a second erasure finds it, and erases nothing more.
    expect([erased, again]).toEqual([true, true])
    expect(fromA).toEqual(Option.none())
    expect(notes(fromB)).toContain("Lisbon")
    expect(stored).not.toContain("Porto")
  })

  test("a source erased: what it said is recalled no more and stored nowhere, and the memory it ended stands again", async () => {
    const { done, before, after, standingAfter, journal } = await Effect.runPromise(Effect.gen(function* () {
      const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "And she moved to Braga last month.")
      yield* keepTurn(as, 1)
      yield* keepTurn(as, 2)
      const before = yield* ask(ownerA, "Where does Person A live?")
      const session = yield* ownedKnowledgeSession(ownerA)
      const done = yield* eraseSources(session, sourceOfTurn(yield* ownedKnowledgeJournal(ownerA), 2))
      const events = yield* ownedKnowledgeJournal(ownerA)
      return { done, before, after: yield* ask(ownerA, "Where does Person A live?"), standingAfter: standing(knowledgeOf(events)).map((one) => one.text), journal: JSON.stringify(events) }
    }).pipe(Effect.provide(Layer.mergeAll(words, scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(notes(before)).toContain("Person A lives in Braga.")
    // The source, the entity it named (Braga), its memory, the end of the memory it replaced, and its curation.
    expect<unknown>(done).toEqual({ sources: ["s2"], records: 5 })
    expect(standingAfter).toEqual(["Person A lives in Porto."])
    expect(notes(after)).toContain("Person A lives in Porto.")
    expect(notes(after)).not.toContain("Braga")
    expect(journal).not.toContain("Braga")
  })

  test("the first of three turns erased: its words are gone from the later turns' sources too, which kept them as context", async () => {
    const { standingAfter, journal, contexts } = await Effect.runPromise(Effect.gen(function* () {
      const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "And she moved to Braga last month.", "Person A has a parrot called Pip.")
      for (const turn of [1, 2, 3]) yield* keepTurn(as, turn)
      const before = knowledgeOf(yield* ownedKnowledgeJournal(ownerA)).sources.map((one) => one.source.context ?? "")
      yield* eraseSources(yield* ownedKnowledgeSession(ownerA), [SourceId.make("s1")])
      const events = yield* ownedKnowledgeJournal(ownerA)
      return { standingAfter: standing(knowledgeOf(events)).map((one) => one.text), journal: JSON.stringify(events), contexts: before.map((text) => text.includes("Porto")) }
    }).pipe(Effect.provide(Layer.mergeAll(words, scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    // The second and third turns' sources held the first turn as their context.
    expect(contexts).toEqual([false, true, true])
    expect(standingAfter).toEqual(["Person A lives in Braga.", "Person A has parrot Pip."])
    expect(journal).not.toContain("Porto")
  })

  test("turns curated out of order, the first erased: the second's context loses it though it was stored first, and a later turn is stored without it", async () => {
    const journal = await Effect.runPromise(Effect.gen(function* () {
      const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "And she moved to Braga last month.", "Person A has a parrot called Pip.")
      yield* keepTurn(as, 2)
      yield* keepTurn(as, 1)
      yield* eraseSources(yield* ownedKnowledgeSession(ownerA), sourceOfTurn(yield* ownedKnowledgeJournal(ownerA), 1))
      // The host reads turn 3 from the conversation, whose context still holds turn 1: it is stored without it.
      yield* keepTurn(as, 3)
      return JSON.stringify(yield* ownedKnowledgeJournal(ownerA))
    }).pipe(Effect.provide(Layer.mergeAll(scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(journal).toContain("Pip")
    expect(journal).not.toContain("Porto")
  })

  test("an owner erased while a turn of their knowledge is open: the erasure waits for the turn, then the next curation goes on in the session", async () => {
    const outcome = await Effect.runPromise(Effect.gen(function* () {
      const all = yield* Sessions
      yield* keepTurn(yield* talk(ownerA, "My friend Person A lives in Porto."), 1)
      const session = yield* ownedKnowledgeSession(ownerA)
      const opened = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const holding = yield* Effect.forkChild(all.turn(session, () => Effect.andThen(Deferred.succeed(opened, undefined), Deferred.await(release))))
      yield* Deferred.await(opened)
      const erasing = yield* Effect.forkChild(eraseKnowledgeOf(ownerA))
      yield* Deferred.succeed(release, undefined)
      const closed = yield* Fiber.await(holding)
      const erased = yield* Fiber.join(erasing)
      const kept = yield* keepTurn(yield* talk(ownerA, "Person A has a parrot called Pip."), 1)
      const events = yield* ownedKnowledgeJournal(ownerA)
      return { closed: Exit.isSuccess(closed), erased, kept: Option.map(kept, (one) => one._tag), standing: standing(knowledgeOf(events)).map((one) => one.text), porto: JSON.stringify(events).includes("Porto") }
    }).pipe(Effect.provide(Layer.mergeAll(scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(outcome).toEqual({ closed: true, erased: true, kept: Option.some("Curated"), standing: ["Person A has parrot Pip."], porto: false })
  })

  test("type-level: withOwnedKnowledge needs Sessions beside the memory it wraps; erasure needs Sessions and JournalErasure, and with vectors VectorSpaces", () => {
    type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
    type Needs<L> = L extends Layer.Layer<infer _A, infer _E, infer R> ? R : never
    const wrapped = withOwnedKnowledge()(Layer.succeed(Memory, Memory.of({ context: () => Effect.succeed([]) })))
    const needs: Same<Needs<typeof wrapped>, Sessions> = true
    const owner: Same<Effect.Services<ReturnType<typeof eraseKnowledgeOf>>, Sessions | JournalErasure> = true
    const withVectors: Same<Effect.Services<ReturnType<typeof eraseOwnedSources>>, Sessions | JournalErasure | VectorSpaces> = true
    const made: Same<Effect.Services<ReturnType<typeof ownedKnowledgeSession>>, JournalStorage> = true
    const shared: Same<Effect.Services<typeof knowledgeSession>, JournalStorage> = true
    expect([needs, owner, withVectors, made, shared]).toEqual([true, true, true, true, true])
  })

  test("a source erased while its curator is asked: the curation stores nothing more, not even its failure, and says why", async () => {
    const { outcome, journal } = await Effect.runPromise(Effect.gen(function* () {
      const { asked, release, curator } = yield* heldOnce
      return yield* Effect.gen(function* () {
        const as = yield* talk(ownerA, "My friend Person A lives in Porto.")
        const curating = yield* Effect.forkChild(keepTurn(as, 1))
        yield* Deferred.await(asked)
        yield* eraseSources(yield* ownedKnowledgeSession(ownerA), [SourceId.make("s1")])
        yield* Deferred.succeed(release, undefined)
        const outcome = yield* Fiber.join(curating)
        return { outcome, journal: JSON.stringify(yield* ownedKnowledgeJournal(ownerA)) }
      }).pipe(Effect.provide(curator))
    }).pipe(Effect.provide(store()), Effect.orDie))
    expect(Option.map(outcome, (one) => (one._tag === "Failed" ? one.reason : one._tag))).toEqual(Option.some(NOT_CURATED.erased))
    expect(journal).not.toContain("Porto")
    expect(journal).not.toContain("plugin.knowledge.memory")
    expect(journal).not.toContain("plugin.knowledge.failed")
  })

  test("an owner erased while a curator is asked, then spoken to again: the curation asked before stores nothing, and the new source is curated alone", async () => {
    const { outcome, journal, kept } = await Effect.runPromise(Effect.gen(function* () {
      const { asked, release, curator } = yield* heldOnce
      return yield* Effect.gen(function* () {
        const curating = yield* Effect.forkChild(keepTurn(yield* talk(ownerA, "My friend Person A lives in Porto."), 1))
        yield* Deferred.await(asked)
        yield* eraseKnowledgeOf(ownerA)
        // The owner speaks again before the curator answers: a new source, under an id no erased one had.
        const kept = yield* keepTurn(yield* talk(ownerA, "Person A has a parrot called Pip."), 1)
        yield* Deferred.succeed(release, undefined)
        const outcome = yield* Fiber.join(curating)
        return { outcome, kept: Option.map(kept, (one) => `${one._tag} ${one.source.id}`), journal: JSON.stringify(yield* ownedKnowledgeJournal(ownerA)) }
      }).pipe(Effect.provide(curator))
    }).pipe(Effect.provide(store()), Effect.orDie))
    expect(Option.map(outcome, (one) => (one._tag === "Failed" ? one.reason : one._tag))).toEqual(Option.some(NOT_CURATED.erased))
    expect(kept).toEqual(Option.some("Curated s2"))
    expect(journal).toContain("Pip")
    expect(journal).not.toContain("Porto")
  })
})

describe("knowledge kept per owner, found by meaning", () => {
  const recorded = recordedEmbedder({
    model: "owners-model",
    vectors: {
      query: { "Who keeps a bird?": [1, 0] },
      passage: { "Person A has parrot Pip.": [0.9, 0.1], "Person B has a cat.": [0.1, 0.9] },
    },
  })
  const meaning = withOwnedKnowledgeByMeaning({ limit: 1, walk: 0 })(flatMemory)
  const key = (text: string) => Result.getOrThrow(meaningKey("owners-model", text))
  const spaceNow = (owner: OwnerId) => Effect.flatMap(VectorSpaces, (spaces) => {
    const name = SpaceName.make(owned(owner))
    return Effect.map(Effect.orDie(spaces.generation(name)), (at) => spaces.space(name, at))
  })

  test("each owner's vectors are kept in a space of their own, searched for their requests alone, and dropped with them", async () => {
    const result = await Effect.runPromise(Effect.gen(function* () {
      yield* keepTurn(yield* talk(ownerA, "Person A has a parrot called Pip."), 1)
      yield* keepTurn(yield* talk(ownerB, "Person B has a cat."), 1)
      const fromA = yield* ask(ownerA, "Who keeps a bird?")
      const fromB = yield* ask(ownerB, "Who keeps a bird?")
      const as = yield* spaceNow(ownerA)
      const bs = yield* spaceNow(ownerB)
      const held = { a: yield* as.has([key("Person A has parrot Pip."), key("Person B has a cat.")]), b: yield* bs.has([key("Person A has parrot Pip."), key("Person B has a cat.")]) }
      // Erasing an owner: their knowledge session, and their space.
      yield* eraseOwnedKnowledge(ownerA)
      const left = { found: yield* (yield* spaceNow(ownerA)).search([1, 0], { limit: 10 }), bs: yield* bs.search([1, 0], { limit: 10 }) }
      return { fromA, fromB, held, left }
    }).pipe(Effect.provide(Layer.mergeAll(meaning, scripted()).pipe(Layer.provideMerge(Layer.mergeAll(recorded, inMemoryVectorSpaces())), Layer.provideMerge(store()))), Effect.orDie))
    expect(notes(result.fromA)).toContain("Person A has parrot Pip.")
    // owner-b's request ranks among owner-b's memories alone: the parrot is nearer the question, and is not theirs.
    expect(notes(result.fromB)).toContain("Person B has a cat.")
    expect(notes(result.fromB)).not.toContain("parrot")
    expect<unknown>(result.held).toEqual({ a: [key("Person A has parrot Pip.")], b: [key("Person B has a cat.")] })
    expect(result.left.found).toEqual([])
    expect(result.left.bs.map((one) => one.key)).toEqual([key("Person B has a cat.")])
  })

  test("a source erased with its vectors: no vector of its sentence is kept, and the next request embeds what stands again", async () => {
    const keys = [key("Person A has parrot Pip."), key("Person B has a cat.")]
    const result = await Effect.runPromise(Effect.gen(function* () {
      const as = yield* talk(ownerA, "Person A has a parrot called Pip.", "Person B has a cat.")
      yield* keepTurn(as, 1)
      yield* keepTurn(as, 2)
      yield* ask(ownerA, "Who keeps a bird?")
      const before = yield* (yield* spaceNow(ownerA)).has(keys)
      const done = yield* eraseOwnedSources(ownerA, [SourceId.make("s1")])
      const space = yield* spaceNow(ownerA)
      const erased = { has: yield* space.has(keys), found: yield* space.search([1, 0], { limit: 10 }) }
      const asked = yield* ask(ownerA, "Who keeps a bird?")
      const after = yield* space.has(keys)
      return { before, done: done.sources, erased, asked, after }
    }).pipe(Effect.provide(Layer.mergeAll(meaning, scripted()).pipe(Layer.provideMerge(Layer.mergeAll(recorded, inMemoryVectorSpaces())), Layer.provideMerge(store()))), Effect.orDie))
    expect<unknown>(result.before).toEqual(keys)
    expect<unknown>(result.done).toEqual(["s1"])
    expect(result.erased).toEqual({ has: [], found: [] })
    expect(notes(result.asked)).toContain("Person B has a cat.")
    expect(notes(result.asked)).not.toContain("parrot")
    expect<unknown>(result.after).toEqual([key("Person B has a cat.")])
  })

  test("an owner erased while a request embeds their memories: the vectors it made are not put back, and it recalls nothing", async () => {
    const result = await Effect.runPromise(Effect.gen(function* () {
      const embedding = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      // The embedder says when it is asked for passages, and answers once released.
      const held = Layer.effect(Embedder, Effect.map(Embedder, (inner) => Embedder.of({
        model: inner.model,
        embed: (texts, as) => as === "passage" ? Effect.andThen(Effect.andThen(Deferred.succeed(embedding, undefined), Deferred.await(release)), inner.embed(texts, as)) : inner.embed(texts, as),
      }))).pipe(Layer.provide(recorded))
      return yield* Effect.gen(function* () {
        yield* keepTurn(yield* talk(ownerA, "Person A has a parrot called Pip."), 1)
        const asking = yield* Effect.forkChild(ask(ownerA, "Who keeps a bird?"))
        yield* Deferred.await(embedding)
        yield* eraseOwnedKnowledge(ownerA)
        yield* Deferred.succeed(release, undefined)
        const note = yield* Fiber.join(asking)
        const kept = yield* (yield* spaceNow(ownerA)).has([key("Person A has parrot Pip.")])
        return { note, kept }
      }).pipe(Effect.provide(Layer.mergeAll(meaning, scripted()).pipe(Layer.provideMerge(Layer.mergeAll(held, inMemoryVectorSpaces())), Layer.provideMerge(store()))))
    }).pipe(Effect.orDie))
    expect(result.note).toEqual(Option.none())
    expect(result.kept).toEqual([])
  })

  test("type-level: withOwnedKnowledgeByMeaning needs Sessions, an Embedder and VectorSpaces", () => {
    type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
    type Needs<L> = L extends Layer.Layer<infer _A, infer _E, infer R> ? R : never
    const wrapped = withOwnedKnowledgeByMeaning()(Layer.succeed(Memory, Memory.of({ context: () => Effect.succeed([]) })))
    const needs: Same<Needs<typeof wrapped>, Sessions | Embedder | VectorSpaces> = true
    expect(needs).toBe(true)
  })
})
