import { Array as Arr, Effect, Option, Result } from "effect"
import { Embedder } from "../embedder/embedder.port.js"
import type { OwnerId } from "../erasure/erasure.entity.js"
import type { FindPassagesOptions, FoundPassages, PassageSource, PassageSplit } from "./passages.entity.js"
import { checkedFind, fusedPassages, passagesOf } from "./passages.entity.functions.js"
import { PassageStore } from "./passages.port.js"

/** The most texts embedded in one call, as recall by meaning embeds them. */
const EMBED_CHUNK = 32

/** A store's failing medium is a defect of the call, as the port says. */
const unavailable = { PassagesUnavailable: Effect.die } as const

/**
 * Index a document's text for its owner (ADR 0047): cut into passages (`passagesOf`, options that are none a defect
 * here), each embedded as a `passage`, 32 a call, then all of them put under `source` in one step, replacing what the
 * source had. A failure before the put (`EmbedFailed`, an embedder that gives another count of vectors) leaves the
 * source as it was. A text of white space alone leaves the source with no passage. Each passage is put with where it
 * sits in `text` (ADR 0049), which a search gives back. It gives how many passages it put.
 * Pass an Effect that reads the document for work queued or retried later. Its read takes place after the
 * generation check. A string is a fresh document supplied by the caller when indexing starts.
 * The owner's generation is read before anything is embedded and the put carries it: an erasure of the owner's
 * passages while the text is embedded has the put refused (`PassagesRefused`, `erased`), so the erased is not put back.
 *
 * @public
 */
export const indexPassages = Effect.fn("passages.index")(function* <E = never, R = never>(owner: OwnerId, source: PassageSource, document: string | Effect.Effect<string, E, R>, split: PassageSplit = {}) {
  const embedder = yield* Embedder
  const store = yield* PassageStore
  const at = yield* store.generation(owner).pipe(Effect.catchTags(unavailable))
  const text = typeof document === "string" ? document : yield* document
  const pieces = yield* Result.match(passagesOf(text, split), { onFailure: (problem) => Effect.die(new Error(problem)), onSuccess: Effect.succeed })
  const vectors = yield* Effect.forEach(Arr.chunksOf(pieces.map((piece) => piece.text), EMBED_CHUNK), (chunk) => Effect.flatMap(embedder.embed(chunk, "passage"), (made) => made.length === chunk.length
    ? Effect.succeed(made)
    : Effect.die(new Error(`the embedder gave ${made.length} vectors for ${chunk.length} passages`))), { concurrency: 1 })
  const flat = vectors.flat()
  yield* store.put(owner, source, embedder.model, pieces.map((piece, place) => ({ ...piece, vector: flat[place] ?? [] })), at).pipe(Effect.catchTags(unavailable))
  return pieces.length
})

/**
 * Find an owner's passages for a query (ADR 0047): `pool` passages by meaning (the query embedded as a `query`,
 * searched among the embedder's model's vectors) and `pool` by words (`matching`), fused by rank, `1 / (10 + p)` for
 * each list a passage is in, the first `limit`. An embedder that fails (`EmbedFailed`) costs the list by meaning, not
 * the search: it is found by words, and `skipped` says why. A blank query finds nothing. Options that are none are a
 * defect here.
 *
 * @public
 */
export const findPassages = Effect.fn("passages.find")(function* (owner: OwnerId, query: string, options: FindPassagesOptions = {}) {
  const checked = yield* Result.match(checkedFind(options), { onFailure: (problem) => Effect.die(new Error(problem)), onSuccess: Effect.succeed })
  if (query.trim().length === 0) return { found: [], skipped: Option.none() } satisfies FoundPassages
  const embedder = yield* Embedder
  const store = yield* PassageStore
  const search = { limit: checked.pool, ...(checked.sources === undefined ? {} : { sources: checked.sources }) }
  const embedded = yield* Effect.result(embedder.embed([query], "query"))
  if (Result.isFailure(embedded)) {
    const words = yield* store.matching(owner, query, search).pipe(Effect.catchTags(unavailable))
    return { found: fusedPassages([], words, checked.limit), skipped: Option.some(embedded.failure.message) } satisfies FoundPassages
  }
  const queryVector = embedded.success[0]
  if (embedded.success.length !== 1 || queryVector === undefined) {
    return yield* Effect.die(new Error(`the embedder gave ${embedded.success.length} vectors for 1 query`))
  }
  const { meaning, words } = yield* store.hybrid(owner, embedder.model, queryVector, query, search).pipe(Effect.catchTags(unavailable))
  return { found: fusedPassages(meaning, words, checked.limit), skipped: Option.none<string>() } satisfies FoundPassages
})
