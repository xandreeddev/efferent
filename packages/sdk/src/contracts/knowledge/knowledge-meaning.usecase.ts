import { Array as Arr, Effect, Option, Result } from "effect"
import type { Context } from "effect"
import { Sessions } from "@xandreed/core"
import type { JournalStorageError, StoredEvent } from "@xandreed/core"
import type { EmbedFailed, Vector } from "../embedder/embedder.entity.js"
import { Embedder } from "../embedder/embedder.port.js"
import type { OwnerId } from "../erasure/erasure.entity.js"
import { SpaceName } from "../vector-store/vector-store.entity.js"
import type { VectorsRefused } from "../vector-store/vector-store.entity.js"
import { VectorSpaces } from "../vector-store/vector-spaces.port.js"
import { VectorStore } from "../vector-store/vector-store.port.js"
import { knowledgeTombstoneEvent } from "./knowledge.entity.js"
import { knowledgeOf, ownedKnowledgeId } from "./knowledge.entity.functions.js"
import { checkedMeaningOptions, checkedModel, forgottenTexts, meaningKey, meaningTexts, recallKnowledge } from "./knowledge-recall.entity.functions.js"
import type { Asked, FoundText, KnowledgeRecall, MeaningOptions, MeaningRecallOptions } from "./knowledge-recall.entity.js"
import { knowledgeJournal, ownedKnowledgeJournal } from "./knowledge.usecase.js"

type SessionsShape = Context.Service.Shape<typeof Sessions>
type StoreShape = Context.Service.Shape<typeof VectorStore>
type SpacesShape = Context.Service.Shape<typeof VectorSpaces>
type EmbedderShape = Context.Service.Shape<typeof Embedder>

/**
 * The most texts embedded in one call: a request that stops lands between two calls, and a service over the network
 * caps how many inputs one call may hold.
 */
const EMBED_CHUNK = 32

/**
 * How many times a recall reads the knowledge again when an erasure came while it embedded, before it gives up on that
 * read: each read is after the last erasure seen, so only erasures that keep coming exhaust it.
 */
const RECALL_READS = 4

/** The knowledge's generation as a journal holds it: how many erasures it took, each a tombstone (ADR 0048). */
const tombstonesIn = (events: ReadonlyArray<StoredEvent>): number =>
  events.filter((event) => event.name === knowledgeTombstoneEvent.name).length

/**
 * What one attempt at recall by meaning reads from: the knowledge's records, the vector store for this attempt, the
 * epoch they were read at, and how to check that epoch again after embedding (ADR 0048).
 */
export interface MeaningEpoch {
  readonly events: ReadonlyArray<StoredEvent>
  readonly store: StoreShape
  readonly epoch: string
  readonly epochNow: Effect.Effect<string, JournalStorageError>
}

/** Optional hooks a caller supplies around query embedding and `EmbedFailed` logging. */
export interface MeaningHooks {
  readonly queryVector?: (last: string, epoch: string, epochNow: Effect.Effect<string, JournalStorageError>) => Effect.Effect<Vector, EmbedFailed | JournalStorageError>
  readonly onEmbedFailed?: (failed: EmbedFailed) => Effect.Effect<void>
}

/** The shared knowledge session and its vector store at the current tombstone epoch. */
export const sharedMeaningEpoch = (sessions: SessionsShape, store: StoreShape): Effect.Effect<MeaningEpoch, JournalStorageError> => {
  const journal = Effect.provideService(knowledgeJournal, Sessions, sessions)
  return Effect.map(journal, (events) => ({
    events,
    store,
    epoch: `shared ${tombstonesIn(events)}`,
    epochNow: Effect.map(journal, (now) => `shared ${tombstonesIn(now)}`),
  }))
}

/**
 * One owner's knowledge session and their space in `VectorSpaces` at the current generation and tombstone epoch (ADRs
 * 0046, 0048 and 0049): the space's generation is read before the journal, and a space still holding a forgotten
 * sentence's digest key (`forgottenTexts`) is dropped before what stands is read and embedded again.
 */
