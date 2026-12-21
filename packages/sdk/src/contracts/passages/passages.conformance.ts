import { Array as Arr, Effect, Order } from "effect"
import type { Context, Scope } from "effect"
import type { ConformanceCheck, ConformanceFailure } from "@xandreed/core"
import { expect, refuses, show, unexpected } from "../conformance.entity.functions.js"
import type { Vector } from "../embedder/embedder.entity.js"
import { cosine } from "../embedder/embedder.entity.functions.js"
import { OwnerId } from "../erasure/erasure.entity.js"
import { PASSAGE_LIMIT, PASSAGE_PLACE_LIMIT, PassageSource, PassageText } from "./passages.entity.js"
import type { FoundPassage, PassageEntry, PassagesRefusedBecause } from "./passages.entity.js"
import type { PassageStore } from "./passages.port.js"

type StoreShape = Context.Service.Shape<typeof PassageStore>

/**
 * A store as the kit opens it: a fresh, empty one per check, released with its scope.
 *
 * @public
 */
export interface PassageStoreSubject {
  readonly open: Effect.Effect<StoreShape, never, Scope.Scope>
}

/** How far a score may be from the cosine it stands for: a store may keep its numbers in single precision. */
const CLOSE = 1e-6
const MODEL = "kit-model"
const ana = OwnerId.make("kit-ana")
const bruno = OwnerId.make("kit-bruno")
const source = (name: string): PassageSource => PassageSource.make(name)
const passage = (text: string, vector: Vector = [1, 0, 0], offset = 0): PassageEntry => ({ text: PassageText.make(text), offset, length: text.length, vector })
/** A text the kit hands a store as it is, to see it refused: a store checks what it is given. */
const unchecked = (text: string): PassageText => text as PassageText
const places = (found: ReadonlyArray<FoundPassage>) => found.map((one) => `${one.source}#${one.place}`)
const isRefused = (reason: PassagesRefusedBecause) => (error: { readonly _tag: string }) => error._tag === "PassagesRefused" && "reason" in error && error.reason === reason
/** A put at the owner's generation as it is now: what a writer that read it just before does. */
const putNow = (store: StoreShape, owner: OwnerId, at: PassageSource, model: string, entries: ReadonlyArray<PassageEntry>) =>
  Effect.flatMap(store.generation(owner), (generation) => store.put(owner, at, model, entries, generation))

