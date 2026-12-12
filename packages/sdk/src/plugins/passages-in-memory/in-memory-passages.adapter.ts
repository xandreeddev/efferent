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

/** A passage as the store keeps it. */
interface Row {
  readonly owner: OwnerId
  readonly source: PassageSource
  readonly place: number
  readonly offset: number
  readonly length: number
  readonly model: string
  readonly text: PassageText
  readonly vector: Vector
}

/**
 * What the store holds: its rows, and how many times each owner's passages were erased, by the owner's hash
 * (`ownerKeyOf`): an erased owner's name is kept nowhere.
 */
interface Held {
  readonly rows: ReadonlyArray<Row>
  readonly generations: ReadonlyMap<string, Generation>
}

const FIRST = Generation.make(0)

/** The length of an owner's vectors of a model, while the owner holds any (ADR 0048: kept until they are erased). */
const dimensionOf = (rows: ReadonlyArray<Row>, owner: OwnerId, model: string): Option.Option<number> =>
  Option.map(Option.fromNullishOr(rows.find((row) => row.owner === owner && row.model === model)), (row) => row.vector.length)

const nearest = (rows: Held["rows"], owner: OwnerId, model: string, vector: Vector, search: PassageSearch) =>
  Option.match(refusedNearest(dimensionOf(rows, owner, model), vector, search), {
    onSome: (refused) => Effect.fail(refused),
    onNone: () => Effect.succeed(Arr.sort(
      rows.filter((row) => row.owner === owner && row.model === model && amongSources(search, row.source))
        .map((row): FoundPassage => ({ source: row.source, place: row.place, offset: row.offset, length: row.length, text: row.text, score: cosine(vector, row.vector) })),
      passageOrder,
    ).slice(0, search.limit)),
  })

const matching = (rows: Held["rows"], owner: OwnerId, words: string, search: PassageSearch) =>
  Option.match(refusedLimit(search), {
    onSome: (refused) => Effect.fail(refused),
    onNone: () => {
      const asked = new Set(wordsOf(words))
      return Effect.succeed(Arr.sort(
        rows.filter((row) => row.owner === owner && amongSources(search, row.source)).flatMap((row): ReadonlyArray<FoundPassage> => {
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
export const inMemoryPassages = (): Layer.Layer<PassageStore> => Layer.effect(PassageStore, Effect.map(Ref.make<Held>({ rows: [], generations: new Map() }), (held) => PassageStore.of({
  generation: (owner) => Effect.map(Ref.get(held), (now) => now.generations.get(ownerKeyOf(owner)) ?? FIRST),
  put: (owner, source, model, entries, at) => Effect.flatten(Ref.modify(held, (now): readonly [Effect.Effect<void, PassagesRefused>, Held] => {
    if ((now.generations.get(ownerKeyOf(owner)) ?? FIRST) !== at) {
      return [Effect.fail(new PassagesRefused({ reason: "erased", message: `The owner's passages were erased since generation ${at} was read: nothing of this put was kept.` })), now]
    }
    return Option.match(refusedPassagePut(model, dimensionOf(now.rows, owner, model), entries), {
      onSome: (refused) => [Effect.fail(refused), now],
      onNone: () => [Effect.void, {
        ...now,
        rows: [
          ...now.rows.filter((row) => !(row.owner === owner && row.source === source)),
          ...entries.map(({ text, offset, length, vector }, place) => ({ owner, source, place, offset, length, model, text, vector: [...vector] })),
        ],
      }],
    })
  })),
  nearest: (owner, model, vector, search) => Effect.flatMap(Ref.get(held), ({ rows }) => nearest(rows, owner, model, vector, search)),
  matching: (owner, words, search) => Effect.flatMap(Ref.get(held), ({ rows }) => matching(rows, owner, words, search)),
  hybrid: Effect.fn("passages_memory.hybrid")(function* (owner, model, vector, words, search) {
    const { rows } = yield* Ref.get(held)
    return { meaning: yield* nearest(rows, owner, model, vector, search), words: yield* matching(rows, owner, words, search) }
  }),
  sources: (owner) => Effect.map(Ref.get(held), ({ rows }) => Arr.sort(Arr.dedupe(rows.filter((row) => row.owner === owner).map((row) => row.source)), Order.String)),
  erase: (owner, source) => Ref.update(held, (now) => ({
    rows: now.rows.filter((row) => !(row.owner === owner && (source === undefined || row.source === source))),
    generations: new Map([...now.generations, [ownerKeyOf(owner), Generation.make((now.generations.get(ownerKeyOf(owner)) ?? FIRST) + 1)]]),
  })),
})))