export const ownedMeaningEpoch = Effect.fnUntraced(function* (
  sessions: SessionsShape,
  spaces: SpacesShape,
  owner: OwnerId,
  model: string,
): Effect.fn.Return<MeaningEpoch, JournalStorageError> {
  const name = SpaceName.make(ownedKnowledgeId(owner))
  const journal = Effect.provideService(ownedKnowledgeJournal(owner), Sessions, sessions)
  const epochOf = Effect.gen(function* () {
    const at = yield* Effect.orDie(spaces.generation(name))
    return `${name} ${at} ${tombstonesIn(yield* journal)}`
  })
  const read = Effect.gen(function* () {
    const at = yield* Effect.orDie(spaces.generation(name))
    return { at, events: yield* journal }
  })
  const first = yield* read
  const keys = yield* Effect.orDie(Effect.fromResult(Result.all(forgottenTexts(knowledgeOf(first.events)).map((text) => meaningKey(model, text)))))
  const kept = keys.length === 0 ? [] : yield* spaces.space(name, first.at).has(keys).pipe(Effect.orDie)
  const { at, events } = kept.length === 0
    ? first
    : yield* spaces.drop(name).pipe(
      Effect.andThen(read),
      Effect.catchTags({
        VectorsUnavailable: Effect.die,
        ErasureRefused: (refused) => Effect.as(
          Effect.logWarning(`forgotten vectors in ${name} could not be dropped during recall (${refused.message}); search stays restricted to standing candidates`),
          first,
        ),
      }),
    )
  return { events, store: spaces.space(name, at), epoch: `${name} ${at} ${tombstonesIn(events)}`, epochNow: epochOf }
})

/** An empty recall carrying `checked`'s weights and `model`'s meaning metadata when concurrent erasures exhausted every attempt. */
export const exhaustedMeaningRecall = (asked: Asked, checked: MeaningRecallOptions, model: string): KnowledgeRecall =>
  recallKnowledge(
    knowledgeOf([]),
    asked,
    checked,
    Option.some({
      model,
      pool: checked.pool,
      weights: checked.weights,
      floor: checked.floor,
      skipped: checked.weights.meaning > 0 ? Option.some("concurrent erasures moved the knowledge epoch on every recall attempt") : Option.none(),
      found: [],
    }),
  )

const embedQuery = (embedder: EmbedderShape, last: string): Effect.Effect<Vector, EmbedFailed> =>
  Effect.flatMap(embedder.embed([last], "query"), (vectors) => {
    const first = vectors[0]
    return first === undefined ? Effect.die(new Error("the embedder gave no vector for the last message")) : Effect.succeed(first)
  })

/**
 * Run recall by words and meaning over `readEpoch`, retrying up to `RECALL_READS` times when an erasure moves the
 * epoch while embedding. Returns `None` only when erasures moved the epoch on every attempt.
 */
export const recallByMeaningFrom = Effect.fnUntraced(function* (
  checked: MeaningRecallOptions,
  asked: () => Effect.Effect<Asked, JournalStorageError>,
  embedder: EmbedderShape,
  model: string,
  readEpoch: Effect.Effect<MeaningEpoch, JournalStorageError>,
  hooks: MeaningHooks = {},
): Effect.fn.Return<Option.Option<KnowledgeRecall>, JournalStorageError | VectorsRefused> {
  const unavailable = { VectorsUnavailable: Effect.die } as const
  const nearest = Effect.fnUntraced(function* (
    store: StoreShape,
    texts: ReadonlyArray<string>,
    last: string,
    epoch: string,
    epochNow: Effect.Effect<string, JournalStorageError>,
  ) {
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
    const query = hooks.queryVector === undefined ? yield* embedQuery(embedder, last) : yield* hooks.queryVector(last, epoch, epochNow)
    const found = yield* store.search(query, { limit: checked.pool, among: keys }).pipe(Effect.catchTags(unavailable))
    return found.flatMap(({ key, score }): ReadonlyArray<FoundText> =>
      Option.toArray(Option.map(Option.fromNullishOr(textOf.get(key)), (text) => ({ text, cosine: score }))))
  })

  const once = Effect.gen(function* () {
    const { events, store, epoch, epochNow } = yield* readEpoch
    const knowledge = knowledgeOf(events)
    const currentAsked = yield* asked()
    const texts = meaningTexts(knowledge)
    const none: { readonly found: ReadonlyArray<FoundText>; readonly skipped: Option.Option<string> } = { found: [], skipped: Option.none() }
    const willEmbed = checked.weights.meaning > 0 && currentAsked.last.trim().length > 0 && texts.length > 0
    const ranked = willEmbed
      ? yield* nearest(store, texts, currentAsked.last, epoch, epochNow).pipe(
        Effect.map((found) => Option.some({ found, skipped: Option.none<string>() })),
        Effect.catchTag("EmbedFailed", (failed) => Effect.as(
          hooks.onEmbedFailed === undefined
            ? Effect.logWarning(`recall by meaning is skipped: the embedder ${model} failed (${failed.message})`)
            : hooks.onEmbedFailed(failed),
          Option.some({ found: [], skipped: Option.some(failed.message) }),
        )),
        Effect.catchTag("VectorsRefused", (refused) => (refused.reason === "erased" ? Effect.succeed(Option.none()) : Effect.fail(refused))),
      )
      : Option.some(none)
    if (Option.isNone(ranked) || (willEmbed && (yield* epochNow) !== epoch)) return Option.none()
    return Option.some(recallKnowledge(knowledge, currentAsked, checked, Option.some({ model, pool: checked.pool, weights: checked.weights, floor: checked.floor, ...ranked.value })))
  })

  let recalled = Option.none<KnowledgeRecall>()
  for (let reads = 0; reads < RECALL_READS && Option.isNone(recalled); reads += 1) recalled = yield* once
  return recalled
})

