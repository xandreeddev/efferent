import { Context } from "effect"
import type { Effect } from "effect"
import type { Vector } from "../embedder/embedder.entity.js"
import type { ErasureRefused, Generation, OwnerId } from "../erasure/erasure.entity.js"
import type { FoundPassage, PassageEntry, PassageSearch, PassageSource, PassagesRefused, PassagesUnavailable } from "./passages.entity.js"

/**
 * Passages of documents a host keeps for its owners (ADR 0047), found by meaning and by words: an index of documents
 * (attachments, pages), made again from them, never the agent's state. No owner's passages are found, listed or
 * erased through another's. An owner is an `OwnerId` (well-formed, so no two owners are stored as one), and a store
 * keys what it keeps of an owner's erasures by the owner's hash (`ownerKeyOf`), never by the owner's name.
 *
 * - `generation(owner)`: how many times an erasure took passages of the owner out (`Generation`, 0 before the first).
 * - `put(owner, source, model, entries, at)`: the source's passages, in order (places from 0), replacing every
 *   passage it had; whole or nothing. Each vector was made by `model`, which is kept beside it: vectors of one model
 *   are compared only with that model's, and an owner's vectors of one model are of one length, the first put's, until
 *   none of that model is left (ADR 0048: a source put again keeps it too). A text that is no
 *   `PassageText`, numbers that are no vector, vectors of another length than the put's first or the owner's of that
 *   model, and a model with no name are refused (`PassagesRefused`), and the source keeps what it
 *   had; so is a put when the owner's generation is no longer `at` (`erased`): a writer reads the generation before it
 *   reads the document, so nothing erased while it worked is put back.
 * - `nearest(owner, model, vector, { limit, sources? })`: the passages of that model whose vectors are most alike by
 *   cosine (0 for a vector of zeros), best first, ties by source in code-unit order then place, at most `limit`. A
 *   vector of another length than the owner's of that model, and a limit that is none, are refused. The length is
 *   read with the passages it measures, never across a put.
 * - `matching(owner, words, { limit, sources? })`: the passages that hold any of `words`, compared without case, by
 *   the store's own score, one that holds more of the words before one that holds fewer, none that holds none.
 * - `hybrid`: nearest and matching together from one snapshot. Neither a replacement nor an erase may fall
 *   between the two rankings. The limit and source filter apply independently to each.
 * - `sources(owner)`: the owner's sources that have passages, in code-unit order.
 * - `erase(owner, source?)`: the source's passages removed, or, with no source, every passage of the owner, and the
 *   owner's generation one more, in one step no put of the owner is decided across.
 *
 * A store that cannot erase where it is asked refuses with nothing changed (`ErasureRefused`, ADR 0048: Postgres
 * inside a host's transaction above READ COMMITTED).
 * A medium that fails is `PassagesUnavailable`, a defect of the caller's call. `passageStoreConformance` is the
 * contract as runnable checks.
 *
 * @public
 */
export class PassageStore extends Context.Service<PassageStore, {
  readonly generation: (owner: OwnerId) => Effect.Effect<Generation, PassagesUnavailable>
  readonly put: (owner: OwnerId, source: PassageSource, model: string, entries: ReadonlyArray<PassageEntry>, at: Generation) => Effect.Effect<void, PassagesRefused | PassagesUnavailable>
  readonly nearest: (owner: OwnerId, model: string, vector: Vector, search: PassageSearch) => Effect.Effect<ReadonlyArray<FoundPassage>, PassagesRefused | PassagesUnavailable>
  readonly matching: (owner: OwnerId, words: string, search: PassageSearch) => Effect.Effect<ReadonlyArray<FoundPassage>, PassagesRefused | PassagesUnavailable>
  readonly hybrid: (owner: OwnerId, model: string, vector: Vector, words: string, search: PassageSearch) => Effect.Effect<{
    readonly meaning: ReadonlyArray<FoundPassage>
    readonly words: ReadonlyArray<FoundPassage>
  }, PassagesRefused | PassagesUnavailable>
  readonly sources: (owner: OwnerId) => Effect.Effect<ReadonlyArray<PassageSource>, PassagesUnavailable>
  readonly erase: (owner: OwnerId, source?: PassageSource) => Effect.Effect<void, PassagesUnavailable | ErasureRefused>
}>()("@xandreed/sdk/PassageStore") {}
