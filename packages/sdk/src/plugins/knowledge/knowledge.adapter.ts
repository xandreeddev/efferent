import { Array as Arr, Effect, Layer, Option, Predicate, Ref, Result } from "effect"
import type { Context } from "effect"
import { Sessions } from "@xandreed/core"
import type { JournalStorageError, OpenSession, StoredEvent } from "@xandreed/core"
import type { EmbedFailed, Vector } from "../../contracts/embedder/embedder.entity.js"
import { Embedder } from "../../contracts/embedder/embedder.port.js"
import { Generation } from "../../contracts/erasure/erasure.entity.js"
import type { OwnerId } from "../../contracts/erasure/erasure.entity.js"
import { mediaHashOf } from "../../contracts/media/media.entity.functions.js"
import { knowledgeTombstoneEvent } from "../../contracts/knowledge/knowledge.entity.js"
import { knowledgeOf, ownedKnowledgeId } from "../../contracts/knowledge/knowledge.entity.functions.js"
import {
  askedOf, checkedKnowledgeOptions, checkedMeaningOptions, checkedModel, forgottenTexts, knowledgeNote, knowledgeRecalledOf, meaningKey, meaningTexts, recallKnowledge,
} from "../../contracts/knowledge/knowledge-recall.entity.functions.js"
import { knowledgeRecalledEvent } from "../../contracts/knowledge/knowledge-recall.entity.js"
import type { FoundText, KnowledgeOptions, MeaningOptions, MeaningRecallOptions } from "../../contracts/knowledge/knowledge-recall.entity.js"
import { conversationOwner, knowledgeJournal, ownedKnowledgeJournal } from "../../contracts/knowledge/knowledge.usecase.js"
import { Memory } from "../../contracts/memory/memory.port.js"
import { SpaceName } from "../../contracts/vector-store/vector-store.entity.js"
import { VectorSpaces } from "../../contracts/vector-store/vector-spaces.port.js"
import { VectorStore } from "../../contracts/vector-store/vector-store.port.js"

type SessionsShape = Context.Service.Shape<typeof Sessions>
type StoreShape = Context.Service.Shape<typeof VectorStore>
type MemoryShape = Context.Service.Shape<typeof Memory>

/** The space a request whose conversation is no person's would search: none, since it reads no knowledge to rank. */
const NO_OWNER = "plugin.knowledge/no-owner"

/** How a wrapper reads the knowledge a request recalls from: the shared knowledge session's, or the conversation's owner's. */
type KnowledgeRead = (sessions: SessionsShape, session: OpenSession) => Effect.Effect<ReadonlyArray<StoredEvent>, JournalStorageError>

/** The shared knowledge session's journal (ADR 0023). */
const sharedKnowledge: KnowledgeRead = (sessions) => Effect.provideService(knowledgeJournal, Sessions, sessions)

/**
 * The conversation's owner (ADR 0046), or none when its chain is refused (`OwnerRefused`: a session of another person
 * under its root, or a root that is no person's): no knowledge is read for it, and a warning says why.
 */
const ownerOf = (sessions: SessionsShape, session: OpenSession) => Effect.provideService(conversationOwner(session.id), Sessions, sessions).pipe(
  Effect.map(Option.some),
  Effect.catchTag("OwnerRefused", (refused) => Effect.as(Effect.logWarning(`no knowledge is recalled for session ${session.id}: ${refused.message}`), Option.none<OwnerId>())),
)

/** The knowledge of the conversation's owner (ADR 0046): its root's owner, and that owner's knowledge session. */
const ownersKnowledge: KnowledgeRead = (sessions, session) => Effect.flatMap(ownerOf(sessions, session), Option.match({
  onNone: () => Effect.succeed<ReadonlyArray<StoredEvent>>([]),
  onSome: (owner) => Effect.provideService(ownedKnowledgeJournal(owner), Sessions, sessions),
}))

