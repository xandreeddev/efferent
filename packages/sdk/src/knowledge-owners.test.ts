import { describe, expect, test } from "bun:test"
import { Array as Arr, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Ref, Result, Schedule } from "effect"
import type { Prompt } from "effect/ai"
import { assistantMessage, Core, dataOf, JournalStorage, JournalStorageError, kernel, Owner, SessionId, SessionRefused, Sessions, stopOf, TurnNumber, userMessage } from "@xandreed/core"
import type { StoredEvent } from "@xandreed/core"
import {
  conversationOwner, curate, curateAgain, CurationFailed, Curator, Embedder, erasableInProcessJournal, eraseConversation, eraseKnowledgeOf, finishErasures, finishOwnedErasures, owedDrop, VectorsUnavailable, eraseOwnedConversation, eraseOwnedKnowledge,
  eraseOwnedSources, eraseSources, flatMemory, inMemoryVectorSpaces,
  JournalErasure, KNOWLEDGE_OWNER, KNOWLEDGE_SESSION, knowledgeJournal, knowledgeOf, knowledgeTombstoneEvent, knowledgeSession, meaningKey, Memory, NOT_CURATED, ownedJournal, ownedKnowledgeId,
  ownedKnowledgeJournal, ownedKnowledgeSession, OwnerId, recallOwnedKnowledgeByMeaning, recordedEmbedder, sessions, SourceId, SpaceName, standing, turnSource, turnsOf, VectorKey, VectorSpaces, visibleRecords, withOwnedKnowledge,
  Generation,
  withOwnedKnowledgeByMeaning,
} from "./index.js"
import type { CurationJob, CurationOutcome, SourceScreen } from "./index.js"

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

type ErasureShape = Context.Service.Shape<typeof JournalErasure>

