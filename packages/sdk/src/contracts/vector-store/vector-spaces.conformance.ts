import { Brand, Effect, Option } from "effect"
import type { Context, Scope } from "effect"
import type { ConformanceCheck, ConformanceFailure } from "@xandreed/core"
import { expect, show, unexpected } from "../conformance.entity.functions.js"
import { Generation } from "../erasure/erasure.entity.js"
import { SpaceName, VectorKey } from "./vector-store.entity.js"
import type { VectorSpaces } from "./vector-spaces.port.js"
import { vectorStoreConformance } from "./vector-store.conformance.js"

type SpacesShape = Context.Service.Shape<typeof VectorSpaces>

/**
 * Spaces as the kit opens them: a fresh, empty `VectorSpaces` per check, released with its scope.
 *
 * @public
 */
export interface VectorSpacesSubject {
  readonly open: Effect.Effect<SpacesShape, never, Scope.Scope>
}

const spaceNamed = (text: string): SpaceName => SpaceName.make(text)
const key = (text: string): VectorKey => VectorKey.make(text)
const keysOf = (found: ReadonlyArray<{ readonly key: string }>) => found.map((scored) => scored.key)
/** A space never dropped is at generation 0. */
const FIRST = Generation.make(0)

/**
 * The space every store check runs in, beside a neighbour that already holds a vector of another length under a key
 * the checks use: a store that does not keep its spaces apart fails the store's own checks too.
 */
const crowded = (spaces: SpacesShape) => Effect.as(
  Effect.orDie(spaces.space(spaceNamed("kit-neighbour"), FIRST).put([{ key: key("a"), vector: [1, 0] }])),
  spaces.space(spaceNamed("kit-store"), FIRST),
)

