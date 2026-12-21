import { Effect, Layer, Option, Ref } from "effect"
import type { Vector } from "../../contracts/embedder/embedder.entity.js"
import { Generation } from "../../contracts/erasure/erasure.entity.js"
import { VectorsRefused } from "../../contracts/vector-store/vector-store.entity.js"
import type { SpaceName, VectorKey } from "../../contracts/vector-store/vector-store.entity.js"
import { keysPageOf, ranked, refusedKeys, refusedPut, refusedSearch } from "../../contracts/vector-store/vector-store.entity.functions.js"
import { VectorSpaces } from "../../contracts/vector-store/vector-spaces.port.js"
import { VectorStore } from "../../contracts/vector-store/vector-store.port.js"

/** What a store holds: its vectors' length, once it keeps one, and each vector under its key. */
interface Held {
  readonly dimension: Option.Option<number>
  readonly vectors: ReadonlyMap<VectorKey, Vector>
}

const EMPTY: Held = { dimension: Option.none(), vectors: new Map() }

/** How a put is decided over what is held, and what is held after it. */
type Decide = (now: Held) => readonly [Effect.Effect<void, VectorsRefused>, Held]

/** A store over one `Held`, read through `get` and changed through `modify`: a put decided and kept in one step. */
const storeOver = (get: Effect.Effect<Held>, modify: (decide: Decide) => Effect.Effect<Effect.Effect<void, VectorsRefused>>) => VectorStore.of({
  put: (entries) => Effect.flatten(modify((now): readonly [Effect.Effect<void, VectorsRefused>, Held] =>
    Option.match(refusedPut(now.dimension, entries), {
      onSome: (refused) => [Effect.fail(refused), now],
      onNone: () => {
        const first = entries[0]
        if (first === undefined) return [Effect.void, now]
        const vectors = new Map(now.vectors)
        for (const { key, vector } of entries) vectors.set(key, [...vector])
        return [Effect.void, { dimension: Option.some(first.vector.length), vectors }]
      },
    }))),
  search: (vector, options) => Effect.flatMap(get, (now) => Option.match(refusedSearch(now.dimension, vector, options), {
    onSome: (refused) => Effect.fail(refused),
    onNone: () => Effect.succeed(ranked(now.vectors, vector, options)),
  })),
  has: (keys) => Effect.map(get, (now) => {
    const seen = new Set<VectorKey>()
    return keys.filter((key) => {
      if (seen.has(key) || !now.vectors.has(key)) return false
      seen.add(key)
      return true
    })
  }),
})

/**
 * A store of vectors in memory (ADR 0021): `VectorStore` over a map, gone when the layer's scope closes, which is
 * what an index of the journal may be: lost, it is made again. Each build is a store of its own. A put is one
 * `Ref.modify`: what it refuses and what it keeps are decided in one step, whole or nothing.
 *
 * @public
 */
export const inMemoryVectors = (): Layer.Layer<VectorStore> =>
  Layer.effect(VectorStore, Effect.map(Ref.make<Held>(EMPTY), (held) => storeOver(Ref.get(held), (decide) => Ref.modify(held, decide))))

/** A space: what it holds, and how many times it was dropped. */
interface Space {
  readonly held: Held
  readonly generation: Generation
}

const NEW_SPACE: Space = { held: EMPTY, generation: Generation.make(0) }

/** A put into a space dropped since `at`, refused: it keeps nothing. */
const erasedSince = (name: SpaceName, at: Generation) =>
  new VectorsRefused({ reason: "erased", message: `The space ${name} was dropped since generation ${at} was read: nothing of this put was kept.` })

/**
 * Spaces of vectors in memory (ADR 0047): `VectorSpaces` over a map of spaces in one `Ref`, gone when the layer's
 * scope closes. Each space is a store as `inMemoryVectors` keeps one, with its generation; a put checks the
 * generation and keeps its entries in one change, and a drop empties the space and counts one more in one change. A
 * page of a space's keys is read in one step and ordered by code points (ADR 0049).
 *
 * @public
 */
export const inMemoryVectorSpaces = (): Layer.Layer<VectorSpaces> =>
  Layer.effect(VectorSpaces, Effect.map(Ref.make<ReadonlyMap<SpaceName, Space>>(new Map()), (spaces) => VectorSpaces.of({
    generation: (name) => Effect.map(Ref.get(spaces), (all) => (all.get(name) ?? NEW_SPACE).generation),
    // The generation is checked in the step that keeps the put: no drop comes between them.
    space: (name, at) => storeOver(
      Effect.map(Ref.get(spaces), (all) => (all.get(name) ?? NEW_SPACE).held),
      (decide) => Ref.modify(spaces, (all): readonly [Effect.Effect<void, VectorsRefused>, ReadonlyMap<SpaceName, Space>] => {
        const space = all.get(name) ?? NEW_SPACE
        if (space.generation !== at) return [Effect.fail(erasedSince(name, at)), all]
        const [answer, held] = decide(space.held)
        return held === space.held ? [answer, all] : [answer, new Map([...all, [name, { ...space, held }]])]
      }),
    ),
    drop: (name) => Ref.update(spaces, (all) => new Map([...all, [name, { held: EMPTY, generation: Generation.make((all.get(name) ?? NEW_SPACE).generation + 1) }]])),
    keys: (name, request) => Option.match(refusedKeys(request), {
      onSome: (refused) => Effect.fail(refused),
      onNone: () => Effect.map(Ref.get(spaces), (all) => keysPageOf((all.get(name) ?? NEW_SPACE).held.vectors.keys(), request)),
    }),
  })))