const checkedInputs = (caller: string, options: MeaningOptions, embedderModel: string) =>
  Result.match(
    Result.all({
      checked: Result.mapError(checkedMeaningOptions(options), (problem) => problem.replace(/^withKnowledgeByMeaning/, caller)),
      model: Result.mapError(checkedModel(embedderModel), (problem) => problem.replace(/^withKnowledgeByMeaning/, caller)),
    }),
    { onFailure: (problem) => Effect.die(new Error(problem)), onSuccess: Effect.succeed },
  )

/**
 * Recall from the shared knowledge session by entities named, words (BM25) and meaning (vector cosine), outside a
 * `Memory` wrapper (ADRs 0023, 0025 and 0051): missing candidate sentences are embedded 32 a call and put into
 * `VectorStore` under `meaningKey`, `asked.last` is embedded as a query, and the three lists are fused by rank before
 * the walk by subject. An `EmbedFailed` skips the list by meaning (`meaning.skipped`) without failing the recall;
 * concurrent erasures re-read up to four times before answering empty. Invalid `options` or an embedder model name over
 * `MEANING_MODEL_LIMIT` characters is a defect of the call.
 *
 * @public
 */
export const recallKnowledgeByMeaning = Effect.fn("knowledge.recall_by_meaning")(function* (
  asked: Asked,
  options: MeaningOptions = {},
): Effect.fn.Return<KnowledgeRecall, JournalStorageError | VectorsRefused, Sessions | Embedder | VectorStore> {
  const sessions = yield* Sessions
  const embedder = yield* Embedder
  const store = yield* VectorStore
  const { checked, model } = yield* checkedInputs("recallKnowledgeByMeaning", options, embedder.model)
  const recalled = yield* recallByMeaningFrom(checked, () => Effect.succeed(asked), embedder, model, sharedMeaningEpoch(sessions, store))
  return Option.getOrElse(recalled, () => exhaustedMeaningRecall(asked, checked, model))
})

/**
 * Recall from `owner`'s knowledge session by entities named, words (BM25) and meaning (vector cosine in `owner`'s
 * space of `VectorSpaces`), outside a `Memory` wrapper (ADRs 0025, 0046, 0049 and 0051): a space still holding a
 * forgotten sentence's digest key is dropped first so what stands is embedded again, missing candidate sentences are
 * embedded 32 a call, `asked.last` is embedded as a query, and the three lists are fused by rank before the walk by
 * subject. An `EmbedFailed` skips the list by meaning (`meaning.skipped`) without failing the recall; concurrent
 * erasures re-read up to four times before answering empty.
 *
 * @public
 */
export const recallOwnedKnowledgeByMeaning = Effect.fn("knowledge.recall_owned_by_meaning")(function* (
  owner: OwnerId,
  asked: Asked,
  options: MeaningOptions = {},
): Effect.fn.Return<KnowledgeRecall, JournalStorageError | VectorsRefused, Sessions | Embedder | VectorSpaces> {
  const sessions = yield* Sessions
  const embedder = yield* Embedder
  const spaces = yield* VectorSpaces
  const { checked, model } = yield* checkedInputs("recallOwnedKnowledgeByMeaning", options, embedder.model)
  const recalled = yield* recallByMeaningFrom(checked, () => Effect.succeed(asked), embedder, model, ownedMeaningEpoch(sessions, spaces, owner, model))
  return Option.getOrElse(recalled, () => exhaustedMeaningRecall(asked, checked, model))
})
