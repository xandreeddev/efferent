import { Array as Arr, Effect, Layer, Option, Order, Ref } from "effect"
import type { Vector } from "../../contracts/embedder/embedder.entity.js"
import { cosine } from "../../contracts/embedder/embedder.entity.functions.js"
import { ownerKeyOf } from "../../contracts/erasure/erasure.entity.functions.js"
import { Generation } from "../../contracts/erasure/erasure.entity.js"
import type { OwnerId } from "../../contracts/erasure/erasure.entity.js"
import { PassagesRefused } from "../../contracts/passages/passages.entity.js"
import type { FoundPassage, PassageSearch, PassageSource, PassageText } from "../../contracts/passages/passages.entity.js"
import { amongSources, passageOrder, refusedLimit, refusedNearest, refusedPassagePut, wordsOf } from "../../contracts/passages/passages.entity.functions.js"
import { PassageStore } from "../../contracts/passages/passages.port.js"

/** A passage as the store keeps it, grouped under its owner's hash (`ownerKeyOf`). */
interface Row {
  readonly source: PassageSource
  readonly place: number
  readonly offset: number
  readonly length: number
  readonly model: string
  readonly text: PassageText
  readonly vector: Vector
}

/**
 * What the store holds: each owner's rows and generation, both keyed by the owner's hash (`ownerKeyOf`), so no
 * owner's name is kept anywhere in the store and operations touch only one owner's rows.
 */
interface Held {
  readonly rows: ReadonlyMap<string, ReadonlyArray<Row>>
  readonly generations: ReadonlyMap<string, Generation>
}

const FIRST = Generation.make(0)

/** The length of an owner's vectors of a model, while the owner holds any (ADR 0048: kept until they are erased). */
const dimensionOf = (rows: ReadonlyArray<Row>, model: string): Option.Option<number> =>
  Option.map(Option.fromNullishOr(rows.find((row) => row.model === model)), (row) => row.vector.length)

const nearest = (rows: ReadonlyArray<Row>, model: string, vector: Vector, search: PassageSearch) =>
  Option.match(refusedNearest(dimensionOf(rows, model), vector, search), {
    onSome: (refused) => Effect.fail(refused),
    onNone: () => Effect.succeed(Arr.sort(
      rows.filter((row) => row.model === model && amongSources(search, row.source))
        .map((row): FoundPassage => ({ source: row.source, place: row.place, offset: row.offset, length: row.length, text: row.text, score: cosine(vector, row.vector) })),
      passageOrder,
    ).slice(0, search.limit)),
  })

const matching = (rows: ReadonlyArray<Row>, words: string, search: PassageSearch) =>
  Option.match(refusedLimit(search), {
    onSome: (refused) => Effect.fail(refused),
    onNone: () => {
      const asked = new Set(wordsOf(words))
      return Effect.succeed(Arr.sort(
        rows.filter((row) => amongSources(search, row.source)).flatMap((row): ReadonlyArray<FoundPassage> => {
          const count = wordsOf(row.text).filter((word) => asked.has(word)).length
          return count === 0 ? [] : [{ source: row.source, place: row.place, offset: row.offset, length: row.length, text: row.text, score: count }]
        }),
        passageOrder,
      ).slice(0, search.limit))
    },
  })

/**
 * Passages kept in memory (ADR 0047): `PassageStore` over rows in one `Ref`, gone when the layer's scope closes. A
 * put is one `Ref.modify`, its owner's generation checked in it, whole or nothing; an erasure removes the rows and
 * counts the owner's generation in one. A search by words compares the words of `wordsOf` (lower case, split on what
 * is no letter, digit or mark), and scores a passage by how many of the words it holds.
 *
 * @public
 */
export const inMemoryPassages = (): Layer.Layer<PassageStore> => Layer.effect(PassageStore, Effect.map(Ref.make<Held>({ rows: new Map(), generations: new Map() }), (held) => PassageStore.of({
  generation: (owner) => Effect.map(Ref.get(held), (now) => now.generations.get(ownerKeyOf(owner)) ?? FIRST),
  put: (owner, source, model, entries, at) => Effect.flatten(Ref.modify(held, (now): readonly [Effect.Effect<void, PassagesRefused>, Held] => {
    const key = ownerKeyOf(owner)
    if ((now.generations.get(key) ?? FIRST) !== at) {
      return [Effect.fail(new PassagesRefused({ reason: "erased", message: `The owner's passages were erased since generation ${at} was read: nothing of this put was kept.` })), now]
    }
    const current = now.rows.get(key) ?? []
    return Option.match(refusedPassagePut(model, dimensionOf(current, model), entries), {
      onSome: (refused) => [Effect.fail(refused), now],
      onNone: () => {
        const updated = [
          ...current.filter((row) => row.source !== source),
          ...entries.map(({ text, offset, length, vector }, place) => ({ source, place, offset, length, model, text, vector: [...vector] })),
        ]
        const rows = new Map(now.rows)
        if (updated.length === 0) rows.delete(key)
        else rows.set(key, updated)
        return [Effect.void, { ...now, rows }]
      },
    })
  })),
  nearest: (owner, model, vector, search) => Effect.flatMap(Ref.get(held), ({ rows }) => nearest(rows.get(ownerKeyOf(owner)) ?? [], model, vector, search)),
  matching: (owner, words, search) => Effect.flatMap(Ref.get(held), ({ rows }) => matching(rows.get(ownerKeyOf(owner)) ?? [], words, search)),
  hybrid: Effect.fn("passages_memory.hybrid")(function* (owner, model, vector, words, search) {
    const { rows } = yield* Ref.get(held)
    const owned = rows.get(ownerKeyOf(owner)) ?? []
    return { meaning: yield* nearest(owned, model, vector, search), words: yield* matching(owned, words, search) }
  }),
  sources: (owner) => Effect.map(Ref.get(held), ({ rows }) => Arr.sort(Arr.dedupe((rows.get(ownerKeyOf(owner)) ?? []).map((row) => row.source)), Order.String)),
  erase: (owner, source) => Ref.update(held, (now) => {
    const key = ownerKeyOf(owner)
    const rows = new Map(now.rows)
    if (source === undefined) {
      rows.delete(key)
    } else {
      const remaining = (rows.get(key) ?? []).filter((row) => row.source !== source)
      if (remaining.length === 0) rows.delete(key)
      else rows.set(key, remaining)
    }
    return {
      rows,
      generations: new Map([...now.generations, [key, Generation.make((now.generations.get(key) ?? FIRST) + 1)]]),
    }
  }),
})))