const checks: ReadonlyArray<readonly [string, string, (store: StoreShape) => Effect.Effect<void, ConformanceFailure>]> = [
  ["replace", "a source put again holds only its new passages, from place 0", (store) => Effect.gen(function* () {
    yield* putNow(store,ana, source("doc"), MODEL, [passage("the first old passage", [1, 0, 0]), passage("the second old passage", [0, 1, 0])])
    yield* putNow(store,ana, source("doc"), MODEL, [passage("the new passage", [0, 0, 1])])
    const words = yield* store.matching(ana, "passage", { limit: 10 })
    yield* expect("replace", show(places(words)) === show(["doc#0"]) && words[0]?.text === "the new passage", `after a second put, a search by words found ${show(words)}`)
    const near = yield* store.nearest(ana, MODEL, [0, 1, 0], { limit: 10 })
    yield* expect("replace", show(places(near)) === show(["doc#0"]), `after a second put, a search by meaning found ${show(places(near))}`)
  }).pipe(unexpected("replace"))],
  ["nearest", "a search by meaning finds passages by cosine, best first, each with its text and cosine", (store) => Effect.gen(function* () {
    const vectors: ReadonlyArray<Vector> = [[1, 1, 0], [-1, 0.5, 0], [0, 1, 0], [1, 0, 0], [2, 1, 0]]
    yield* putNow(store,ana, source("doc"), MODEL, vectors.map((vector, at) => passage(`passage ${at}`, vector)))
    const query: Vector = [1, 0, 0]
    const found = yield* store.nearest(ana, MODEL, query, { limit: 10 })
    yield* expect("nearest", show(places(found)) === show(["doc#3", "doc#4", "doc#0", "doc#2", "doc#1"]), `a search for ${show(query)} found ${show(places(found))}, best first`)
    for (const one of found) {
      const expected = cosine(query, vectors[one.place] ?? [])
      yield* expect("nearest", Math.abs(one.score - expected) <= CLOSE && one.text === `passage ${one.place}`, `${one.source}#${one.place} was found as ${show(one)}, where its cosine is ${expected}`)
    }
  }).pipe(unexpected("nearest"))],
  ["words", "a search by words finds the passages that hold any of them, without case, those that hold more first, and none that holds none", (store) => Effect.gen(function* () {
    yield* putNow(store,ana, source("doc"), MODEL, [passage("Alpha beta gamma."), passage("an alpha, and a delta"), passage("epsilon zeta")])
    const found = yield* store.matching(ana, "ALPHA Beta", { limit: 10 })
    yield* expect("words", show(places(found)) === show(["doc#0", "doc#1"]), `a search for "ALPHA Beta" found ${show(places(found))}, not doc#0 then doc#1`)
    yield* expect("words", found.every((one) => one.score > 0), `a search for "ALPHA Beta" found scores ${show(found.map((one) => one.score))}`)
    const none = yield* store.matching(ana, "omega", { limit: 10 })
    yield* expect("words", none.length === 0, `a search for a word no passage holds found ${show(places(none))}`)
  }).pipe(unexpected("words"))],
  ["limit", "a search finds at most its limit, and a limit that is none is refused", (store) => Effect.gen(function* () {
    yield* putNow(store,ana, source("doc"), MODEL, [1, 2, 3, 4, 5].map((n) => passage(`word number ${n}`, [1, n, 0])))
    const words = yield* store.matching(ana, "word", { limit: 2 })
    const near = yield* store.nearest(ana, MODEL, [1, 0, 0], { limit: 2 })
    yield* expect("limit", words.length === 2 && near.length === 2, `with the limit 2 over five passages, a search by words found ${words.length} and one by meaning ${near.length}`)
    for (const limit of [0, 1.5]) {
      yield* refuses("limit", `a search by words with the limit ${limit}`, store.matching(ana, "word", { limit }), isRefused("limit"))
      yield* refuses("limit", `a search by meaning with the limit ${limit}`, store.nearest(ana, MODEL, [1, 0, 0], { limit }), isRefused("limit"))
    }
  }).pipe(unexpected("limit"))],
  ["sources", "a search kept to sources finds only theirs, and an owner's sources are listed in code-unit order", (store) => Effect.gen(function* () {
    for (const name of ["doc-c", "doc-a", "doc-b"]) yield* putNow(store,ana, source(name), MODEL, [passage(`a shared word in ${name}`)])
    const kept = [source("doc-b"), source("doc-c")]
    const words = yield* store.matching(ana, "shared", { limit: 10, sources: kept })
    const near = yield* store.nearest(ana, MODEL, [1, 0, 0], { limit: 10, sources: kept })
    yield* expect("sources", show(places(words)) === show(["doc-b#0", "doc-c#0"]) && show(places(near)) === show(["doc-b#0", "doc-c#0"]),
      `kept to doc-b and doc-c, a search by words found ${show(places(words))} and one by meaning ${show(places(near))}`)
    const listed = yield* store.sources(ana)
    yield* expect("sources", show(listed) === show(["doc-a", "doc-b", "doc-c"]), `the owner's sources are listed as ${show(listed)}`)
  }).pipe(unexpected("sources"))],
  ["owners", "no owner's passages are found, listed or erased through another's", (store) => Effect.gen(function* () {
    yield* putNow(store,ana, source("ana-doc"), MODEL, [passage("a secret passage of ana's")])
    yield* putNow(store,bruno, source("bruno-doc"), MODEL, [passage("a passage of bruno's")])
    const words = yield* store.matching(bruno, "secret passage", { limit: 10 })
    const near = yield* store.nearest(bruno, MODEL, [1, 0, 0], { limit: 10 })
    const listed = yield* store.sources(bruno)
    yield* expect("owners", show(places(words)) === show(["bruno-doc#0"]) && show(places(near)) === show(["bruno-doc#0"]) && show(listed) === show(["bruno-doc"]),
      `the second owner found ${show(places(words))} by words and ${show(places(near))} by meaning, and lists ${show(listed)}`)
    yield* store.erase(bruno)
    const still = yield* store.matching(ana, "secret", { limit: 10 })
    yield* expect("owners", show(places(still)) === show(["ana-doc#0"]), `after the second owner was erased, the first found ${show(places(still))}`)
  }).pipe(unexpected("owners"))],
  ["models", "a search by meaning finds only the vectors its model made, and each model's vectors are of their own length", (store) => Effect.gen(function* () {
    yield* putNow(store,ana, source("doc-one"), "kit-model-one", [passage("made by the first model", [1, 0, 0])])
    yield* putNow(store,ana, source("doc-two"), "kit-model-two", [passage("made by the second model", [1, 0])])
    const one = yield* store.nearest(ana, "kit-model-one", [1, 0, 0], { limit: 10 })
    const two = yield* store.nearest(ana, "kit-model-two", [1, 0], { limit: 10 })
    const three = yield* store.nearest(ana, "kit-model-three", [1, 0, 0, 0], { limit: 10 })
    yield* expect("models", show(places(one)) === show(["doc-one#0"]) && show(places(two)) === show(["doc-two#0"]) && three.length === 0,
      `the first model found ${show(places(one))}, the second ${show(places(two))} and a third ${show(places(three))}`)
  }).pipe(unexpected("models"))],
  ["dimension", "a vector of another length than the owner's of its model is refused, by a put, which keeps nothing, and by a search", (store) => Effect.gen(function* () {
    yield* putNow(store,ana, source("doc-1"), MODEL, [passage("three numbers long", [1, 0, 0])])
    yield* refuses("dimension", "a put of a vector of two numbers where the owner's are three", putNow(store,ana, source("doc-2"), MODEL, [passage("two numbers long", [1, 0])]), isRefused("dimension"))
    yield* refuses("dimension", "a put of vectors of three and two numbers", putNow(store,ana, source("doc-3"), MODEL, [passage("three", [1, 0, 0]), passage("two", [1, 0])]), isRefused("dimension"))
    // A source put again keeps the length too, while the owner holds a vector of the model (ADR 0048).
    yield* refuses("dimension", "doc-1, the owner's only source, put again with vectors of two numbers", putNow(store,ana, source("doc-1"), MODEL, [passage("two numbers long", [1, 0])]), isRefused("dimension"))
    const listed = yield* store.sources(ana)
    yield* expect("dimension", show(listed) === show(["doc-1"]), `after three refused puts, the owner lists ${show(listed)}`)
    yield* refuses("dimension", "a search by a vector of two numbers where the owner's are three", store.nearest(ana, MODEL, [1, 0], { limit: 5 }), isRefused("dimension"))
    // Once the last vector of the model goes, here as doc-1 is put again by another model, the model takes any length.
    yield* putNow(store, ana, source("doc-1"), "kit-model-two", [passage("made by the second model", [0, 1])])
    // The model that took doc-1's place keeps the length it was put with.
    yield* refuses("dimension", "doc-3 of the second model with three numbers where doc-1's are two", putNow(store, ana, source("doc-3"), "kit-model-two", [passage("three numbers long", [1, 0, 0])]), isRefused("dimension"))
    yield* putNow(store, ana, source("doc-2"), MODEL, [passage("two numbers long", [1, 0])])
    const found = yield* store.nearest(ana, MODEL, [1, 0], { limit: 5 })
    yield* expect("dimension", show(places(found)) === show(["doc-2#0"]), `once no vector of the model was left, a vector of two numbers was put and searched for, and found ${show(places(found))}`)
    // Replacing the owner's last source of a model with an empty put also releases that model's vector length.
    yield* putNow(store, ana, source("doc-1"), "kit-model-two", [])
    yield* putNow(store, ana, source("doc-3"), "kit-model-two", [passage("three numbers long", [1, 0, 0])])
    const afterEmpty = yield* store.sources(ana)
    yield* expect("dimension", show(afterEmpty) === show(["doc-2", "doc-3"]), `after an empty put cleared the model's last source, the owner lists ${show(afterEmpty)}`)
  }).pipe(unexpected("dimension"))],
  ["erase", "an erased source, or owner, is found and listed no more; the rest is as it was", (store) => Effect.gen(function* () {
    yield* putNow(store,ana, source("doc-1"), MODEL, [passage("the erased words here", [1, 0, 0])])
    yield* putNow(store,ana, source("doc-2"), MODEL, [passage("the kept words here", [0, 1, 0])])
    yield* putNow(store,bruno, source("doc-1"), MODEL, [passage("another owner's words", [1, 0, 0])])
    yield* store.erase(ana, source("doc-1"))
    const words = yield* store.matching(ana, "words", { limit: 10 })
    const near = yield* store.nearest(ana, MODEL, [1, 0, 0], { limit: 10 })
    const listed = yield* store.sources(ana)
    yield* expect("erase", show(places(words)) === show(["doc-2#0"]) && show(places(near)) === show(["doc-2#0"]) && show(listed) === show(["doc-2"]),
      `after doc-1 was erased, the owner found ${show(places(words))} by words and ${show(places(near))} by meaning, and lists ${show(listed)}`)
    yield* store.erase(ana)
    const gone = yield* store.matching(ana, "words", { limit: 10 })
    const none = yield* store.sources(ana)
    const other = yield* store.sources(bruno)
    yield* expect("erase", gone.length === 0 && none.length === 0 && show(other) === show(["doc-1"]),
      `after the owner was erased it found ${show(places(gone))} and lists ${show(none)}, and the other owner lists ${show(other)}`)
  }).pipe(unexpected("erase"))],
  ["refused", "a text that is no passage, numbers that are no vector and a model with no name are refused, and the source keeps what it had", (store) => Effect.gen(function* () {
    yield* putNow(store,ana, source("doc"), MODEL, [passage("the kept passage")])
    yield* refuses("refused", "a put of an empty passage", putNow(store,ana, source("doc"), MODEL, [{ text: unchecked(""), offset: 0, length: 1, vector: [1, 0, 0] }]), isRefused("text"))
    yield* refuses("refused", `a put of a passage of ${PASSAGE_LIMIT + 1} characters`, putNow(store,ana, source("doc"), MODEL, [{ text: unchecked("x".repeat(PASSAGE_LIMIT + 1)), offset: 0, length: PASSAGE_LIMIT + 1, vector: [1, 0, 0] }]), isRefused("text"))
    yield* refuses("refused", "a put of a vector that holds no number", putNow(store,ana, source("doc"), MODEL, [passage("no vector", [])]), isRefused("vector"))
    yield* refuses("refused", "a put that names no model", putNow(store,ana, source("doc"), " ", [passage("no model")]), isRefused("model"))
    const found = yield* store.matching(ana, "kept passage", { limit: 10 })
    yield* expect("refused", show(found.map((one) => one.text)) === show(["the kept passage"]), `after the refused puts, the source holds ${show(found.map((one) => one.text))}`)
  }).pipe(unexpected("refused"))],
  ["generation", "an erasure counts one more generation of its owner, and a put at the generation before it is refused and keeps nothing", (store) => Effect.gen(function* () {
    const first = yield* store.generation(ana)
    yield* expect("generation", first === 0, `an owner never erased is at generation ${show(first)}, not 0`)
    yield* store.put(ana, source("doc-1"), MODEL, [passage("the first words")], first)
    yield* store.erase(ana, source("doc-1"))
    const next = yield* store.generation(ana)
    const other = yield* store.generation(bruno)
    yield* expect("generation", next === first + 1 && other === 0, `after an erasure the owner is at generation ${show(next)} and another at ${show(other)}, not 1 and 0`)
    yield* refuses("generation", "a put at the generation before the erasure", store.put(ana, source("doc-2"), MODEL, [passage("the late words")], first), isRefused("erased"))
    const listed = yield* store.sources(ana)
    yield* expect("generation", listed.length === 0, `after a put at the old generation, the owner lists ${show(listed)}`)
    yield* store.put(ana, source("doc-3"), MODEL, [passage("the new words")], next)
    yield* store.erase(ana)
    const after = yield* store.generation(ana)
    yield* expect("generation", after === next + 1, `after the owner's erasure the generation is ${show(after)}, not ${next + 1}`)
  }).pipe(unexpected("generation"))],
  ["places", "a found passage says where it sits in its source's text, as it was put, by meaning and by words; a passage that sits nowhere is refused", (store) => Effect.gen(function* () {
    // The second passage's length is its place in the source, not its text's: its source held white space it was
    // put without, so a store gives back the length it was given and never counts the text.
    yield* putNow(store, ana, source("doc"), MODEL, [passage("the first lines", [1, 0, 0], 0), { ...passage("the lines after", [0, 1, 0], 14), length: 19 }])
    const placed = (found: ReadonlyArray<FoundPassage>) => found.map((one) => `${one.source}#${one.place}@${one.offset}+${one.length}`)
    const words = yield* store.matching(ana, "lines", { limit: 10 })
    const near = yield* store.nearest(ana, MODEL, [0, 1, 0], { limit: 10 })
    yield* expect("places", show(Arr.sort(placed(words), Order.String)) === show(["doc#0@0+15", "doc#1@14+19"]) && show(placed(near)) === show(["doc#1@14+19", "doc#0@0+15"]),
      `the passages were found by words at ${show(placed(words))} and by meaning at ${show(placed(near))}`)
    // Past `PASSAGE_PLACE_LIMIT` no store's integer column holds an offset or a length.
    for (const [offset, length] of [[-1, 4], [0, 0], [1.5, 4], [PASSAGE_PLACE_LIMIT + 1, 4], [0, PASSAGE_PLACE_LIMIT + 1]] as const) {
      yield* refuses("places", `a put of a passage at ${offset} of length ${length}`, putNow(store, ana, source("doc"), MODEL, [{ ...passage("sits nowhere"), offset, length }]), isRefused("text"))
    }
    const kept = yield* store.matching(ana, "lines", { limit: 10 })
    yield* expect("places", kept.length === 2, `after the refused puts, the source holds ${show(placed(kept))}`)
  }).pipe(unexpected("places"))],
  ["hybrid", "both rankings describe the same passages and respect the owner's search", (store) => Effect.gen(function* () {
    const doc = source("doc")
    yield* putNow(store, ana, doc, MODEL, [passage("alpha"), passage("beta", [0, 1, 0], 6)])
    yield* putNow(store, ana, source("another"), MODEL, [passage("beta alpha")])
    yield* putNow(store, bruno, doc, MODEL, [passage("beta alpha")])
    const search = { limit: 1, sources: [doc] }
    const { meaning, words } = yield* store.hybrid(ana, MODEL, [1, 0, 0], "beta", search)
    yield* expect("hybrid", meaning.length === 1 && meaning[0]?.text === "alpha" && words.length === 1 && words[0]?.text === "beta" && words[0].offset === 6,
      `the lists for one document gave ${show(meaning)} and ${show(words)}`)
    const both = yield* store.hybrid(ana, MODEL, [0, 1, 0], "beta", search)
    yield* expect("hybrid", both.meaning[0]?.text === "beta" && both.words[0]?.text === "beta" && both.meaning[0].place === both.words[0].place,
      `the same passage in both lists gave ${show(both)}`)
  }).pipe(unexpected("hybrid"))],
]