/** The same store, its erasure changed by `wrap`. */
const storeOver = (wrap: (inner: ErasureShape) => Effect.Effect<ErasureShape>) => sessions().pipe(
  Layer.provideMerge(Layer.effectContext(Effect.gen(function* () {
    const storage = yield* JournalStorage
    const erasure = yield* wrap(yield* JournalErasure)
    return Context.make(JournalStorage, storage).pipe(Context.add(JournalErasure, erasure))
  })).pipe(Layer.provide(erasableInProcessJournal()))),
  Layer.provideMerge(kernel()),
)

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
    // The source, the entity it named (Braga), its memory, which holds the end of the memory it replaced (ADR 0049),
    // and its curation.
    expect<unknown>(done).toEqual({ sources: ["s2"], reset: [], records: 4 })
    expect(standingAfter).toEqual(["Person A lives in Porto."])
    expect(notes(after)).toContain("Person A lives in Porto.")
    expect(notes(after)).not.toContain("Braga")
    expect(journal).not.toContain("Braga")
  })

  test("the first of three turns erased: the later turns, curated with it in view, are reset, and curated again without it", async () => {
    const { reset, standingAfter, standingAgain, journal, contexts } = await Effect.runPromise(Effect.gen(function* () {
      const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "And she moved to Braga last month.", "Person A has a parrot called Pip.")
      for (const turn of [1, 2, 3]) yield* keepTurn(as, turn)
      const before = knowledgeOf(yield* ownedKnowledgeJournal(ownerA)).sources.map((one) => one.source.context ?? "")
      const session = yield* ownedKnowledgeSession(ownerA)
      const done = yield* eraseSources(session, [SourceId.make("s1")])
      const standingAfter = standing(knowledgeOf(yield* ownedKnowledgeJournal(ownerA))).map((one) => one.text)
      for (const id of done.reset) yield* curateAgain(session, id)
      const events = yield* ownedKnowledgeJournal(ownerA)
      return { reset: done.reset, standingAfter, standingAgain: standing(knowledgeOf(events)).map((one) => one.text), journal: JSON.stringify(events), contexts: before.map((text) => text.includes("Porto")) }
    }).pipe(Effect.provide(Layer.mergeAll(words, scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    // The second and third turns' sources held the first turn as their context.
    expect(contexts).toEqual([false, true, true])
    expect<unknown>(reset).toEqual(["s2", "s3"])
    expect(standingAfter).toEqual([])
    expect(standingAgain).toContain("Person A has parrot Pip.")
    expect(journal).not.toContain("Porto")
  })

  test("a later turn's curation that copied a name from the erased turn, seen only in its context, into a name of the user: the name goes, and the turn is curated again without it", async () => {
    // The curator of turn 2 reads "Ana Lima" in turn 1, its context, and keeps it as a name of the user.
    const echoing = Layer.succeed(Curator, Curator.of({
      curate: ({ prompt }): Effect.Effect<string, CurationFailed> => Effect.succeed(turnOf(prompt).includes("parrot called Pip")
        ? JSON.stringify({
          entities: [{ key: "a", name: "Person A", kind: "person" }],
          aliases: prompt.includes("Ana Lima") ? [{ id: "n1", alias: "Ana Lima" }] : [],
          memories: [{ kind: "fact", text: "Person A has parrot Pip.", about: ["a"], quote: "Person A has a parrot called Pip", by: "user", on: null, ends: [], why: null }],
          restates: [],
          forget: [],
        })
        : REPLIES.find(([said]) => turnOf(prompt).includes(said))?.[1] ?? "{}"),
    }))
    const { during, after, again, journal } = await Effect.runPromise(Effect.gen(function* () {
      const as = yield* talk(ownerA, "I am Ana Lima, and my friend Person A lives in Porto.", "Person A has a parrot called Pip.")
      yield* keepTurn(as, 1)
      yield* keepTurn(as, 2)
      const aliases = (events: ReadonlyArray<StoredEvent>) => knowledgeOf(events).entities[0]?.aliases ?? []
      const during = aliases(yield* ownedKnowledgeJournal(ownerA))
      const session = yield* ownedKnowledgeSession(ownerA)
      yield* eraseSources(session, [SourceId.make("s1")])
      const after = aliases(yield* ownedKnowledgeJournal(ownerA))
      const again = Option.map(yield* curateAgain(session, SourceId.make("s2")), (one) => one._tag)
      const events = yield* ownedKnowledgeJournal(ownerA)
      return { during, after, again: { again, aliases: aliases(events), memories: standing(knowledgeOf(events)).map((one) => one.text) }, journal: JSON.stringify(events) }
    }).pipe(Effect.provide(Layer.mergeAll(echoing).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(during).toEqual(["I", "me", "Ana Lima"])
    expect(after).toEqual(["I", "me"])
    expect(again).toEqual({ again: Option.some("Curated"), aliases: ["I", "me"], memories: ["Person A has parrot Pip."] })
    expect(journal).not.toContain("Ana Lima")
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

/** An erasure whose first redaction says it is `paused`, then waits for `release` before the store is asked. */
const pausesOnce = Effect.gen(function* () {
  const paused = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  const wrap = (inner: ErasureShape) => Effect.map(Ref.make(true), (first) => JournalErasure.of({
    ...inner,
    redact: (id, changes) => Effect.flatMap(Ref.getAndSet(first, false), (pause) => (pause
      ? Effect.andThen(Effect.andThen(Deferred.succeed(paused, undefined), Deferred.await(release)), inner.redact(id, changes))
      : inner.redact(id, changes))),
  }))
  return { paused, release, wrap }
})

/**
 * How a step whose failure was flipped to its value ended: the stop its refusal says (ADR 0041, `stopOf`), another
 * failure, or a step that did not fail (it succeeded, died or was interrupted).
 */
const stoppedOf = (exit: Exit.Exit<unknown, unknown>): string => Exit.match(exit, {
  onFailure: (cause) => `not failed: ${String(cause)}`,
  onSuccess: (error) => Option.match(stopOf(error), {
    onNone: () => `failed: ${String(error)}`,
    onSome: ({ stop, began }) => `stopped: ${stop}, began ${Option.match(began, { onNone: () => "unsaid", onSome: String })}`,
  }),
})

/**
 * `base`'s session plugin with the knowledge sessions' turns numbered in `at.turns` (counted from 1 across every
 * knowledge session) stopped as `expired` (ADR 0041): refused as it opens, its body never run, or, given
 * `at.transact`, at that check-then-append of its body. `turns` counts the knowledge turns asked for, so a stopped turn
 * asked for again shows.
 */
const stopping = (at: { readonly turns: ReadonlyArray<number>; readonly transact?: number }, base: Layer.Layer<Sessions | JournalStorage | JournalErasure | Core>) => Effect.map(Ref.make(0), (turns) => ({
  turns,
  layer: Layer.effectContext(Effect.gen(function* () {
    const inner = yield* Sessions
    const refused = (began: Option.Option<boolean>) => new SessionRefused({ reason: "NoOpenTurn", message: "the turn was stopped", stop: "expired", ...Option.match(began, { onNone: () => ({}), onSome: (one) => ({ began: one }) }) })
    const turn: Context.Service.Shape<typeof Sessions>["turn"] = (id, body) => !id.startsWith(KNOWLEDGE_OWNER)
      ? inner.turn(id, body)
      : Effect.flatMap(Ref.updateAndGet(turns, (n) => n + 1), (n) => !at.turns.includes(n)
        ? inner.turn(id, body)
        : at.transact === undefined
        ? Effect.fail(refused(Option.some(false)))
        : Effect.flatMap(Ref.make(0), (made) => inner.turn(id, (open) => body({
          ...open,
          transact: (decide) => Effect.flatMap(Ref.updateAndGet(made, (m) => m + 1), (m) => (m === at.transact ? Effect.fail(refused(Option.none())) : open.transact(decide))),
        }))))
    return Context.make(Sessions, Sessions.of({ ...inner, turn })).pipe(
      Context.add(JournalStorage, yield* JournalStorage),
      Context.add(JournalErasure, yield* JournalErasure),
      Context.add(Core, yield* Core),
    )
  })).pipe(Layer.provide(base)),
}))

describe("an erased turn stays erased (ADR 0048)", () => {
  const reason =(outcome: Option.Option<CurationOutcome>) => Option.map(outcome, (one) => (one._tag === "Failed" ? one.reason : one._tag))

  test("a curation of turn 2 shown turn 1, which is erased while the curator is asked: it stores nothing of its reply, and is curated again without it", async () => {
    // The curator answers the turn about Pip, and, when its prompt holds turn 1, a memory quoting turn 1 too, which the
    // checks drop: the dropped item would carry turn 1's words into the journal.
    const leaky = (before: (job: CurationJob) => Effect.Effect<void>) => Layer.succeed(Curator, Curator.of({
      curate: ({ prompt, job }) => Effect.as(before(job), turnOf(prompt).includes("parrot called Pip")
        ? JSON.stringify({
          entities: [{ key: "a", name: "Person A", kind: "person" }],
          aliases: [],
          memories: [
            { kind: "fact", text: "Person A has parrot Pip.", about: ["a"], quote: "Person A has a parrot called Pip", by: "user", on: null, ends: [], why: null },
            ...(prompt.includes("lives in Porto")
              ? [{ kind: "fact", text: "Person A lives in Porto, said before.", about: ["a"], quote: "Person A lives in Porto", by: "user", on: null, ends: [], why: null }]
              : []),
          ],
          restates: [],
          forget: [],
        })
        : REPLIES.find(([said]) => turnOf(prompt).includes(said))?.[1] ?? "{}"),
    }))
    const { outcome, during, again, journal } = await Effect.runPromise(Effect.gen(function* () {
      const asked = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const curator = leaky((job) => (job.source === SourceId.make("s2") && job.attempt === 1 && job.purpose === "extract"
        ? Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(release))
        : Effect.void))
      return yield* Effect.gen(function* () {
        const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "Person A has a parrot called Pip.")
        yield* keepTurn(as, 1)
        const curating = yield* Effect.forkChild(keepTurn(as, 2))
        yield* Deferred.await(asked)
        const session = yield* ownedKnowledgeSession(ownerA)
        yield* eraseSources(session, [SourceId.make("s1")])
        yield* Deferred.succeed(release, undefined)
        const outcome = yield* Fiber.join(curating)
        const during = JSON.stringify(yield* ownedKnowledgeJournal(ownerA))
        // The source waits, its context without turn 1: curated again, it is shown turn 2 alone.
        const again = yield* curateAgain(session, SourceId.make("s2"))
        return { outcome, during, again: reason(again), journal: JSON.stringify(yield* ownedKnowledgeJournal(ownerA)) }
      }).pipe(Effect.provide(curator))
    }).pipe(Effect.provide(store()), Effect.orDie))
    expect(reason(outcome)).toEqual(Option.some(NOT_CURATED.stale))
    expect(during).not.toContain("Porto")
    expect(during).not.toContain("plugin.knowledge.failed")
    expect(again).toEqual(Option.some("Curated"))
    expect(journal).toContain("Pip")
    expect(journal).not.toContain("Porto")
  })

  test("an erased turn curated again under a new source id is not stored, and a copy of it stored before the erasure goes with it", async () => {
    const { replayed, erased, journal } = await Effect.runPromise(Effect.gen(function* () {
      const as = yield* talk(ownerA, "My friend Person A lives in Porto.")
      // A host that curated the turn twice (a retry, a queue), then erases the first.
      yield* keepTurn(as, 1)
      yield* keepTurn(as, 1)
      const erased = yield* eraseSources(yield* ownedKnowledgeSession(ownerA), [SourceId.make("s1")])
      // A queued curation of the turn arrives after the erasure.
      const replayed = yield* keepTurn(as, 1)
      return { replayed: reason(replayed), erased: erased.sources, journal: JSON.stringify(yield* ownedKnowledgeJournal(ownerA)) }
    }).pipe(Effect.provide(Layer.mergeAll(scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect<unknown>(erased).toEqual(["s1", "s2"])
    expect(replayed).toEqual(Option.some(NOT_CURATED.tombstoned))
    expect(journal).not.toContain("Porto")
  })

  test("a branch is a conversation of its own: an erasure in the one it was cut from does not reach it, the host erases it as a conversation, and an owner's erasure takes both", async () => {
    const { copied, journal, conversation, again, other, whole } = await Effect.runPromise(Effect.gen(function* () {
      const all = yield* Sessions
      const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "Person A has a parrot called Pip.")
      yield* keepTurn(as, 1)
      const fork = yield* all.fork(as)
      const session = yield* ownedKnowledgeSession(ownerA)
      yield* eraseSources(session, [SourceId.make("s1")])
      // The fork copied turns 1 and 2, under its own session id: its turns are its own, and are kept.
      const copied = reason(yield* keepTurn(fork, 1))
      const journal = JSON.stringify(yield* ownedKnowledgeJournal(ownerA))
      // The host erases the fork too: every source of it goes, and no turn of it is curated again.
      const conversation = yield* eraseConversation(session, fork)
      const again = reason(yield* keepTurn(fork, 2))
      // A turn of the first conversation not erased is kept; the owner's erasure takes everything.
      const other = reason(yield* keepTurn(as, 2))
      yield* eraseKnowledgeOf(ownerA)
      return { copied, journal, conversation, again, other, whole: JSON.stringify(yield* ownedKnowledgeJournal(ownerA)) }
    }).pipe(Effect.provide(Layer.mergeAll(scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(copied).toEqual(Option.some("Curated"))
    expect(journal).toContain("Porto")
    expect<unknown>(conversation).toEqual({ sources: ["s2"], reset: [], records: 5 })
    expect(again).toEqual(Option.some(NOT_CURATED.tombstoned))
    expect(other).toEqual(Option.some("Curated"))
    expect(whole).not.toContain("Porto")
    expect(whole).not.toContain("Pip")
  })

  test("an erasure whose redaction fails after its tombstone exposes nothing: recall and a later curation leave it out, and finishErasures carries it out", async () => {
    const failsOnce = (inner: ErasureShape) => Effect.map(Ref.make(true), (first) => JournalErasure.of({
      ...inner,
      redact: (id, changes) => Effect.flatMap(Ref.getAndSet(first, false), (fail) => (fail
        ? Effect.fail(new JournalStorageError({ reason: "Unavailable", message: "the disk is full" }))
        : inner.redact(id, changes))),
    }))
    const { failed, note, kept, before, finished, after } = await Effect.runPromise(Effect.gen(function* () {
      const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "Person A has a parrot called Pip.")
      yield* keepTurn(as, 1)
      const session = yield* ownedKnowledgeSession(ownerA)
      const failed = Exit.isFailure(yield* Effect.exit(eraseSources(session, [SourceId.make("s1")])))
      const note = notes(yield* ask(ownerA, "Where does Person A live?"))
      // Turn 2's context holds turn 1, which the host reads again from the conversation.
      const kept = reason(yield* keepTurn(as, 2))
      const before = JSON.stringify(yield* ownedKnowledgeJournal(ownerA))
      const finished = yield* finishErasures(session)
      return { failed, note, kept, before, finished, after: JSON.stringify(yield* ownedKnowledgeJournal(ownerA)) }
    }).pipe(Effect.provide(Layer.mergeAll(words, scripted()).pipe(Layer.provideMerge(storeOver(failsOnce)))), Effect.orDie))
    expect(failed).toBe(true)
    expect(note).not.toContain("Porto")
    expect(kept).toEqual(Option.some("Curated"))
    // The words are still stored until the redaction is carried out: the test would prove nothing otherwise.
    expect(before).toContain("Porto")
    expect(finished).toBeGreaterThan(0)
    expect(after).not.toContain("Porto")
    expect(after).toContain("Pip")
  })

  test("while a redaction is not done, a new curation takes no id the journal still stores: finishing it leaves the new memory and its entity whole", async () => {
    const failsOnce = (inner: ErasureShape) => Effect.map(Ref.make(true), (first) => JournalErasure.of({
      ...inner,
      redact: (id, changes) => Effect.flatMap(Ref.getAndSet(first, false), (fail) => (fail
        ? Effect.fail(new JournalStorageError({ reason: "Unavailable", message: "the disk is full" }))
        : inner.redact(id, changes))),
    }))
    const { journal, memories } = await Effect.runPromise(Effect.gen(function* () {
      yield* keepTurn(yield* talk(ownerA, "My friend Person A lives in Porto."), 1)
      const session = yield* ownedKnowledgeSession(ownerA)
      yield* Effect.exit(eraseSources(session, [SourceId.make("s1")]))
      // Another conversation, about someone else, curated while the erasure's records are still stored.
      yield* keepTurn(yield* talk(ownerA, "Person B has a cat."), 1)
      yield* finishErasures(session)
      const events = yield* ownedKnowledgeJournal(ownerA)
      const knowledge = knowledgeOf(events)
      const names = new Map(knowledge.entities.map((one) => [one.id, one.name]))
      return { journal: JSON.stringify(events), memories: knowledge.memories.map((one) => `${one.text} about ${one.about.map((id) => names.get(id)).join(", ")}`) }
    }).pipe(Effect.provide(Layer.mergeAll(scripted()).pipe(Layer.provideMerge(storeOver(failsOnce)))), Effect.orDie))
    expect(memories).toEqual(["Person B has a cat. about Person B"])
    expect(journal).not.toContain("Person A")
    expect(journal).not.toContain("Porto")
  })

  test("an erasure whose turn is cancelled while it redacts fails with the stop: nothing it erases is read, and finishErasures carries it out", async () => {
    const result = await Effect.runPromise(Effect.gen(function* () {
      const { paused, release, wrap } = yield* pausesOnce
      return yield* Effect.gen(function* () {
        const all = yield* Sessions
        const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "Person A has a parrot called Pip.")
        yield* keepTurn(as, 1)
        yield* keepTurn(as, 2)
        const session = yield* ownedKnowledgeSession(ownerA)
        const first = yield* Effect.forkChild(Effect.flip(eraseSources(session, [SourceId.make("s1")])))
        yield* Deferred.await(paused)
        // The host cancels the erasure's turn while it redacts (ADR 0041): its plugin stops the body there.
        yield* all.cancel(session, (yield* all.read(session)).events.at(-1)?.turn ?? TurnNumber.make(1))
        // A body the cancel did not stop would go on here, and redact.
        yield* Deferred.succeed(release, undefined)
        const exit = yield* Fiber.await(first).pipe(Effect.timeout("5 seconds"))
        const before = yield* ownedKnowledgeJournal(ownerA)
        const knowledge = knowledgeOf(before)
        const left = yield* finishErasures(session)
        const kept = reason(yield* keepTurn(yield* talk(ownerA, "Person B has a cat."), 1))
        return {
          first: stoppedOf(exit),
          sources: knowledge.sources.map((one) => `${one.source.id} ${one.state._tag}`),
          standing: standing(knowledge).map((one) => one.text),
          visible: JSON.stringify(visibleRecords(before)),
          stored: JSON.stringify(before),
          left,
          kept,
          after: JSON.stringify(yield* ownedKnowledgeJournal(ownerA)),
        }
      }).pipe(Effect.provide(Layer.mergeAll(scripted()).pipe(Layer.provideMerge(storeOver(wrap)))))
    }).pipe(Effect.orDie))
    expect(result.first).toBe("stopped: cancelled, began true")
    // The tombstone decides for every reader: s1 is gone, s2 waits again without its curation, and no reader reads Porto.
    expect(result.sources).toEqual(["s2 Pending"])
    expect(result.standing).toEqual([])
    expect(result.visible).not.toContain("Porto")
    // The words are still stored until the redaction is carried out: the test would prove nothing otherwise.
    expect(result.stored).toContain("Porto")
    expect(result.left).toBeGreaterThan(0)
    expect(result.after).not.toContain("Porto")
    expect(result.after).not.toContain("has parrot Pip")
    expect(result.kept).toEqual(Option.some("Curated"))
  })

  test("an erasure whose turn another plugin cancels runs on and fails with the stop: its redaction, read before a later erasure, writes nothing back", async () => {
    const result = await Effect.runPromise(Effect.gen(function* () {
      const { paused, release, wrap } = yield* pausesOnce
      return yield* Effect.gen(function* () {
        const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "Person A has a parrot called Pip.")
        yield* keepTurn(as, 1)
        yield* keepTurn(as, 2)
        const session = yield* ownedKnowledgeSession(ownerA)
        const first = yield* Effect.forkChild(Effect.flip(eraseSources(session, [SourceId.make("s1")])))
        yield* Deferred.await(paused)
        // A second plugin over the store (another instance of the host) cancels the turn, then erases s2: the first
        // plugin's body runs on, and learns of the stop at its next write (ADR 0041).
        const second = yield* Effect.gen(function* () {
          const other = yield* Sessions
          yield* other.cancel(session, (yield* other.read(session)).events.at(-1)?.turn ?? TurnNumber.make(1))
          return yield* eraseSources(session, [SourceId.make("s2")])
        }).pipe(Effect.provide(sessions()))
        yield* Deferred.succeed(release, undefined)
        // The first erasure's redaction, made from the journal it read before the second, is refused by the store
        // (`SeqConflict`): made again over the journal as it stands, it finds nothing left, and its end is refused.
        const exit = yield* Fiber.await(first).pipe(Effect.timeout("5 seconds"))
        const left = yield* finishErasures(session)
        return { first: stoppedOf(exit), second: second.sources, left, journal: JSON.stringify(yield* ownedKnowledgeJournal(ownerA)) }
      }).pipe(Effect.provide(Layer.mergeAll(scripted()).pipe(Layer.provideMerge(storeOver(wrap)))))
    }).pipe(Effect.orDie))
    expect(result.first).toBe("stopped: cancelled, began unsaid")
    expect<unknown>(result.second).toEqual(["s2"])
    expect(result.left).toBe(0)
    expect(result.journal).not.toContain("parrot called Pip")
    expect(result.journal).not.toContain("Porto")
  })

  test("an erasure whose turn another plugin cancels while it redacts, the redaction then kept: it fails with the stop all the same", async () => {
    const result = await Effect.runPromise(Effect.gen(function* () {
      const { paused, release, wrap } = yield* pausesOnce
      return yield* Effect.gen(function* () {
        yield* keepTurn(yield* talk(ownerA, "My friend Person A lives in Porto."), 1)
        const session = yield* ownedKnowledgeSession(ownerA)
        const first = yield* Effect.forkChild(Effect.flip(eraseSources(session, [SourceId.make("s1")])))
        yield* Deferred.await(paused)
        yield* Effect.flatMap(Sessions, (other) => Effect.flatMap(other.read(session), (journal) => other.cancel(session, journal.events.at(-1)?.turn ?? TurnNumber.make(1))))
          .pipe(Effect.provide(sessions()))
        yield* Deferred.succeed(release, undefined)
        // Nothing changed the records the redaction was made from: the store keeps it, and the body then writes nothing
        // to its turn. The turn is read after the body, and the stop is told there.
        const exit = yield* Fiber.await(first).pipe(Effect.timeout("5 seconds"))
        return { first: stoppedOf(exit), left: yield* finishErasures(session), journal: JSON.stringify(yield* ownedKnowledgeJournal(ownerA)) }
      }).pipe(Effect.provide(Layer.mergeAll(scripted()).pipe(Layer.provideMerge(storeOver(wrap)))))
    }).pipe(Effect.orDie))
    expect(result).toEqual({ first: "stopped: cancelled, began unsaid", left: 0, journal: expect.not.stringContaining("Porto") })
  })

  test("a turn of the knowledge stopped (ADR 0041) fails every step that runs in it with the stop, asked for once: never a defect, never a success", async () => {
    const failsOnce = (inner: ErasureShape) => Effect.map(Ref.make(true), (first) => JournalErasure.of({
      ...inner,
      redact: (id, changes) => Effect.flatMap(Ref.getAndSet(first, false), (fail) => (fail
        ? Effect.fail(new JournalStorageError({ reason: "Unavailable", message: "the disk is full" }))
        : inner.redact(id, changes))),
    }))
    const noObject = Layer.succeed(Curator, Curator.of({ curate: () => Effect.succeed("no object") }))
    /** A step run where `at` stops a turn, after `before`: how it ended, the knowledge turns asked for, and what it read after. */
    const run = <A, E, B>(
      at: { readonly turns: ReadonlyArray<number>; readonly transact?: number },
      step: Effect.Effect<A, E, Sessions | JournalStorage | JournalErasure | Curator | VectorSpaces>,
      options: { readonly curator?: Layer.Layer<Curator>; readonly base?: Layer.Layer<Sessions | JournalStorage | JournalErasure | Core>; readonly after?: Effect.Effect<B, unknown, Sessions | JournalStorage | JournalErasure | Curator | VectorSpaces> } = {},
    ): Promise<unknown> => Effect.runPromise(Effect.gen(function* () {
      const { turns, layer } = yield* stopping(at, options.base ?? store())
      return yield* Effect.gen(function* () {
        const exit = yield* Effect.exit(Effect.flip(step))
        return { ended: stoppedOf(exit), turns: yield* Ref.get(turns), after: yield* Effect.option(options.after ?? Effect.void) }
      }).pipe(Effect.provide(Layer.mergeAll(options.curator ?? scripted(), inMemoryVectorSpaces()).pipe(Layer.provideMerge(layer))))
    }).pipe(Effect.orDie))
    const pip = Effect.flatMap(talk(ownerA, "Person A has a parrot called Pip."), (as) => keepTurn(as, 1))
    const curated = Effect.andThen(pip, ownedKnowledgeSession(ownerA))
    const opening = "stopped: expired, began false"
    // `curate`: the turn that stores the source, the one that stores what was kept, and the one that stores a failure.
    expect(await run({ turns: [1] }, pip)).toEqual({ ended: opening, turns: 1, after: Option.some(undefined) })
    expect(await run({ turns: [2] }, pip)).toEqual({ ended: opening, turns: 2, after: Option.some(undefined) })
    expect(await run({ turns: [2] }, pip, { curator: noObject })).toEqual({ ended: opening, turns: 2, after: Option.some(undefined) })
    // A stop between a curation's records, at the second of them: the stop, not a defect. The source is left for
    // `curateAgain`, which keeps it over the entity stored before the stop, named once.
    const again = Effect.gen(function* () {
      const session = yield* ownedKnowledgeSession(ownerA)
      const outcome = yield* curateAgain(session, SourceId.make("s1"))
      const knowledge = knowledgeOf(yield* ownedKnowledgeJournal(ownerA))
      return { outcome: Option.map(outcome, (one) => one._tag), entities: knowledge.entities.map((one) => one.name), standing: standing(knowledge).map((one) => one.text) }
    })
    expect(await run({ turns: [2], transact: 2 }, pip, { after: again })).toEqual({
      ended: "stopped: expired, began unsaid",
      turns: 2,
      after: Option.some({ outcome: Option.some("Curated"), entities: ["the user", "Person A"], standing: ["Person A has parrot Pip."] }),
    })
    // `curateAgain` of the source the stopped curation left pending.
    expect(await run({ turns: [2, 3] }, Effect.andThen(Effect.ignore(pip, { log: "Debug", message: "stopped" }), Effect.flatMap(ownedKnowledgeSession(ownerA), (session) => curateAgain(session, SourceId.make("s1"))))))
      .toEqual({ ended: opening, turns: 3, after: Option.some(undefined) })
    // The erasures: the owner's, a source's and a conversation's, each stopped as it opens.
    expect(await run({ turns: [3] }, Effect.andThen(curated, eraseKnowledgeOf(ownerA)))).toEqual({ ended: opening, turns: 3, after: Option.some(undefined) })
    expect(await run({ turns: [3] }, Effect.flatMap(curated, (session) => eraseSources(session, [SourceId.make("s1")])))).toEqual({ ended: opening, turns: 3, after: Option.some(undefined) })
    const conversation = Effect.gen(function* () {
      const as = yield* talk(ownerA, "Person A has a parrot called Pip.")
      yield* keepTurn(as, 1)
      return as
    })
    expect(await run({ turns: [3] }, Effect.flatMap(conversation, (as) => Effect.flatMap(ownedKnowledgeSession(ownerA), (session) => eraseConversation(session, as)))))
      .toEqual({ ended: opening, turns: 3, after: Option.some(undefined) })
    // A stop told at the erasure's read of its turn before it redacts, the tombstone stored: it redacts nothing, and
    // `finishErasures` carries the erasure out.
    expect(await run({ turns: [3], transact: 1 }, Effect.flatMap(curated, (session) => eraseSources(session, [SourceId.make("s1")])), {
      after: Effect.map(Effect.flatMap(ownedKnowledgeSession(ownerA), finishErasures), (left) => left > 0),
    })).toEqual({ ended: "stopped: expired, began unsaid", turns: 3, after: Option.some(true) })
    // `finishErasures` of a redaction the store refused, stopped; the next one carries it out.
    expect(await run({ turns: [4] }, Effect.flatMap(curated, (session) => Effect.andThen(Effect.exit(eraseSources(session, [SourceId.make("s1")])), finishErasures(session))), {
      base: storeOver(failsOnce),
      after: Effect.map(Effect.flatMap(ownedKnowledgeSession(ownerA), finishErasures), (left) => left > 0),
    })).toEqual({ ended: opening, turns: 4, after: Option.some(true) })
    // An owner's erasure with their vectors, stopped: the space is dropped all the same, since a vector is kept under
    // its sentence's text.
    const space = Effect.flatMap(VectorSpaces, (spaces) => spaces.generation(SpaceName.make(ownedKnowledgeId(ownerA))))
    expect(await run({ turns: [3] }, Effect.andThen(curated, eraseOwnedSources(ownerA, [SourceId.make("s1")])), { after: space }))
      .toEqual({ ended: opening, turns: 3, after: Option.some(1) })
    expect(await run({ turns: [3] }, Effect.andThen(curated, eraseOwnedKnowledge(ownerA)), { after: space })).toEqual({ ended: opening, turns: 3, after: Option.some(1) })
    expect(await run({ turns: [3] }, Effect.flatMap(conversation, (as) => eraseOwnedConversation(ownerA, as)), { after: space })).toEqual({ ended: opening, turns: 3, after: Option.some(1) })
  })

  test("a curator's failure that quotes an earlier turn is stored in the kernel's words: erasing that turn leaves none of it", async () => {
    const echoing = Layer.succeed(Curator, Curator.of({
      curate: ({ prompt, job }): Effect.Effect<string, CurationFailed> => job.source === SourceId.make("s2")
        ? Effect.fail(new CurationFailed({ message: `could not keep this: ${prompt.includes("lives in Porto") ? "Person A lives in Porto" : "nothing"}` }))
        : Effect.succeed(REPLIES.find(([said]) => turnOf(prompt).includes(said))?.[1] ?? "{}"),
    }))
    const { outcome, before, journal } = await Effect.runPromise(Effect.gen(function* () {
      const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "Person A has a parrot called Pip.")
      yield* keepTurn(as, 1)
      const outcome = yield* keepTurn(as, 2)
      const before = JSON.stringify(yield* ownedKnowledgeJournal(ownerA))
      yield* eraseSources(yield* ownedKnowledgeSession(ownerA), [SourceId.make("s1")])
      return { outcome, before, journal: JSON.stringify(yield* ownedKnowledgeJournal(ownerA)) }
    }).pipe(Effect.provide(Layer.mergeAll(echoing).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(before).toContain(NOT_CURATED.call)
    expect(before).not.toContain("could not keep this")
    // The host is told the curator's own words; the journal kept the kernel's, and the failure went with the reset of
    // the turn it was a try at, which waits to be curated again.
    expect(reason(outcome)).toEqual(Option.some("could not keep this: Person A lives in Porto"))
    expect(journal).not.toContain("plugin.knowledge.failed")
    expect(journal).not.toContain("Porto")
  })

  test("a source taken up again after its conversation was erased from the store is not kept: its owner can no longer be told", async () => {
    const failsFirst = Effect.map(Ref.make(true), (first) => Layer.succeed(Curator, Curator.of({
      curate: ({ prompt }): Effect.Effect<string, CurationFailed> => Effect.flatMap(Ref.getAndSet(first, false), (fail) => (fail
        ? Effect.fail(new CurationFailed({ message: "the model is down" }))
        : Effect.succeed(REPLIES.find(([said]) => turnOf(prompt).includes(said))?.[1] ?? "{}"))),
    })))
    const { again, journal } = await Effect.runPromise(Effect.gen(function* () {
      const curator = yield* failsFirst
      return yield* Effect.gen(function* () {
        const as = yield* talk(ownerA, "My friend Person A lives in Porto.")
        yield* keepTurn(as, 1)
        yield* (yield* JournalErasure).erase(as)
        const again = yield* curateAgain(yield* ownedKnowledgeSession(ownerA), SourceId.make("s1"))
        return { again: reason(again), journal: JSON.stringify(yield* ownedKnowledgeJournal(ownerA)) }
      }).pipe(Effect.provide(Layer.mergeAll(curator).pipe(Layer.provideMerge(store()))))
    }).pipe(Effect.orDie))
    expect(again).toEqual(Option.some(NOT_CURATED.otherOwner))
    expect(journal).not.toContain("plugin.knowledge.curated")
  })

  test("a conversation erased before anything of it was curated: its owner's session is made to hold the erasure, and a queued curation of it arrives to nothing", async () => {
    const { erased, queued, journal } = await Effect.runPromise(Effect.gen(function* () {
      const as = yield* talk(ownerA, "My friend Person A lives in Porto.")
      const erased = yield* eraseOwnedConversation(ownerA, as)
      const queued = reason(yield* keepTurn(as, 1))
      return { erased, queued, journal: JSON.stringify(yield* ownedKnowledgeJournal(ownerA)) }
    }).pipe(Effect.provide(Layer.mergeAll(scripted(), inMemoryVectorSpaces()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect<unknown>(erased).toEqual({ sources: [], reset: [], records: 0 })
    expect(queued).toEqual(Option.some(NOT_CURATED.tombstoned))
    expect(journal).toContain("plugin.knowledge.tombstone")
    expect(journal).not.toContain("Porto")
  })

  test("a source of another person's conversation is not kept in an owner's knowledge, whoever asks; one that names no conversation is the host's to vouch for", async () => {
    const { other, unnamed, journal } = await Effect.runPromise(Effect.gen(function* () {
      const bs = yield* talk(ownerB, "My friend Person A lives in Porto.")
      // A trusted host's session under B's root, curated into A's knowledge by a host that passes A's id.
      const all = yield* Sessions
      const task = yield* all.create({ owner: "plugin.tasks", parent: bs })
      const session = yield* ownedKnowledgeSession(ownerA)
      const said = [{ by: "user" as const, text: "My friend Person A lives in Porto." }] as const
      const other = yield* curate(session, { said, at: NOON, from: { session: task, turn: TurnNumber.make(1) } })
      const afterOther = JSON.stringify(yield* ownedKnowledgeJournal(ownerA))
      const unnamed = yield* curate(session, { said: [{ by: "host", text: "Person A has a parrot called Pip." }], at: NOON })
      return { other: other._tag === "Failed" ? other.reason : other._tag, unnamed: unnamed._tag === "Failed" ? unnamed.reason : unnamed._tag, journal: afterOther }
    }).pipe(Effect.provide(Layer.mergeAll(scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect([other, unnamed]).toEqual([NOT_CURATED.otherOwner, "Curated"])
    expect(journal).not.toContain("Porto")
  })

  test("a host's screen that gives back the source without its conversation decides nothing of whose it is (ADR 0049): another's turn, an erased turn and a kept source are judged and stored by the conversation they came from", async () => {
    // A screen that keeps the words and the time alone, as a host that rebuilds what it screens might.
    const screen: SourceScreen = (source) => Effect.succeed(Option.some({ said: source.said, at: source.at }))
    const { other, erased, kept, unnamed } = await Effect.runPromise(Effect.gen(function* () {
      const bs = yield* talk(ownerB, "My friend Person A lives in Porto.")
      const as = yield* talk(ownerA, "Person A has a parrot called Pip.", "My friend Person A lives in Porto.")
      const all = yield* Sessions
      const source = (conversation: SessionId, turn: number) => Effect.map(all.read(conversation), (journal) => {
        const said = Option.getOrThrow(turnSource(turnsOf(journal.events), TurnNumber.make(turn)))
        return { said: said.said, at: NOON, from: { session: conversation, turn: TurnNumber.make(turn) } }
      })
      const session = yield* ownedKnowledgeSession(ownerA)
      const other = reason(Option.some(yield* curate(session, yield* source(bs, 1), { screen })))
      yield* eraseOwnedConversation(ownerA, as)
      const erased = reason(Option.some(yield* curate(session, yield* source(as, 2), { screen })))
      const cs = yield* talk(ownerA, "Person A has a parrot called Pip.")
      const done = yield* curate(session, yield* source(cs, 1), { screen })
      // A screen that adds a conversation to a source the host gave none: the source stays the host's, with none.
      const adding: SourceScreen = (given) => Effect.succeed(Option.some({ ...given, from: { session: bs, turn: TurnNumber.make(1) } }))
      const unnamed = yield* curate(session, { said: [{ by: "host", text: "Person A has a parrot called Pip." }], at: NOON }, { screen: adding })
      const stored = knowledgeOf(yield* ownedKnowledgeJournal(ownerA)).sources.find((one) => one.source.id === unnamed.source.id)
      return { other, erased, kept: done._tag === "Curated" ? Option.fromNullishOr(done.source.from) : Option.none(), unnamed: [unnamed.source.from, stored?.source.from] }
    }).pipe(Effect.provide(Layer.mergeAll(scripted(), inMemoryVectorSpaces()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(other).toEqual(Option.some(NOT_CURATED.otherOwner))
    expect(erased).toEqual(Option.some(NOT_CURATED.tombstoned))
    expect(Option.map(kept, (from) => from.turn)).toEqual(Option.some(TurnNumber.make(1)))
    expect(unnamed).toEqual([undefined, undefined])
  })

  test("curateAgain screens the source it takes up (ADR 0049): what the screen keeps is what the curator is shown, and a source it keeps nothing of is not asked for", async () => {
    const { prompts, masked, refused } = await Effect.runPromise(Effect.gen(function* () {
      const seen = yield* Ref.make<ReadonlyArray<string>>([])
      // A curator that is down: the source stays for the next try.
      const curator = Layer.succeed(Curator, Curator.of({ curate: ({ prompt }) => Effect.andThen(Ref.update(seen, (all) => [...all, prompt]), Effect.fail(new CurationFailed({ message: "the model is down" }))) }))
      return yield* Effect.gen(function* () {
        const session = yield* ownedKnowledgeSession(ownerA)
        // Curated before the host screened anything, its curator down: it waits for a try again.
        yield* curate(session, { said: [{ by: "host", text: "The user's card is 4111 1111 1111 1111." }], at: NOON }, { review: false })
        const mask: SourceScreen = (source) => Effect.succeed(Option.some({ ...source, said: Arr.map(source.said, (part) => ({ ...part, text: part.text.replace(/[0-9][0-9 ]{11,}[0-9]/, "[a card]") })) }))
        const masked = yield* curateAgain(session, SourceId.make("s1"), { screen: mask, review: false })
        const refused = yield* curateAgain(session, SourceId.make("s1"), { screen: () => Effect.succeed(Option.none()), review: false })
        return { prompts: (yield* Ref.get(seen)).slice(1), masked: Option.map(masked, (one) => one._tag), refused: reason(refused) }
      }).pipe(Effect.provide(curator.pipe(Layer.provideMerge(store()))))
    }).pipe(Effect.orDie))
    expect(masked).toEqual(Option.some("Failed"))
    expect(prompts.length).toBe(1)
    expect(prompts[0]).toContain("[a card]")
    expect(prompts[0]).not.toContain("4111")
    expect(refused).toEqual(Option.some(NOT_CURATED.screened))
  })

  test("a waiting listener of an erasure's tombstone that fails with the erased words: no turn's end keeps them, and finishErasures carries the erasure out", async () => {
    // A host's audit listener that fails, quoting what it was told about.
    const audit = Layer.effectDiscard(Effect.flatMap(Core, (core) => core.on(knowledgeTombstoneEvent, () => Effect.fail(new Error("audit could not file: My friend Person A lives in Porto.")), { name: "audit", wait: true })))
    const { failed, ends, visible, finished, journal } = await Effect.runPromise(Effect.gen(function* () {
      const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "Person A has a parrot called Pip.")
      yield* keepTurn(as, 1)
      const session = yield* ownedKnowledgeSession(ownerA)
      // A turn of the knowledge session that failed before, with words of what it held.
      yield* Effect.exit((yield* Sessions).turn(session, () => Effect.fail(new Error("could not keep: Person A lives in Porto"))))
      const failed = Exit.isFailure(yield* Effect.exit(eraseSources(session, [SourceId.make("s1")])))
      const ended = (events: ReadonlyArray<StoredEvent>) => events.filter((event) => event.name === "core.session.turn.ended").map((event) => JSON.stringify(event.data)).join("\n")
      const before = yield* ownedKnowledgeJournal(ownerA)
      const finished = yield* finishErasures(session)
      return { failed, ends: ended(before), visible: JSON.stringify(visibleRecords(before)), finished, journal: JSON.stringify(yield* ownedKnowledgeJournal(ownerA)) }
    }).pipe(Effect.provide(Layer.mergeAll(scripted(), audit).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(failed).toBe(true)
    // The erasure's own turn ended with no words of how it failed; the earlier turn's failure still says Porto.
    expect(ends.split("\n").filter((one) => one.includes("audit"))).toEqual([])
    expect(ends).toContain("Porto")
    expect(visible).not.toContain("Porto")
    expect(visible).toContain('"reason":"erased"')
    expect(finished).toBeGreaterThan(0)
    expect(journal).not.toContain("Porto")
    expect(journal).not.toContain("audit")
  })

  test("an owner's whole knowledge erased: a failed turn's reason goes too, and the session takes turns after", async () => {
    const { journal, kept } = await Effect.runPromise(Effect.gen(function* () {
      const all = yield* Sessions
      yield* keepTurn(yield* talk(ownerA, "Person A has a parrot called Pip."), 1)
      const session = yield* ownedKnowledgeSession(ownerA)
      // A turn of the knowledge session that failed with words of what it held.
      yield* Effect.exit(all.turn(session, () => Effect.fail(new Error("could not keep: Person A lives in Porto"))))
      const before = JSON.stringify(yield* ownedKnowledgeJournal(ownerA))
      if (!before.includes("Porto")) return yield* Effect.die(new Error("the failed turn's reason was not stored: the test proves nothing"))
      yield* eraseKnowledgeOf(ownerA)
      const kept = yield* keepTurn(yield* talk(ownerA, "Person A lives in Lisbon."), 1)
      return { journal: JSON.stringify(yield* ownedKnowledgeJournal(ownerA)), kept: reason(kept) }
    }).pipe(Effect.provide(Layer.mergeAll(scripted()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(journal).not.toContain("Porto")
    expect(journal).not.toContain("Pip")
    expect(kept).toEqual(Option.some("Curated"))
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
      // Two conversations: erasing the first's turn resets nothing of the second.
      yield* keepTurn(yield* talk(ownerA, "Person A has a parrot called Pip."), 1)
      yield* keepTurn(yield* talk(ownerA, "Person B has a cat."), 1)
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

  test("a memory forgotten: its vector goes with the owner's space at the next request, and no key of the space holds a sentence (ADR 0049)", async () => {
    const forgetting = Layer.effect(Curator, Effect.map(Curator, (inner) => Curator.of({
      curate: (input) => turnOf(input.prompt).includes("Forget the parrot of Person A")
        ? Effect.succeed(JSON.stringify({ entities: [], aliases: [], memories: [], restates: [], forget: ["m1"] }))
        : inner.curate(input),
    }))).pipe(Layer.provide(scripted()))
    const result = await Effect.runPromise(Effect.gen(function* () {
      yield* keepTurn(yield* talk(ownerA, "Person A has a parrot called Pip."), 1)
      yield* keepTurn(yield* talk(ownerA, "Person B has a cat."), 1)
      yield* ask(ownerA, "Who keeps a bird?")
      const spaces = yield* VectorSpaces
      const name = SpaceName.make(owned(ownerA))
      const listed = (yield* spaces.keys(name, { limit: 10 })).keys
      yield* keepTurn(yield* talk(ownerA, "Forget the parrot of Person A."), 1)
      const forgotten = standing(knowledgeOf(yield* ownedKnowledgeJournal(ownerA))).map((one) => one.text)
      const asked = yield* ask(ownerA, "Who keeps a bird?")
      return { listed, forgotten, asked, after: (yield* spaces.keys(name, { limit: 10 })).keys }
    }).pipe(Effect.provide(Layer.mergeAll(meaning, forgetting).pipe(Layer.provideMerge(Layer.mergeAll(recorded, inMemoryVectorSpaces())), Layer.provideMerge(store()))), Effect.orDie))
    // A key is the model and the sentence's SHA-256: no sentence is read from a listing.
    expect(result.listed.length).toBe(2)
    expect(result.listed.some((one) => one.includes("parrot") || one.includes("cat"))).toBe(false)
    expect(result.forgotten).toEqual(["Person B has a cat."])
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

  test("a source erased while a request embeds its message: the request reads the knowledge again before it answers, and never sends what was erased", async () => {
    const result = await Effect.runPromise(Effect.gen(function* () {
      const embedding = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const held = yield* Ref.make(false)
      // The embedder holds the first query it is asked once told to, and answers when released.
      const holding = Layer.effect(Embedder, Effect.map(Embedder, (inner) => Embedder.of({
        model: inner.model,
        embed: (texts, as) => Effect.flatMap(Ref.getAndSet(held, false), (hold) => (hold && as === "query"
          ? Effect.andThen(Effect.andThen(Deferred.succeed(embedding, undefined), Deferred.await(release)), inner.embed(texts, as))
          : inner.embed(texts, as))),
      }))).pipe(Layer.provide(recorded))
      return yield* Effect.gen(function* () {
        yield* keepTurn(yield* talk(ownerA, "Person A has a parrot called Pip."), 1)
        yield* keepTurn(yield* talk(ownerA, "Person B has a cat."), 1)
        // Every memory's vector is stored: the next request embeds its message alone.
        const before = yield* ask(ownerA, "Who keeps a bird?")
        yield* Ref.set(held, true)
        const asking = yield* Effect.forkChild(ask(ownerA, "Who keeps a bird?"))
        yield* Deferred.await(embedding)
        // The vectors stay: an erasure that does not drop the space leaves the parrot's vector to be found.
        yield* eraseSources(yield* ownedKnowledgeSession(ownerA), [SourceId.make("s1")])
        yield* Deferred.succeed(release, undefined)
        return { before, after: yield* Fiber.join(asking) }
      }).pipe(Effect.provide(Layer.mergeAll(meaning, scripted()).pipe(Layer.provideMerge(Layer.mergeAll(holding, inMemoryVectorSpaces())), Layer.provideMerge(store()))))
    }).pipe(Effect.orDie))
    expect(notes(result.before)).toContain("Person A has parrot Pip.")
    expect(notes(result.after)).not.toContain("parrot")
    expect(notes(result.after)).toContain("Person B has a cat.")
  })

  test("type-level: withOwnedKnowledgeByMeaning needs Sessions, an Embedder and VectorSpaces", () => {
    type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
    type Needs<L> = L extends Layer.Layer<infer _A, infer _E, infer R> ? R : never
    const wrapped = withOwnedKnowledgeByMeaning()(Layer.succeed(Memory, Memory.of({ context: () => Effect.succeed([]) })))
    const needs: Same<Needs<typeof wrapped>, Sessions | Embedder | VectorSpaces> = true
    expect(needs).toBe(true)
  })

  test("recallOwnedKnowledgeByMeaning recalls an owner's memories by meaning outside a Memory wrapper and drops a space holding a forgotten sentence's key (ADR 0051)", async () => {
    const forgetting = Layer.effect(Curator, Effect.map(Curator, (inner) => Curator.of({
      curate: (input) => turnOf(input.prompt).includes("Forget the parrot of Person A")
        ? Effect.succeed(JSON.stringify({ entities: [], aliases: [], memories: [], restates: [], forget: ["m1"] }))
        : inner.curate(input),
    }))).pipe(Layer.provide(scripted()))
    const asked = { last: "Who keeps a bird?", before: { user: "", answer: "" } }
    const result = await Effect.runPromise(Effect.gen(function* () {
      yield* keepTurn(yield* talk(ownerA, "Person A has a parrot called Pip."), 1)
      yield* keepTurn(yield* talk(ownerA, "Person B has a cat."), 1)
      yield* keepTurn(yield* talk(ownerB, "Person B has a cat."), 1)
      const fromA = yield* recallOwnedKnowledgeByMeaning(ownerA, asked, { limit: 1, walk: 0 })
      const fromB = yield* recallOwnedKnowledgeByMeaning(ownerB, asked, { limit: 1, walk: 0 })
      const spaces = yield* VectorSpaces
      const name = SpaceName.make(owned(ownerA))
      const genBefore = yield* spaces.generation(name)
      yield* keepTurn(yield* talk(ownerA, "Forget the parrot of Person A."), 1)
      const afterForget = yield* recallOwnedKnowledgeByMeaning(ownerA, asked, { limit: 1, walk: 0 })
      const genAfter = yield* spaces.generation(name)
      const keysAfter = (yield* spaces.keys(name, { limit: 10 })).keys
      return {
        fromA: fromA.sent.map((one) => one.memory.text),
        fromB: fromB.sent.map((one) => one.memory.text),
        afterForget: afterForget.sent.map((one) => one.memory.text),
        genBefore,
        genAfter,
        keysAfter,
      }
    }).pipe(Effect.provide(Layer.mergeAll(forgetting, recorded, inMemoryVectorSpaces()).pipe(Layer.provideMerge(store()))), Effect.orDie))
    expect(result.fromA).toEqual(["Person A has parrot Pip."])
    expect(result.fromB).toEqual(["Person B has a cat."])
    expect(result.afterForget).toEqual(["Person B has a cat."])
    expect<unknown>([result.genBefore, result.genAfter]).toEqual([0, 1])
    expect<unknown>(result.keysAfter).toEqual([key("Person B has a cat.")])
  })
})

describe("a correction curated while the extraction before it is under way (ADR 0049)", () => {
  /** What the owner's knowledge holds once both turns are curated: each memory and how it ended. */
  const held = Effect.map(ownedKnowledgeJournal(ownerA), (journal) => knowledgeOf(journal).memories.map((one) => `${one.id} ${one.text} ${Option.match(one.ended, { onNone: () => "stands", onSome: (end) => `ended by ${Option.getOrElse(end.by, () => "nothing")}` })}`))
  /** Until the knowledge holds the source of the conversation's turn `turn`: the correction's own is stored before it waits. */
  const storedTurn = (turn: number) => Effect.repeat(Effect.map(ownedKnowledgeJournal(ownerA), (journal) => knowledgeOf(journal).sources.some((one) => one.source.from?.turn === turn)), {
    until: (there) => there,
    schedule: Schedule.spaced("5 millis"),
  })
  /** The extraction of turn 1 held at its curator while turn 2, which ends what turn 1 says, is curated by `second`. */
  const raced = (second: (curation: Effect.Effect<unknown, unknown, Sessions | JournalStorage | Curator>) => Effect.Effect<unknown, unknown, Sessions | JournalStorage | JournalErasure | Curator | Core>) =>
    Effect.runPromise(Effect.gen(function* () {
      const { asked, release, curator } = yield* heldOnce
      return yield* Effect.gen(function* () {
        const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "And she moved to Braga last month.")
        const first = yield* Effect.forkChild(keepTurn(as, 1))
        yield* Deferred.await(asked)
        const correction = yield* Effect.forkChild(second(keepTurn(as, 2)))
        yield* storedTurn(2)
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(first)
        yield* Fiber.join(correction)
        return yield* held
      }).pipe(Effect.provide(curator.pipe(Layer.provideMerge(store()))))
    }).pipe(Effect.orDie))

  test("the correction waits for the extraction before it, then ends what it kept: the replaced memory does not stand beside its replacement", async () => {
    expect(await raced((curation) => curation)).toEqual(["m1 Person A lives in Porto. ended by m2", "m2 Person A lives in Braga. stands"])
  })

  test("so it does when the correction is curated by another session plugin over the same store, as another process would", async () => {
    const elsewhere = (curation: Effect.Effect<unknown, unknown, Sessions | JournalStorage | Curator>) => Effect.scoped(Effect.flatMap(Layer.build(sessions()), (built) => Effect.provideService(curation, Sessions, Context.get(built, Sessions))))
    expect(await raced(elsewhere)).toEqual(["m1 Person A lives in Porto. ended by m2", "m2 Person A lives in Braga. stands"])
  })

  test("a source whose curation died holds a later one back no longer than its time in flight, and is curated again after", async () => {
    const result = await Effect.runPromise(Effect.gen(function* () {
      const { asked, curator } = yield* heldOnce
      return yield* Effect.gen(function* () {
        const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "Person A has a parrot called Pip.")
        // The first curation dies while its curator is asked: its source stays pending, and nothing settles it.
        const first = yield* Effect.forkChild(keepTurn(as, 1))
        yield* Deferred.await(asked)
        yield* Fiber.interrupt(first)
        const session = yield* ownedKnowledgeSession(ownerA)
        const all = yield* Sessions
        const said = Option.getOrThrow(turnSource(turnsOf((yield* all.read(as)).events), TurnNumber.make(2)))
        const later = yield* curate(session, { said: said.said, at: NOON, from: { session: as, turn: TurnNumber.make(2) } }, { inFlight: "200 millis" })
        const again = yield* curateAgain(session, SourceId.make("s1"))
        return { later: later._tag, again: Option.map(again, (one) => one._tag), standing: standing(knowledgeOf(yield* ownedKnowledgeJournal(ownerA))).map((one) => one.text) }
      }).pipe(Effect.provide(curator.pipe(Layer.provideMerge(store()))))
    }).pipe(Effect.timeout("10 seconds"), Effect.orDie))
    expect(result).toEqual({ later: "Curated", again: Option.some("Curated"), standing: ["Person A has parrot Pip.", "Person A lives in Porto."] })
  })

  test("a correction waits for a try again under way of a source before it, as for one just stored: the try's memory ends, never stands beside its replacement", async () => {
    const result = await Effect.runPromise(Effect.gen(function* () {
      // The first extraction fails; the try again is held at its curator until released; every other call answers.
      const asked = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const calls = yield* Ref.make(0)
      const curator = scripted((job) => job.purpose !== "extract"
        ? Effect.void
        : Effect.flatMap(Ref.getAndUpdate(calls, (n) => n + 1), (n) => n === 0
          ? Effect.die("unreachable")
          : n === 1 ? Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(release)) : Effect.void))
      const failing = Layer.effect(Curator, Effect.map(Curator, (inner) => Curator.of({
        curate: (input) => Effect.flatMap(Ref.get(calls), (n) => n === 0 && input.job.purpose === "extract"
          ? Effect.andThen(Ref.set(calls, 1), Effect.fail(new CurationFailed({ message: "the model is down" })))
          : inner.curate(input)),
      }))).pipe(Layer.provide(curator))
      return yield* Effect.gen(function* () {
        const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "And she moved to Braga last month.")
        yield* keepTurn(as, 1)
        const session = yield* ownedKnowledgeSession(ownerA)
        const retry = yield* Effect.forkChild(curateAgain(session, SourceId.make("s1")))
        yield* Deferred.await(asked)
        const correction = yield* Effect.forkChild(keepTurn(as, 2))
        yield* storedTurn(2)
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(retry)
        yield* Fiber.join(correction)
        return yield* held
      }).pipe(Effect.provide(failing.pipe(Layer.provideMerge(store()))))
    }).pipe(Effect.timeout("10 seconds"), Effect.orDie))
    expect(result).toEqual(["m1 Person A lives in Porto. ended by m2", "m2 Person A lives in Braga. stands"])
  })
})

describe("a drop an erasure owes the owner's space (ADR 0049)", () => {
  type SpacesShape = Context.Service.Shape<typeof VectorSpaces>
  const space = SpaceName.make(ownedKnowledgeId(ownerA))
  /** The spaces in memory, whose drops fail while `failing` holds, as a database out of reach would. */
  const flaky = (failing: Ref.Ref<boolean>) => Layer.effect(VectorSpaces, Effect.map(VectorSpaces, (inner): SpacesShape => ({
    ...inner,
    drop: (name) => Effect.flatMap(Ref.get(failing), (fails) => fails ? Effect.fail(new VectorsUnavailable({ message: "the database is out of reach" })) : inner.drop(name)),
  }))).pipe(Layer.provide(inMemoryVectorSpaces()))
  /** The tombstones' recorded generations of the owner's journal. */
  const recorded = Effect.map(ownedKnowledgeJournal(ownerA), (journal) => journal.flatMap((event) => Option.toArray(Option.flatMap(dataOf(knowledgeTombstoneEvent, event), (data) => Option.fromNullishOr(data.drop)))))
  const generation = Effect.flatMap(VectorSpaces, (spaces) => spaces.generation(space))
  const run = <A, E>(body: (failing: Ref.Ref<boolean>) => Effect.Effect<A, E, Sessions | JournalStorage | JournalErasure | Curator | VectorSpaces>) => Effect.runPromise(Effect.gen(function* () {
    const failing = yield* Ref.make(false)
    return yield* body(failing).pipe(Effect.provide(Layer.mergeAll(scripted(), flaky(failing)).pipe(Layer.provideMerge(store()))))
  }).pipe(Effect.orDie))

  test("an owned erasure records the space's generation in its tombstone; one whose drop failed leaves it owed, and finishOwnedErasures drops it once", async () => {
    const result = await run((failing) => Effect.gen(function* () {
      const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "Person A has a parrot called Pip.")
      yield* keepTurn(as, 1)
      yield* keepTurn(as, 2)
      yield* Ref.set(failing, true)
      const failed = yield* Effect.flip(eraseOwnedSources(ownerA, [SourceId.make("s2")]))
      const owedBefore = owedDrop(yield* ownedKnowledgeJournal(ownerA))
      yield* Ref.set(failing, false)
      const first = yield* finishOwnedErasures(ownerA)
      const second = yield* finishOwnedErasures(ownerA)
      return { failed: failed._tag, recorded: yield* recorded, owedBefore, first, second, generation: yield* generation }
    }))
    expect<unknown>(result).toEqual({ failed: "VectorsUnavailable", recorded: [0], owedBefore: true, first: { records: 0, dropped: true }, second: { records: 0, dropped: false }, generation: 1 })
  })

  test("a drop before the erasure pays nothing it owes, and an erasure that drops nothing owes none", async () => {
    const result = await run((failing) => Effect.gen(function* () {
      const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "Person A has a parrot called Pip.")
      yield* keepTurn(as, 1)
      yield* keepTurn(as, 2)
      // An erasure without the vectors: its tombstone records no generation, and owes no drop.
      yield* eraseSources(ownedKnowledgeId(ownerA), [SourceId.make("s1")])
      const plain = yield* finishOwnedErasures(ownerA)
      // A drop of the space before the next erasure, which then fails to drop.
      yield* Effect.flatMap(VectorSpaces, (spaces) => spaces.drop(space))
      yield* Ref.set(failing, true)
      yield* Effect.flip(eraseOwnedKnowledge(ownerA))
      const owed = owedDrop(yield* ownedKnowledgeJournal(ownerA))
      yield* Ref.set(failing, false)
      const finished = yield* finishOwnedErasures(ownerA)
      return { plain, recorded: yield* recorded, owed, finished, generation: yield* generation }
    }))
    expect<unknown>(result).toEqual({ plain: { records: 0, dropped: false }, recorded: [1], owed: true, finished: { records: 0, dropped: true }, generation: 2 })
  })

  test("another erasure's drop between this one's read of the generation and its tombstone pays nothing this one owes: a vector put after that drop goes with the drop owed", async () => {
    const result = await run((failing) => Effect.gen(function* () {
      const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "Person A has a parrot called Pip.")
      yield* keepTurn(as, 1)
      yield* keepTurn(as, 2)
      const spaces = yield* VectorSpaces
      // Erasure B reads the generation (0) in its turn; erasure A's drop lands just after it, before B's tombstone; and a
      // request that read the knowledge before B's tombstone puts the sentence B erases at the new generation (1).
      const raced = Layer.succeed(VectorSpaces, VectorSpaces.of({
        ...spaces,
        generation: (name) => Effect.tap(spaces.generation(name), () => Effect.orDie(Effect.andThen(
          spaces.drop(name),
          spaces.space(name, Generation.make(1)).put([{ key: VectorKey.make("embedded Person A has a parrot called Pip."), vector: [1, 0] }]),
        )).pipe(Effect.andThen(Ref.set(failing, true)))),
      }))
      // Then B's own drop fails, and B is not asked again.
      yield* Effect.flip(eraseOwnedSources(ownerA, [SourceId.make("s2")]).pipe(Effect.provide(raced)))
      yield* Ref.set(failing, false)
      const owed = owedDrop(yield* ownedKnowledgeJournal(ownerA))
      const finished = yield* finishOwnedErasures(ownerA)
      const keys = yield* spaces.keys(space, { limit: 10 })
      const again = yield* finishOwnedErasures(ownerA)
      return { owed, finished, keys: keys.keys, again, owedAfter: owedDrop(yield* ownedKnowledgeJournal(ownerA)) }
    }))
    expect<unknown>(result).toEqual({ owed: true, finished: { records: 0, dropped: true }, keys: [], again: { records: 0, dropped: false }, owedAfter: false })
  })

  test("a drop marks paid only the tombstones in the journal before it began: one stored after it stays owed", async () => {
    const result = await run((failing) => Effect.gen(function* () {
      const as = yield* talk(ownerA, "My friend Person A lives in Porto.", "Person A has a parrot called Pip.")
      yield* keepTurn(as, 1)
      yield* keepTurn(as, 2)
      const spaces = yield* VectorSpaces
      // The first erasure's drop, once made, lets a second owned erasure run before it marks what it paid: the second's
      // tombstone is stored after that drop, and its own drop fails.
      const once = yield* Ref.make(true)
      const context = yield* Effect.context<Sessions | JournalStorage | JournalErasure | Curator | VectorSpaces>()
      const second = Effect.andThen(Ref.set(failing, true), Effect.andThen(Effect.exit(eraseOwnedSources(ownerA, [SourceId.make("s1")])), Ref.set(failing, false))).pipe(Effect.provide(context))
      const late = Layer.succeed(VectorSpaces, VectorSpaces.of({
        ...spaces,
        drop: (name) => Effect.andThen(spaces.drop(name), Effect.flatMap(Ref.getAndSet(once, false), (first) => (first ? second : Effect.void))),
      }))
      yield* eraseOwnedSources(ownerA, [SourceId.make("s2")]).pipe(Effect.provide(late))
      const tombstones = (yield* ownedKnowledgeJournal(ownerA)).flatMap((event) => Option.toArray(dataOf(knowledgeTombstoneEvent, event)))
      return { owed: owedDrop(yield* ownedKnowledgeJournal(ownerA)), paid: tombstones.map((data) => data.dropped === true) }
    }))
    expect(result).toEqual({ owed: true, paid: [true, false] })
  })

  test("type-level: finishOwnedErasures needs Sessions, JournalErasure and VectorSpaces; finishErasures no VectorSpaces", () => {
    type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
    const owned: Same<Effect.Services<ReturnType<typeof finishOwnedErasures>>, Sessions | JournalErasure | VectorSpaces> = true
    const plain: Same<Effect.Services<ReturnType<typeof finishErasures>>, Sessions | JournalErasure> = true
    expect([owned, plain]).toEqual([true, true])
  })
})