const checks: ReadonlyArray<readonly [string, string, (spaces: SpacesShape) => Effect.Effect<void, ConformanceFailure>]> = [
  ["apart", "two spaces find, have and measure only their own vectors, whatever their keys", (spaces) => Effect.gen(function* () {
    const one = spaces.space(spaceNamed("kit-one"), FIRST)
    const two = spaces.space(spaceNamed("kit-two"), FIRST)
    yield* one.put([{ key: key("a"), vector: [1, 0, 0] }, { key: key("shared"), vector: [1, 1, 0] }])
    // Another length is the other space's own first vector's, not the first's.
    yield* two.put([{ key: key("b"), vector: [0, 1] }, { key: key("shared"), vector: [1, 0] }])
    const foundOne = yield* one.search([1, 0, 0], { limit: 10 })
    yield* expect("apart", show(keysOf(foundOne)) === show(["a", "shared"]), `the first space, searched, found ${show(keysOf(foundOne))}, not a and shared`)
    const foundTwo = yield* two.search([1, 0], { limit: 10 })
    yield* expect("apart", show(keysOf(foundTwo)) === show(["shared", "b"]), `the second space, searched, found ${show(keysOf(foundTwo))}, not shared and b`)
    const hasOne = yield* one.has([key("a"), key("b"), key("shared")])
    const hasTwo = yield* two.has([key("a"), key("b"), key("shared")])
    yield* expect("apart", show(hasOne) === show(["a", "shared"]) && show(hasTwo) === show(["b", "shared"]), `has gave ${show(hasOne)} in the first space and ${show(hasTwo)} in the second`)
    const shared = (yield* one.search([1, 1, 0], { limit: 1, among: [key("shared")] }))[0]
    yield* expect("apart", shared !== undefined && Math.abs(shared.score - 1) <= 1e-6, `"shared", put in both spaces, was found in the first with ${show(shared)}, not its own vector`)
  }).pipe(unexpected("apart"))],
  ["drop", "a dropped space holds nothing and takes any length again; the other spaces are as they were", (spaces) => Effect.gen(function* () {
    const dropped = spaces.space(spaceNamed("kit-dropped"), FIRST)
    const kept = spaces.space(spaceNamed("kit-kept"), FIRST)
    yield* dropped.put([{ key: key("a"), vector: [1, 0, 0] }])
    yield* kept.put([{ key: key("a"), vector: [0, 1, 0] }])
    yield* spaces.drop(spaceNamed("kit-dropped"))
    const has = yield* dropped.has([key("a")])
    const found = yield* dropped.search([1, 0, 0], { limit: 5 })
    yield* expect("drop", has.length === 0 && found.length === 0, `the dropped space has ${show(has)} and finds ${show(keysOf(found))}`)
    const keptHas = yield* kept.has([key("a")])
    yield* expect("drop", show(keptHas) === show(["a"]), `the space not dropped has ${show(keptHas)}`)
    const now = spaces.space(spaceNamed("kit-dropped"), yield* spaces.generation(spaceNamed("kit-dropped")))
    yield* now.put([{ key: key("b"), vector: [1, 0] }])
    const again = yield* now.search([1, 0], { limit: 5 })
    yield* expect("drop", show(keysOf(again)) === show(["b"]), `the dropped space, given a vector of another length, found ${show(keysOf(again))}`)
    // A space that never held a vector is dropped as well.
    yield* spaces.drop(spaceNamed("kit-never"))
  }).pipe(unexpected("drop"))],
  ["generation", "a drop counts one more generation, and a put at the generation before it is refused and keeps nothing", (spaces) => Effect.gen(function* () {
    const name = spaceNamed("kit-counted")
    const first = yield* spaces.generation(name)
    yield* expect("generation", first === FIRST, `a space never dropped is at generation ${show(first)}, not 0`)
    const before = spaces.space(name, first)
    yield* before.put([{ key: key("a"), vector: [1, 0] }])
    yield* spaces.drop(name)
    const next = yield* spaces.generation(name)
    const other = yield* spaces.generation(spaceNamed("kit-uncounted"))
    yield* expect("generation", next === first + 1 && other === FIRST, `after a drop the space is at generation ${show(next)} and another at ${show(other)}, not 1 and 0`)
    const late = yield* Effect.result(before.put([{ key: key("b"), vector: [1, 0] }]))
    yield* expect("generation", late._tag === "Failure" && late.failure._tag === "VectorsRefused" && late.failure.reason === "erased",
      `a put at the generation before the drop gave ${show(late)}, not a refusal as erased`)
    const after = spaces.space(name, next)
    const kept = yield* after.has([key("a"), key("b")])
    yield* expect("generation", kept.length === 0, `the space holds ${show(kept)} after a put at the old generation`)
    yield* after.put([{ key: key("c"), vector: [0, 1] }])
    const taken = yield* after.has([key("c")])
    yield* expect("generation", show(taken) === show(["c"]), `a put at the space's generation kept ${show(taken)}`)
  }).pipe(unexpected("generation"))],
  ["keys", "a space's keys are listed alone, a page at a time in code points, each page after the key the one before ended at; a limit that is none is refused", (spaces) => Effect.gen(function* () {
    const name = spaceNamed("kit-listed")
    const empty = yield* spaces.keys(name, { limit: 5 })
    yield* expect("keys", empty.keys.length === 0 && Option.isNone(empty.next), `a space that holds nothing listed ${show(empty.keys)}, the next page after ${show(empty.next)}`)
    const listed = spaces.space(name, FIRST)
    // U+E000 comes before U+10000 by code points, after it by code units.
    yield* listed.put(["b", "\u{10000}", "a", "c", "\u{E000}"].map((text) => ({ key: key(text), vector: [1, 0] })))
    yield* spaces.space(spaceNamed("kit-beside"), FIRST).put([{ key: key("a-neighbour's"), vector: [1, 0] }])
    const pages: Array<string> = []
    let after = Option.none<VectorKey>()
    for (let page = 0; page < 4; page++) {
      const read = yield* spaces.keys(name, { limit: 2, ...Option.match(after, { onNone: () => ({}), onSome: (one) => ({ after: one }) }) })
      pages.push(`${show(read.keys)} then ${show(Option.getOrNull(read.next))}`)
      after = read.next
      if (Option.isNone(after)) break
    }
    const expected = [`${show(["a", "b"])} then "b"`, `${show(["c", "\u{E000}"])} then "\u{E000}"`, `${show(["\u{10000}"])} then null`]
    yield* expect("keys", show(pages) === show(expected), `pages of two of the space's keys were ${show(pages)}`)
    for (const limit of [0, 1.5, 1001]) {
      const refused = yield* Effect.result(spaces.keys(name, { limit }))
      yield* expect("keys", refused._tag === "Failure" && refused.failure._tag === "VectorsRefused" && refused.failure.reason === "limit", `a page of the limit ${limit} gave ${show(refused)}, not a refusal of its limit`)
    }
    // A key with a surrogate alone is no key to start after: two stores could order it apart.
    const lone = yield* Effect.result(spaces.keys(name, { limit: 2, after: Brand.nominal<VectorKey>()("\uD800") }))
    yield* expect("keys", lone._tag === "Failure" && lone.failure._tag === "VectorsRefused" && lone.failure.reason === "key", `a page after a surrogate alone gave ${show(lone)}, not a refusal of its key`)
    yield* spaces.drop(name)
    const dropped = yield* spaces.keys(name, { limit: 5 })
    yield* expect("keys", dropped.keys.length === 0, `a dropped space listed ${show(dropped.keys)}`)
  }).pipe(unexpected("keys"))],
]

/**
 * The `VectorSpaces` contract as checks (ADR 0047), each on fresh, empty spaces: every check of
 * `vectorStoreConformance` (`replace`, `order`, `ties`, `limit`, `among`, `has`, `dimension`, `empty`), run in a
 * space of its own beside a neighbour that holds a vector of another length under one of its keys; then two spaces
 * find, have and measure only their own vectors (`apart`); a dropped space holds nothing and takes any length
 * again, the others as they were (`drop`); and a drop counts one more generation, a put at the one before it refused
 * as `erased` and keeping nothing (`generation`); and a space's keys are listed alone, a page at a time in code points
 * (U+E000 before U+10000), each page after the key the one before ended at, the last saying none follows, a limit
 * that is no whole number of 1 to 1,000 refused (`limit`), a page after a key with a surrogate alone refused (`key`),
 * and a dropped space listing none (`keys`, ADR 0049).
 *
 * @public
 */
export const vectorSpacesConformance = (subject: VectorSpacesSubject): ReadonlyArray<ConformanceCheck> => [
  ...vectorStoreConformance({ open: Effect.flatMap(subject.open, crowded) }),
  ...checks.map(([id, name, run]) => ({ id, name, run: Effect.scoped(Effect.flatMap(subject.open, run)) })),
]
