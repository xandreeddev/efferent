import { Array as Arr, Option, Order, Result, Schema } from "effect"
import type { Vector } from "../embedder/embedder.entity.js"
import { notAVector, quoted } from "../embedder/embedder.entity.functions.js"
import { PASSAGE_LIMIT, PASSAGE_PLACE_LIMIT, PassageLength, PassageOffset, PassagesRefused, PassageText } from "./passages.entity.js"
import type { FindPassagesOptions, FoundPassage, FusedPassage, PassageEntry, PassagePiece, PassageSearch, PassageSource, PassageSplit } from "./passages.entity.js"

const isPassageText = Schema.is(PassageText)
const isOffset = Schema.is(PassageOffset)
const isLength = Schema.is(PassageLength)
const KEPT_NONE = "Nothing of this put was kept, and the source keeps what it had."

/**
 * Why a store refuses a put of `entries` made by `model`, where the owner's other vectors of that model are
 * `dimension` numbers long (none, when it has none), or nothing when it takes it.
 */
export const refusedPassagePut = (model: string, dimension: Option.Option<number>, entries: ReadonlyArray<PassageEntry>): Option.Option<PassagesRefused> => {
  if (model.trim().length === 0) return Option.some(new PassagesRefused({ reason: "model", message: `A put names no model. ${KEPT_NONE}` }))
  let length = dimension
  for (const [place, { text, offset, length: units, vector }] of entries.entries()) {
    if (!isPassageText(text)) {
      return Option.some(new PassagesRefused({ reason: "text", message: `The passage at ${place} is no passage: a passage is 1 to ${PASSAGE_LIMIT} characters. ${KEPT_NONE}` }))
    }
    if (!isOffset(offset) || !isLength(units)) {
      return Option.some(new PassagesRefused({ reason: "text", message: `The passage at ${place} sits nowhere in its source: its offset ${String(offset)} is no whole number of 0 to ${PASSAGE_PLACE_LIMIT}, or its length ${String(units)} none of 1 to ${PASSAGE_PLACE_LIMIT}. ${KEPT_NONE}` }))
    }
    const problem = notAVector(vector)
    if (Option.isSome(problem)) return Option.some(new PassagesRefused({ reason: "vector", message: `The vector of the passage at ${place} is no vector: ${problem.value}. ${KEPT_NONE}` }))
    if (Option.isSome(length) && length.value !== vector.length) {
      return Option.some(new PassagesRefused({ reason: "dimension", message: `The vector of the passage at ${place} is ${vector.length} numbers long, and this owner's of ${quoted(model)} are ${length.value}. ${KEPT_NONE}` }))
    }
    length = Option.some(vector.length)
  }
  return Option.none()
}

/** Why a store refuses a search with `search`'s limit, or nothing. */
export const refusedLimit = (search: PassageSearch): Option.Option<PassagesRefused> =>
  Number.isInteger(search.limit) && search.limit >= 1
    ? Option.none()
    : Option.some(new PassagesRefused({ reason: "limit", message: `The limit ${String(search.limit)} is no whole number of at least 1.` }))

/**
 * Why a store whose owner's vectors of the model are `dimension` numbers long refuses a search by `vector`, or nothing.
 * An owner with no vector of the model takes a search for any vector, and finds nothing.
 */
export const refusedNearest = (dimension: Option.Option<number>, vector: Vector, search: PassageSearch): Option.Option<PassagesRefused> =>
  Option.orElse(refusedLimit(search), () => {
    const problem = notAVector(vector)
    if (Option.isSome(problem)) return Option.some(new PassagesRefused({ reason: "vector", message: `The vector searched for is no vector: ${problem.value}.` }))
    return Option.isSome(dimension) && dimension.value !== vector.length
      ? Option.some(new PassagesRefused({ reason: "dimension", message: `The vector searched for is ${vector.length} numbers long, and this owner's of the model are ${dimension.value}.` }))
      : Option.none()
  })

/**
 * The words of a text as the store in memory compares them: lower case, split on every character that is no letter,
 * digit or mark, each once.
 */
export const wordsOf = (text: string): ReadonlyArray<string> =>
  Arr.dedupe(text.toLowerCase().split(/[^\p{L}\p{N}\p{M}]+/u).filter((word) => word.length > 0))

/**
 * Best first: the higher score, then the source by code unit, then the place.
 *
 * @public
 */
export const passageOrder: Order.Order<FoundPassage> = Order.combine(
  Order.combine(
    Order.mapInput(Order.flip(Order.Number), (found: FoundPassage) => found.score),
    Order.mapInput(Order.String, (found: FoundPassage) => found.source),
  ),
  Order.mapInput(Order.Number, (found: FoundPassage) => found.place),
)

/** Whether a passage of `source` may be found by a search kept to `sources`. */
export const amongSources = (search: PassageSearch, source: PassageSource): boolean =>
  search.sources === undefined || search.sources.includes(source)

/**
 * A text cut into passages (ADR 0047): pieces of at most `size` characters (1,000), each starting `overlap` (100)
 * characters before the end of the one before, at the start of a word where one starts within the overlap, else where
 * the piece before was cut at white space, else (no white space there) by characters; a piece ends at the last white
 * space of its second half when it has one, and is never cut inside a character. White space
 * at either end of a piece is left out, and a piece of white space alone is no passage. Each piece says where it sits
 * in `text` (ADR 0049): `text.slice(offset, offset + length)` is the piece, counted in UTF-16 code units. Options that
 * are none are refused in words.
 *
 * @public
 */
