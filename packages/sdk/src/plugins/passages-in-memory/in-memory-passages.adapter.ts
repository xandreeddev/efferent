import { Array as Arr, Effect, Layer, Option, Order, Ref } from "effect"
import type { Owner } from "@xandreed/core"
import type { Vector } from "../../contracts/embedder/embedder.entity.js"
import { cosine } from "../../contracts/embedder/embedder.entity.functions.js"
import type { FoundPassage, PassageSource, PassagesRefused, PassageText } from "../../contracts/passages/passages.entity.js"
import { amongSources, passageOrder, refusedLimit, refusedNearest, refusedPassagePut, wordsOf } from "../../contracts/passages/passages.entity.functions.js"
import { PassageStore } from "../../contracts/passages/passages.port.js"

/** A passage as the store keeps it. */
interface Row {
  readonly owner: Owner
  readonly source: PassageSource
  readonly place: number
  readonly model: string
  readonly text: PassageText
  readonly vector: Vector
}

/** The length of an owner's vectors of a model, among the rows of sources other than `except`. */
const dimensionOf = (rows: ReadonlyArray<Row>, owner: Owner, model: string, except?: PassageSource): Option.Option<number> =>
  Option.map(Option.fromNullishOr(rows.find((row) => row.owner === owner && row.model === model && row.source !== except)), (row) => row.vector.length)

/**
 * Passages kept in memory (ADR 0047): `PassageStore` over rows in one `Ref`, gone when the layer's scope closes. A
 * put is one `Ref.modify`, whole or nothing. A search by words compares the words of `wordsOf` (lower case, split on
 * what is no letter, digit or mark), and scores a passage by how many of the words it holds.
 *
 * @public
 */
export const inMemoryPassages = (): Layer.Layer<PassageStore> => Layer.effect(PassageStore, Effect.map(Ref.make<ReadonlyArray<Row>>([]), (rows) => PassageStore.of({
  put: (owner, source, model, entries) => Effect.flatten(Ref.modify(rows, (now): readonly [Effect.Effect<void, PassagesRefused>, ReadonlyArray<Row>] =>
    Option.match(refusedPassagePut(model, dimensionOf(now, owner, model, source), entries), {
      onSome: (refused) => [Effect.fail(refused), now],
      onNone: () => [Effect.void, [
        ...now.filter((row) => !(row.owner === owner && row.source === source)),
        ...entries.map(({ text, vector }, place) => ({ owner, source, place, model, text, vector: [...vector] })),
      ]],
    }))),
  nearest: (owner, model, vector, search) => Effect.flatMap(Ref.get(rows), (now) => Option.match(refusedNearest(dimensionOf(now, owner, model), vector, search), {
    onSome: (refused) => Effect.fail(refused),
    onNone: () => Effect.succeed(Arr.sort(
      now.filter((row) => row.owner === owner && row.model === model && amongSources(search, row.source))
        .map((row): FoundPassage => ({ source: row.source, place: row.place, text: row.text, score: cosine(vector, row.vector) })),
      passageOrder,
    ).slice(0, search.limit)),
  })),
  matching: (owner, words, search) => Effect.flatMap(Ref.get(rows), (now) => Option.match(refusedLimit(search), {
    onSome: (refused) => Effect.fail(refused),
    onNone: () => {
      const asked = new Set(wordsOf(words))
      return Effect.succeed(Arr.sort(
        now.filter((row) => row.owner === owner && amongSources(search, row.source)).flatMap((row): ReadonlyArray<FoundPassage> => {
          const held = wordsOf(row.text).filter((word) => asked.has(word)).length
          return held === 0 ? [] : [{ source: row.source, place: row.place, text: row.text, score: held }]
        }),
        passageOrder,
      ).slice(0, search.limit))
    },
  })),
  sources: (owner) => Effect.map(Ref.get(rows), (now) => Arr.sort(Arr.dedupe(now.filter((row) => row.owner === owner).map((row) => row.source)), Order.String)),
  erase: (owner, source) => Ref.update(rows, (now) => now.filter((row) => !(row.owner === owner && (source === undefined || row.source === source)))),
})))