/** Recall by words over the knowledge `read` gives, on top of the memory below. */
const byWords = (options: KnowledgeOptions, read: KnowledgeRead) => {
  const checked = Result.getOrThrowWith(checkedKnowledgeOptions(options), (problem) => new Error(problem))
  return <E, R>(memory: Layer.Layer<Memory, E, R>): Layer.Layer<Memory, E, R | Sessions> =>
    Layer.effect(Memory, Effect.gen(function* () {
      const below = yield* Memory
      const sessions = yield* Sessions
      return Memory.of({
        context: Effect.fnUntraced(function* (session) {
          const context = yield* below.context(session)
          const knowledge = knowledgeOf(yield* read(sessions, session))
          const recall = recallKnowledge(knowledge, askedOf(yield* session.journal), checked)
          const note = recall.sent.length === 0 ? Option.none<string>() : Option.some(knowledgeNote(recall.sent))
          yield* session.publish(knowledgeRecalledEvent, knowledgeRecalledOf(recall, checked, note))
            .pipe(Effect.ignoreCause({ log: "Warn", message: "what recall from the knowledge did could not be said" }))
          return Option.match(note, { onNone: () => context, onSome: (content) => [...context, { role: "user" as const, content }] })
        }),
      })
    })).pipe(Layer.provide(memory))
}

/**
 * A wrapper of `Memory` (ADR 0005, ADR 0023): for each request it reads the knowledge session (none is created),
 * chooses what is stored about what the conversation names (`recallKnowledge`: seeds from the last message, else the
 * turn before; memories about them and those the message's words reach, fused by rank; then a walk by subject), and
 * adds `knowledgeNote` of them, last, after the context the memory below returned. No model is called and nothing is
 * embedded. The conversation is read from its journal (`askedOf`), never from the context. Nothing is stored, and
 * with nothing to send nothing is added.
 *
 * What it did is said live for every request, `plugin.knowledge.recalled` (`knowledgeRecalledOf`); a listener that
 * fails is logged and costs the request nothing. Options that are none are refused here, where they are written: it
 * throws, as a definition does.
 *
 * @public
 */
export const withKnowledge = (options: KnowledgeOptions = {}) => byWords(options, sharedKnowledge)

/**
 * `withKnowledge` for a host that serves many owners (ADR 0046): the knowledge read for each request is the
 * conversation's owner's (`conversationOwner`, then `ownedKnowledgeJournal`), never another's, and none is created.
 * The owner is read from the conversation's sessions, so no host value can point recall at another owner's knowledge:
 * a host curates into `ownedKnowledgeSession(conversationOwner(conversation))`, and the two agree. The options, the
 * lists, the note and the event are `withKnowledge`'s.
 *
 * @public
 */
export const withOwnedKnowledge = (options: KnowledgeOptions = {}) => byWords(options, ownersKnowledge)

/**
 * The most texts embedded in one call: a request that stops lands between two calls, and a service over the network
 * caps how many inputs one call may hold.
 */
const EMBED_CHUNK = 32

/** The most distinct reasons one layer warns of an embedder's failure for: past them it goes on, and says no more. */
const WARNED_REASONS = 32

/**
 * What an embedder's failure is, for its warning to be said once: its cause's tag and that cause's reason's
 * (`AiError/AuthenticationError`, `ModelSpendExceeded`), so the same refusal of every request is one reason whatever
 * its words; else its words.
 */
const reasonOf = (failed: EmbedFailed): string => {
  const cause: unknown = failed.cause
  const tags = [cause, Predicate.hasProperty(cause, "reason") ? cause.reason : undefined]
    .flatMap((value) => (Predicate.hasProperty(value, "_tag") && Predicate.isString(value._tag) ? [value._tag] : []))
  return tags.length > 0 ? tags.join("/") : failed.message
}

