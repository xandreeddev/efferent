import { Effect, Layer, Option, Predicate, Ref, Result } from "effect"
import type { Context } from "effect"
import { Sessions } from "@xandreed/core"
import type { JournalStorageError, OpenSession, StoredEvent } from "@xandreed/core"
import type { EmbedFailed, Vector } from "../../contracts/embedder/embedder.entity.js"
import { Embedder } from "../../contracts/embedder/embedder.port.js"
import { Generation } from "../../contracts/erasure/erasure.entity.js"
import type { OwnerId } from "../../contracts/erasure/erasure.entity.js"
import { mediaHashOf } from "../../contracts/media/media.entity.functions.js"
import { knowledgeOf } from "../../contracts/knowledge/knowledge.entity.functions.js"
import { exhaustedMeaningRecall, ownedMeaningEpoch, recallByMeaningFrom, sharedMeaningEpoch } from "../../contracts/knowledge/knowledge-meaning.usecase.js"
import type { MeaningEpoch } from "../../contracts/knowledge/knowledge-meaning.usecase.js"
import {
  askedOf, checkedKnowledgeOptions, checkedMeaningOptions, checkedModel, knowledgeNote, knowledgeRecalledOf, recallKnowledge,
} from "../../contracts/knowledge/knowledge-recall.entity.functions.js"
import { knowledgeRecalledEvent } from "../../contracts/knowledge/knowledge-recall.entity.js"
import type { KnowledgeOptions, MeaningOptions, MeaningRecallOptions } from "../../contracts/knowledge/knowledge-recall.entity.js"
import { conversationOwner, knowledgeJournal, ownedKnowledgeJournal } from "../../contracts/knowledge/knowledge.usecase.js"
import { Memory } from "../../contracts/memory/memory.port.js"
import { SpaceName } from "../../contracts/vector-store/vector-store.entity.js"
import { VectorSpaces } from "../../contracts/vector-store/vector-spaces.port.js"
import { VectorStore } from "../../contracts/vector-store/vector-store.port.js"

type SessionsShape = Context.Service.Shape<typeof Sessions>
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

type MeaningRead = (sessions: SessionsShape, session: OpenSession, model: string) => Effect.Effect<MeaningEpoch, JournalStorageError>

/** Recall by words and by meaning over what `read` gives, on top of the memory below. */
const meaningContext = (
  checked: MeaningRecallOptions,
  below: MemoryShape,
  sessions: SessionsShape,
  embedder: Context.Service.Shape<typeof Embedder>,
  read: MeaningRead,
) => Effect.gen(function* () {
  const model = yield* Result.match(checkedModel(embedder.model), { onFailure: (problem) => Effect.die(new Error(problem)), onSuccess: Effect.succeed })
  // The last message embedded in a turn, by its hash and never its words, its vector, and the store's generation it was
  // asked under: the steps of a turn ask with the same message.
  const lastAsked = yield* Ref.make(Option.none<{ readonly turn: string; readonly hash: string; readonly epoch: string; readonly vector: Vector }>())
  const warned = yield* Ref.make<ReadonlySet<string>>(new Set())
  const warnOnce = (failed: EmbedFailed) => Effect.flatMap(Ref.modify(warned, (seen): readonly [boolean, ReadonlySet<string>] => {
    const reason = reasonOf(failed)
    return seen.has(reason) || seen.size >= WARNED_REASONS ? [false, seen] : [true, new Set([...seen, reason])]
  }), (first) => (first
    ? Effect.logWarning(`recall by meaning is skipped: the embedder ${model} failed, so memories are found by their words alone until it works (${reasonOf(failed)})`)
    : Effect.void))
  const queryVector = (turn: string) => (last: string, epoch: string, epochNow: Effect.Effect<string, JournalStorageError>) => Effect.gen(function* () {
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
  return Memory.of({
    context: Effect.fnUntraced(function* (session) {
      const context = yield* below.context(session)
      const recalled = yield* recallByMeaningFrom(
        checked,
        () => Effect.map(session.journal, askedOf),
        embedder,
        model,
        read(sessions, session, model),
        { queryVector: queryVector(`${session.id} ${session.turn}`), onEmbedFailed: warnOnce },
      )
      const recall = Option.isSome(recalled) ? recalled.value : exhaustedMeaningRecall(askedOf(yield* session.journal), checked, model)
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
 * text, ADR 0049); those the store lacks are embedded as passages, 32 a call, and put; the last message alone is
 * embedded as a query, and the store is searched among those keys for `pool` of them. Vectors are an index of the
 * journal (ADR 0021): lost, they are made again from it the same way, and a host may put vectors made ahead under the
 * same keys. What was found goes to `recallKnowledge`, which fuses the three lists by `weights`; a weight of 0 turns a
 * list off, and with the list by meaning off nothing is embedded or searched. The walk by subject, the note
 * (`knowledgeNote`) and what is added are `withKnowledge`'s.
 *
 * @public
 */
export const withKnowledgeByMeaning = (options: MeaningOptions = {}) => {
  const checked = Result.getOrThrowWith(checkedMeaningOptions(options), (problem) => new Error(problem))
  return <E, R>(memory: Layer.Layer<Memory, E, R>): Layer.Layer<Memory, E, R | Sessions | Embedder | VectorStore> =>
    Layer.effect(Memory, Effect.gen(function* () {
      const store = yield* VectorStore
      return yield* meaningContext(checked, yield* Memory, yield* Sessions, yield* Embedder, (sessions) => sharedMeaningEpoch(sessions, store))
    })).pipe(Layer.provide(memory))
}

/**
 * `withKnowledgeByMeaning` for a host that serves many owners (ADRs 0046 and 0047): the knowledge read for each request
 * is the conversation's owner's (`conversationOwner`, then `ownedKnowledgeJournal`), and its vectors are kept in the
 * owner's space of `VectorSpaces`, named `ownedKnowledgeId(owner)`, never another's. It needs `VectorSpaces` where
 * `withKnowledgeByMeaning` needs a `VectorStore`; the options, the lists, the note, the event and what an embedder's
 * failure costs are its. A memory the person asked to forget (ended `asked`) keeps its vector until the space is
 * dropped (ADR 0049): a request that finds the owner's space still holding one (`forgottenTexts`) drops the space
 * before it reads, and embeds what stands again.
 *
 * @public
 */
export const withOwnedKnowledgeByMeaning = (options: MeaningOptions = {}) => {
  const checked = Result.getOrThrowWith(checkedMeaningOptions(options), (problem) => new Error(problem))
  return <E, R>(memory: Layer.Layer<Memory, E, R>): Layer.Layer<Memory, E, R | Sessions | Embedder | VectorSpaces> =>
    Layer.effect(Memory, Effect.gen(function* () {
      const spaces = yield* VectorSpaces
      return yield* meaningContext(checked, yield* Memory, yield* Sessions, yield* Embedder, (sessions, session, model) =>
        Effect.flatMap(ownerOf(sessions, session), Option.match({
          onNone: () => Effect.succeed({ events: [], store: spaces.space(SpaceName.make(NO_OWNER), Generation.make(0)), epoch: NO_OWNER, epochNow: Effect.succeed(NO_OWNER) }),
          onSome: (owner) => ownedMeaningEpoch(sessions, spaces, owner, model),
        })))
    })).pipe(Layer.provide(memory))
}