export const passagesOf = (text: string, split: PassageSplit = {}): Result.Result<ReadonlyArray<PassagePiece>, string> => {
  const size = split.size ?? 1000
  const overlap = split.overlap ?? 100
  if (!Number.isInteger(size) || size < 2 || size > PASSAGE_LIMIT) return Result.fail(`a passage's size is a whole number of 2 to ${PASSAGE_LIMIT} characters, not ${String(size)}`)
  if (!Number.isInteger(overlap) || overlap < 0 || overlap >= size) return Result.fail(`a passage's overlap is a whole number of characters less than its size (${size}), not ${String(overlap)}`)
  // Characters, never half of one; each with its length in code units, which a passage's limit counts.
  const characters = Array.from(text)
  const units = characters.map((character) => character.length)
  const isSpace = (at: number) => /\s/u.test(characters[at] ?? "")
  // Where each character starts in the text, in code units: what a piece's offset is counted in.
  const startOf: Array<number> = []
  let unit = 0
  for (const length of units) {
    startOf.push(unit)
    unit += length
  }
  const passages: Array<PassagePiece> = []
  let start = 0
  while (start < characters.length) {
    while (start < characters.length && isSpace(start)) start += 1
    if (start >= characters.length) break
    let end = start
    let length = 0
    while (end < characters.length && length + (units[end] ?? 1) <= size) {
      length += units[end] ?? 1
      end += 1
    }
    if (end < characters.length) {
      // End at the last white space of the piece's second half, so a word is not cut where it can be helped.
      let cut = end
      while (cut > start + Math.floor((end - start) / 2) && !isSpace(cut)) cut -= 1
      if (cut > start + Math.floor((end - start) / 2)) end = cut
    }
    const cut = characters.slice(start, end).join("")
    const piece = cut.trim()
    if (piece.length > 0) passages.push({ text: PassageText.make(piece), offset: (startOf[start] ?? 0) + cut.length - cut.trimStart().length, length: piece.length })
    if (end >= characters.length) break
    // The next piece starts `overlap` characters back, at a word's start when one is within the overlap.
    let next = end
    let back = 0
    while (next > start + 1 && back + (units[next - 1] ?? 1) <= overlap) {
      next -= 1
      back += units[next] ?? 1
    }
    let word = next
    while (word < end && !(isSpace(word - 1) && !isSpace(word))) word += 1
    // No word starts within the overlap: a piece cut at white space is followed from there, with no overlap, and a
    // text with no white space there (a script written without spaces, a long word) overlaps by characters.
    start = word < end ? word : isSpace(end) ? end : Math.max(next, start + 1)
  }
  return Result.succeed(passages)
}

/** The options of `findPassages`, with their defaults, or why they are none. */
export const checkedFind = (options: FindPassagesOptions): Result.Result<{ readonly limit: number; readonly pool: number; readonly sources?: ReadonlyArray<PassageSource> }, string> => {
  const limit = options.limit ?? 8
  const pool = options.pool ?? 50
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) return Result.fail(`findPassages' limit is a whole number of 1 to 50, not ${String(limit)}`)
  if (!Number.isInteger(pool) || pool < 1 || pool > 100) return Result.fail(`findPassages' pool is a whole number of 1 to 100, not ${String(pool)}`)
  return Result.succeed({ limit, pool, ...(options.sources === undefined ? {} : { sources: options.sources }) })
}

/**
 * Two lists of passages fused by rank (ADR 0023's `1 / (10 + p)` for each list a passage is in, `p` its place from
 * 0), the first `limit`, ties by source then place.
 */
export const fusedPassages = (meaning: ReadonlyArray<FoundPassage>, words: ReadonlyArray<FoundPassage>, limit: number): ReadonlyArray<FusedPassage> => {
  const fused = new Map<string, { -readonly [K in keyof FusedPassage]: FusedPassage[K] }>()
  const keyOf = (found: FoundPassage) => `${found.source}\n${found.place}`
  const entryOf = (found: FoundPassage) => fused.get(keyOf(found)) ?? { source: found.source, place: found.place, offset: found.offset, length: found.length, text: found.text, score: 0, meaning: Option.none(), words: Option.none() }
  meaning.forEach((found, place) => {
    const entry = entryOf(found)
    fused.set(keyOf(found), { ...entry, score: entry.score + 1 / (10 + place), meaning: Option.some({ place, cosine: found.score }) })
  })
  words.forEach((found, place) => {
    const entry = entryOf(found)
    fused.set(keyOf(found), { ...entry, score: entry.score + 1 / (10 + place), words: Option.some({ place, score: found.score }) })
  })
  const order: Order.Order<FusedPassage> = Order.combine(
    Order.combine(Order.mapInput(Order.flip(Order.Number), (one: FusedPassage) => one.score), Order.mapInput(Order.String, (one: FusedPassage) => one.source)),
    Order.mapInput(Order.Number, (one: FusedPassage) => one.place),
  )
  return Arr.sort(Array.from(fused.values()), order).slice(0, limit)
}