/**
 * What a request recalls by meaning from: the knowledge's records, the store its vectors are kept in, and the epoch they
 * were read at (`epoch`: the store's generation, read before the records, and the knowledge's, the count of its
 * tombstones), and how to read it again (`epochNow`): what the layer keeps for a request is kept for that epoch, and
 * only while it is still the store's; a request whose epoch moved while it embedded reads again (ADR 0048).
 */
type MeaningRead = (sessions: SessionsShape, session: OpenSession, model: string) => Effect.Effect<{
  readonly events: ReadonlyArray<StoredEvent>
  readonly store: StoreShape
  readonly epoch: string
  readonly epochNow: Effect.Effect<string, JournalStorageError>
}, JournalStorageError>

/** The knowledge's generation as a journal holds it: how many erasures it took, each a tombstone (ADR 0048). */
const tombstonesIn = (events: ReadonlyArray<StoredEvent>): number => events.filter((event) => event.name === knowledgeTombstoneEvent.name).length

/**
 * How many times a request reads the knowledge again when an erasure came while it embedded, before it recalls
 * nothing: each read is after the last erasure seen, so only erasures that keep coming exhaust it.
 */
const RECALL_READS = 4

/** Recall by words and by meaning over what `read` gives, on top of the memory below. */
const meaningContext = (
  checked: MeaningRecallOptions,
  below: MemoryShape,
  sessions: SessionsShape,
  embedder: Context.Service.Shape<typeof Embedder>,
  read: MeaningRead,
) => Effect.gen(function* () {
  const model = yield* Result.match(checkedModel(embedder.model), { onFailure: (problem) => Effect.die(new Error(problem)), onSuccess: Effect.succeed })
  const unavailable = { VectorsUnavailable: Effect.die } as const
  // The last message embedded in a turn, by its hash and never its words, its vector, and the store's generation it was
  // asked under: the steps of a turn ask with the same message.
  const lastAsked = yield* Ref.make(Option.none<{ readonly turn: string; readonly hash: string; readonly epoch: string; readonly vector: Vector }>())
  const warned = yield* Ref.make<ReadonlySet<string>>(new Set())
  /** Warn of an embedder's failure the first time its reason is met, at most `WARNED_REASONS` reasons. */
  const warnOnce = (failed: EmbedFailed) => Effect.flatMap(Ref.modify(warned, (seen): readonly [boolean, ReadonlySet<string>] => {
    const reason = reasonOf(failed)
    return seen.has(reason) || seen.size >= WARNED_REASONS ? [false, seen] : [true, new Set([...seen, reason])]
  }), (first) => (first
    ? Effect.logWarning(`recall by meaning is skipped: the embedder ${model} failed, so memories are found by their words alone until it works (${reasonOf(failed)})`)
    : Effect.void))
  /**
   * The last message's vector: kept for the steps of one turn while the message and the store's generation are the
   * same, else embedded as a query. An erasure moves the generation (ADR 0048): what was kept under an earlier one is
   * dropped at the next request, never used, and a vector whose embedding ends after the generation moved is not kept.
   */
  const queryVector = (turn: string, last: string, epoch: string, epochNow: Effect.Effect<string, JournalStorageError>) => Effect.gen(function* () {
    const hash = mediaHashOf(new TextEncoder().encode(last))
    const kept = yield* Ref.modify(lastAsked, (one) => {
      const current = Option.filter(one, (entry) => entry.epoch === epoch)
      return [Option.filter(current, (entry) => entry.turn === turn && entry.hash === hash), current] as const
    })
    if (Option.isSome(kept)) return kept.value.vector
    const vector = (yield* embedder.embed([last], "query"))[0]
    if (vector === undefined) return yield* Effect.die(new Error("the embedder gave no vector for the last message"))
    const still = (yield* epochNow) === epoch
    yield* Ref.set(lastAsked, still ? Option.some({ turn, hash, epoch, vector }) : Option.none())
    return vector
  })
  /** The texts nearest the last message among those given, `pool` of them: what is missing embedded and put first. */
  const nearest = Effect.fnUntraced(function* (store: StoreShape, texts: ReadonlyArray<string>, last: string, turn: string, epoch: string, epochNow: Effect.Effect<string, JournalStorageError>) {
    // Every key is made from a model checked where the layer was built and a text the journal held to its limit.
    const keyed = yield* Effect.orDie(Effect.fromResult(Result.all(texts.map((text) => Result.map(meaningKey(model, text), (key) => ({ text, key }))))))
    const keys = keyed.map(({ key }) => key)
    const textOf = new Map(keyed.map(({ text, key }) => [key, text]))
    const stored = new Set(yield* store.has(keys).pipe(Effect.catchTags(unavailable)))
    const missing = keyed.filter(({ key }) => !stored.has(key))
    yield* Effect.forEach(Arr.chunksOf(missing, EMBED_CHUNK), (chunk) => Effect.gen(function* () {
      const vectors = yield* embedder.embed(chunk.map(({ text }) => text), "passage")
      if (vectors.length !== chunk.length) return yield* Effect.die(new Error(`the embedder gave ${vectors.length} vectors for ${chunk.length} texts`))
      yield* store.put(chunk.map(({ key }, at) => ({ key, vector: vectors[at] ?? [] }))).pipe(Effect.catchTags(unavailable))
    }), { concurrency: 1, discard: true })
    const asked = yield* queryVector(turn, last, epoch, epochNow)
    const found = yield* store.search(asked, { limit: checked.pool, among: keys }).pipe(Effect.catchTags(unavailable))
    return found.flatMap(({ key, score }): ReadonlyArray<FoundText> => Option.toArray(Option.map(Option.fromNullishOr(textOf.get(key)), (text) => ({ text, cosine: score }))))
  })
  /**
   * What recall makes of the knowledge as one read gives it: none when it must read again, the knowledge erased while
   * it embedded (ADR 0048: the epoch moved, so what it read may hold what was erased), or nothing to recall.
   */
  const recallOnce = Effect.fnUntraced(function* (session: OpenSession) {
    const { events, store, epoch, epochNow } = yield* read(sessions, session, model)
    const knowledge = knowledgeOf(events)
    const asked = askedOf(yield* session.journal)
    const texts = meaningTexts(knowledge)
    const none: { readonly found: ReadonlyArray<FoundText>; readonly skipped: Option.Option<string> } = { found: [], skipped: Option.none() }
    // An embedder that fails (a model not loaded, a service down or over its budget) costs the request the list by
    // meaning, and nothing else: recall runs by its other lists, and the event says why. A space dropped while the
    // request read it (ADR 0046: the knowledge was erased meanwhile) refuses the put, and the request reads again.
    const ranked = checked.weights.meaning > 0 && asked.last.trim().length > 0 && texts.length > 0
      ? yield* nearest(store, texts, asked.last, `${session.id} ${session.turn}`, epoch, epochNow).pipe(
        Effect.map((found) => Option.some({ found, skipped: Option.none<string>() })),
        Effect.catchTag("EmbedFailed", (failed) => Effect.as(warnOnce(failed), Option.some({ found: [], skipped: Option.some(failed.message) }))),
        Effect.catchTag("VectorsRefused", (refused) => (refused.reason === "erased" ? Effect.succeed(Option.none()) : Effect.fail(refused))),
      )
      : Option.some(none)
    // Checked after the embedding and before the answer: a request paused while it embedded never answers from a read
    // an erasure came after.
    if (Option.isNone(ranked) || (yield* epochNow) !== epoch) return Option.none()
    return Option.some(recallKnowledge(knowledge, asked, checked, Option.some({ model, pool: checked.pool, weights: checked.weights, floor: checked.floor, ...ranked.value })))
  })
  return Memory.of({
    context: Effect.fnUntraced(function* (session) {
      const context = yield* below.context(session)
      let recalled = Option.none<ReturnType<typeof recallKnowledge>>()
      for (let reads = 0; reads < RECALL_READS && Option.isNone(recalled); reads += 1) recalled = yield* recallOnce(session)
      // Erasures that kept coming while it read: nothing is recalled for this request.
      if (Option.isNone(recalled)) return context
      const recall = recalled.value
      const note = recall.sent.length === 0 ? Option.none<string>() : Option.some(knowledgeNote(recall.sent))
      yield* session.publish(knowledgeRecalledEvent, knowledgeRecalledOf(recall, checked, note))
        .pipe(Effect.ignoreCause({ log: "Warn", message: "what recall from the knowledge did could not be said" }))
      return Option.match(note, { onNone: () => context, onSome: (content) => [...context, { role: "user" as const, content }] })
    }),
  })
})

