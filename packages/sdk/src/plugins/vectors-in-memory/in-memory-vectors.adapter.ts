import { Effect, Layer, Option, Ref } from "effect"
import type { Vector } from "../../contracts/embedder/embedder.entity.js"
import type { SpaceName, VectorKey, VectorsRefused } from "../../contracts/vector-store/vector-store.entity.js"
import { ranked, refusedPut, refusedSearch } from "../../contracts/vector-store/vector-store.entity.functions.js"
import { VectorSpaces } from "../../contracts/vector-store/vector-spaces.port.js"
import { VectorStore } from "../../contracts/vector-store/vector-store.port.js"

/** What a store holds: its vectors' length, once it keeps one, and each vector under its key. */
interface Held {
  readonly dimension: Option.Option<number>
  readonly vectors: ReadonlyMap<VectorKey, Vector>
}

const EMPTY: Held = { dimension: Option.none(), vectors: new Map() }

/** A store over one `Held`, read and changed through `get` and `modify`: a put decided and kept in one step. */
const storeOver = (get: Effect.Effect<Held>, modify: <A>(change: (now: Held) => readonly [A, Held]) => Effect.Effect<A>) => VectorStore.of({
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
  Layer.effect(VectorStore, Effect.map(Ref.make<Held>(EMPTY), (held) => storeOver(Ref.get(held), (change) => Ref.modify(held, change))))

/**
 * Spaces of vectors in memory (ADR 0047): `VectorSpaces` over a map of spaces in one `Ref`, gone when the layer's
 * scope closes. Each space is a store as `inMemoryVectors` keeps one; a drop removes the space in one change.
 *
 * @public
 */
export const inMemoryVectorSpaces = (): Layer.Layer<VectorSpaces> =>
  Layer.effect(VectorSpaces, Effect.map(Ref.make<ReadonlyMap<SpaceName, Held>>(new Map()), (spaces) => VectorSpaces.of({
    space: (name) => storeOver(
      Effect.map(Ref.get(spaces), (all) => all.get(name) ?? EMPTY),
      (change) => Ref.modify(spaces, (all) => {
        const [answer, held] = change(all.get(name) ?? EMPTY)
        return [answer, new Map([...all, [name, held]])]
      }),
    ),
    drop: (name) => Ref.update(spaces, (all) => new Map([...all].filter(([key]) => key !== name))),
  })))