/**
 * The `PassageStore` contract as checks (ADR 0047), each on a fresh, empty store: a source put again holds only its
 * new passages, from place 0 (`replace`); a search by meaning finds by cosine, best first, each with its text and its
 * cosine within 0.000001 (`nearest`); a search by words finds the passages that hold any of them, compared without
 * case, one that holds more before one that holds fewer, none that holds none (`words`); a search finds at most its
 * limit, and a limit that is none is refused (`limit`); a search kept to sources finds only theirs, and an owner's
 * sources are listed in code-unit order (`sources`); no owner's passages are found, listed or erased through
 * another's (`owners`); a search by meaning finds only its model's vectors, each model's of their own length
 * (`models`); a vector of another length than the owner's of its model is refused by a put, which keeps nothing, a
 * source put again included, and by a search (`dimension`); an erased source, or owner, is found and listed no more (`erase`); a text that is no
 * passage, numbers that are no vector and a model with no name are refused, the source keeping what it had
 * (`refused`); an erasure counts one more generation of its owner, a put at the one before refused as `erased` and
 * keeping nothing (`generation`); a found passage says where it sits in its source's text, its offset and length as it
 * was put (a length given back as it was put, never counted from the text), by meaning and by words, and a passage
 * that sits nowhere (a negative or fractional offset, a length of 0, either past `PASSAGE_PLACE_LIMIT`) is refused
 * (`places`, ADR 0049). Both rankings agree on the document searched (`hybrid`).
 * The words are ASCII letters, and no check pins a words' score beyond its order of more
 * and fewer.
 *
 * @public
 */
export const passageStoreConformance = (subject: PassageStoreSubject): ReadonlyArray<ConformanceCheck> =>
  checks.map(([id, name, run]) => ({ id, name, run: Effect.scoped(Effect.flatMap(subject.open, run)) }))