/**
 * A wrapper of `Memory` (ADRs 0005, 0023 and 0025): `withKnowledge`, with a third list, ranked by meaning, fused by
 * rank with the list about a seed and the list the message's words reach. It needs an `Embedder` and a `VectorStore`
 * beside `Sessions`.
 *
 * For each request, when the list by meaning has a weight above 0, the last message is not empty and something can be
 * ranked: the texts of the memories recall can rank (`meaningTexts`: those that stand, and those ended as `changed`
 * into one that stands) are keyed by the embedder's model and the text's SHA-256 (`meaningKey`, never an id or the
 * text, ADR 0049); those the store
 * lacks are embedded as passages, 32 a call, and put; the last message alone is embedded as a query, and the store is
 * searched among those keys for `pool` of them. Vectors are an index of the journal (ADR 0021): lost, they are made
 * again from it the same way, and a host may put vectors made ahead under the same keys. What was found goes to
 * `recallKnowledge`, which fuses the three lists by `weights`; a weight of 0 turns a list off, and with the list by
 * meaning off nothing is embedded or searched. The walk by subject, the note (`knowledgeNote`) and what is added are
 * `withKnowledge`'s.
 *
 * What it did is said live for every request, `plugin.knowledge.recalled`, with each memory's place and cosine in the
 * list by meaning and the embedder's model; a listener that fails is logged and costs the request nothing. An
 * embedder that fails (`EmbedFailed`, for a passage or the message: a model not loaded yet, a service down or refused
 * by a spend cap) does not fail the context: the list by meaning is skipped for that request, recall runs by the other
 * lists as weighted, and the event says why (`meaning.skipped`). So that an embedder that never works (a wrong key, a
 * model with no price) is seen, the layer logs a warning the first time each reason fails it (by the failure's cause
 * and that cause's reason, else its words; at most 32 reasons a layer), and nothing more for it after.
 *
 * The last message's vector is kept by the layer for the turn it was asked in, while the message is the same: the steps
 * of one turn, each asking for a context, embed it once; the next turn embeds its own, the same words included. Passages are embedded 32 a call and each call's vectors put as it returns, so a call that
 * fails leaves those before it stored, and the next request embeds only what is still missing. A store that refuses (`VectorsRefused`) fails the
 * context as it is; a store whose medium fails (`VectorsUnavailable`) is a defect, as its port says. A `floor` leaves
 * out of the list by meaning every text whose cosine is under it. Options that are none are refused here, where they are written, and an embedder's model name that
 * cannot key a vector (more than `MEANING_MODEL_LIMIT` characters) where the layer is built.
 *
 * @public
 */
export const withKnowledgeByMeaning = (options: MeaningOptions = {}) => {
  const checked = Result.getOrThrowWith(checkedMeaningOptions(options), (problem) => new Error(problem))
  return <E, R>(memory: Layer.Layer<Memory, E, R>): Layer.Layer<Memory, E, R | Sessions | Embedder | VectorStore> =>
    Layer.effect(Memory, Effect.gen(function* () {
      const store = yield* VectorStore
      // The knowledge's generation is its epoch: the shared store is never dropped, and an erasure stops recalling a text.
      return yield* meaningContext(checked, yield* Memory, yield* Sessions, yield* Embedder, (sessions, session) => Effect.map(sharedKnowledge(sessions, session), (events) => ({
        events,
        store,
        epoch: `shared ${tombstonesIn(events)}`,
        epochNow: Effect.map(sharedKnowledge(sessions, session), (now) => `shared ${tombstonesIn(now)}`),
      })))
    })).pipe(Layer.provide(memory))
}

/**
 * `withKnowledgeByMeaning` for a host that serves many owners (ADRs 0046 and 0047): the knowledge read for each request
 * is the conversation's owner's (`conversationOwner`, then `ownedKnowledgeJournal`), and its vectors are kept in the
 * owner's space of `VectorSpaces`, named `ownedKnowledgeId(owner)`, never another's. It needs `VectorSpaces` where
 * `withKnowledgeByMeaning` needs a `VectorStore`; the options, the lists, the note, the event and what an embedder's
 * failure costs are its. A memory the person asked to forget (ended `asked`) keeps its vector until the space is
 * dropped (ADR 0049): a request that finds the owner's space still holding one (`forgottenTexts`) drops the space
 * before it reads, and embeds what stands again. So a forgotten sentence's vector lasts until the owner's next request
 * by meaning; a plain `VectorStore` (`withKnowledgeByMeaning`) has no drop, and keeps it.
 *
 * @public
 */
export const withOwnedKnowledgeByMeaning = (options: MeaningOptions = {}) => {
  const checked = Result.getOrThrowWith(checkedMeaningOptions(options), (problem) => new Error(problem))
  return <E, R>(memory: Layer.Layer<Memory, E, R>): Layer.Layer<Memory, E, R | Sessions | Embedder | VectorSpaces> =>
    Layer.effect(Memory, Effect.gen(function* () {
      const spaces = yield* VectorSpaces
      // The space's generation is read before the owner's knowledge, so a put made from knowledge an erasure took out
      // meanwhile is refused (ADR 0046): the erasure redacts the journal, then drops the space.
      return yield* meaningContext(checked, yield* Memory, yield* Sessions, yield* Embedder, (sessions, session, model) => Effect.flatMap(ownerOf(sessions, session), Option.match({
        onNone: () => Effect.succeed({ events: [], store: spaces.space(SpaceName.make(NO_OWNER), Generation.make(0)), epoch: NO_OWNER, epochNow: Effect.succeed(NO_OWNER) }),
        onSome: (owner) => Effect.gen(function* () {
          const name = SpaceName.make(ownedKnowledgeId(owner))
          const journal = Effect.provideService(ownedKnowledgeJournal(owner), Sessions, sessions)
          // The space's generation, then the knowledge's, as the first read takes them.
          const epochOf = Effect.gen(function* () {
            const at = yield* Effect.orDie(spaces.generation(name))
            return `${name} ${at} ${tombstonesIn(yield* journal)}`
          })
          const read = Effect.gen(function* () {
            const at = yield* Effect.orDie(spaces.generation(name))
            return { at, events: yield* journal }
          })
          const first = yield* read
          // A memory a person asked to forget keeps its vector until the space is dropped (ADR 0049): the space holding
          // one is dropped here, at the request after the forgetting, and what stands is embedded again.
          const keys = yield* Effect.orDie(Effect.fromResult(Result.all(forgottenTexts(knowledgeOf(first.events)).map((text) => meaningKey(model, text)))))
          const kept = keys.length === 0 ? [] : yield* spaces.space(name, first.at).has(keys).pipe(Effect.orDie)
          const { at, events } = kept.length === 0 ? first : yield* Effect.andThen(spaces.drop(name).pipe(Effect.orDie), read)
          return { events, store: spaces.space(name, at), epoch: `${name} ${at} ${tombstonesIn(events)}`, epochNow: epochOf }
        }),
      })))
    })).pipe(Layer.provide(memory))
}
