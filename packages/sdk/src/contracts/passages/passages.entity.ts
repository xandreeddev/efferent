import { Schema } from "effect"
import type { Option } from "effect"
import { Vector } from "../embedder/embedder.entity.js"

/**
 * The most characters of a passage (ADR 0047): a page of text, enough to read alone, small enough that a few of them
 * fit in a model's request.
 *
 * @public
 */
export const PASSAGE_LIMIT = 4000

/**
 * A passage's text: 1 to `PASSAGE_LIMIT` characters, a piece of a document a host keeps (`passagesOf` makes them).
 *
 * @public
 */
export const PassageText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(PASSAGE_LIMIT)).pipe(Schema.brand("PassageText"))
export type PassageText = typeof PassageText.Type

/**
 * What a document is to a `PassageStore`: the host's own name for it (an attachment's, a page's), 1 to 200 characters,
 * what its passages are replaced and erased by.
 *
 * @public
 */
export const PassageSource = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).pipe(Schema.brand("PassageSource"))
export type PassageSource = typeof PassageSource.Type

/**
 * The most an offset or a length of a passage may be (ADR 0049): 2,147,483,647, the most a store's 32-bit integer
 * column holds (Postgres's `integer`), so every store takes and refuses the same places. A source of more UTF-16 code
 * units than that is cut before it is indexed.
 *
 * @public
 */
export const PASSAGE_PLACE_LIMIT = 2_147_483_647

/**
 * Where a passage's text starts in its source's text (ADR 0049), in UTF-16 code units, as JavaScript counts a string's
 * length: a whole number of 0 to `PASSAGE_PLACE_LIMIT`.
 *
 * @public
 */
export const PassageOffset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(PASSAGE_PLACE_LIMIT))

/**
 * How long a passage's text is in its source's text, in UTF-16 code units: a whole number of 1 to
 * `PASSAGE_PLACE_LIMIT`. A source's `text.slice(offset, offset + length)` is the passage's text, when `passagesOf` cut
 * it.
 *
 * @public
 */
export const PassageLength = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(PASSAGE_PLACE_LIMIT))

/**
 * A piece of a text `passagesOf` cut (ADR 0049): its text, and where it sits in the text it was cut from (`offset`
 * and `length`, in UTF-16 code units), so `text.slice(offset, offset + length)` is the piece.
 *
 * @public
 */
export const PassagePiece = Schema.Struct({ text: PassageText, offset: PassageOffset, length: PassageLength })
export type PassagePiece = typeof PassagePiece.Type

/**
 * A passage to keep: its text, where it sits in its source's text (`offset` and `length`, ADR 0049), and its vector,
 * which the model `PassageStore.put` names made from the text.
 *
 * @public
 */
export const PassageEntry = Schema.Struct({ text: PassageText, offset: PassageOffset, length: PassageLength, vector: Vector })
export type PassageEntry = typeof PassageEntry.Type

/**
 * A passage a search found: its source, its place in the source (from 0), where it sits in the source's text
 * (`offset` and `length`, as it was put, ADR 0049), its text and its score, a cosine for a search by meaning and the
 * store's own score for one by words.
 *
 * @public
 */
export const FoundPassage = Schema.Struct({ source: PassageSource, place: Schema.Int, offset: PassageOffset, length: PassageLength, text: PassageText, score: Schema.Finite })
export type FoundPassage = typeof FoundPassage.Type

/**
 * What a search of passages is asked for: at most `limit` passages (a whole number of at least 1), and, when `sources`
 * is given, only passages of those sources.
 *
 * @public
 */
export interface PassageSearch {
  readonly limit: number
  readonly sources?: ReadonlyArray<PassageSource>
}

/**
 * Why a store refused a put or a search: a text that is no passage (`text`), numbers that are no vector (`vector`), a
 * vector of another length than the owner's of that model (`dimension`), a model with no name (`model`), a limit
 * that is no whole number of at least 1 (`limit`), or a put whose owner's passages were erased since the put read the
 * owner's generation (`erased`, ADR 0046).
 *
 * @public
 */
export const PassagesRefusedBecause = Schema.Literals(["text", "vector", "dimension", "model", "limit", "erased"])
export type PassagesRefusedBecause = typeof PassagesRefusedBecause.Type

/**
 * A store refused a put or a search, and says why in words: a refused put keeps none of its passages, and the source
 * keeps those it had.
 *
 * @public
 */
export class PassagesRefused extends Schema.TaggedError<PassagesRefused>()("PassagesRefused", {
  reason: PassagesRefusedBecause,
  message: Schema.String,
}) {}

/**
 * The medium that holds the passages failed: a defect of the caller's call, as `VectorsUnavailable` is.
 *
 * @public
 */
export class PassagesUnavailable extends Schema.TaggedError<PassagesUnavailable>()("PassagesUnavailable", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/**
 * How a text is cut into passages (`passagesOf`): at most `size` characters each (1,000; 1 to `PASSAGE_LIMIT`), each
 * starting `overlap` characters before the end of the one before (100; less than `size`).
 *
 * @public
 */
export interface PassageSplit {
  readonly size?: number
  readonly overlap?: number
}

/**
 * A passage `findPassages` found, where it sits in its source's text (`offset`, `length`), with what each list made
 * of it: its place and cosine in the list by meaning, its
 * place and score in the list by words, and its fused score, `1 / (10 + p)` for each list it is in.
 *
 * @public
 */
export interface FusedPassage {
  readonly source: PassageSource
  readonly place: number
  readonly offset: number
  readonly length: number
  readonly text: PassageText
  readonly score: number
  readonly meaning: Option.Option<{ readonly place: number; readonly cosine: number }>
  readonly words: Option.Option<{ readonly place: number; readonly score: number }>
}

/**
 * What `findPassages` gives: the passages found, best first, and, when the list by meaning was skipped because the
 * embedder failed, why.
 *
 * @public
 */
export interface FoundPassages {
  readonly found: ReadonlyArray<FusedPassage>
  readonly skipped: Option.Option<string>
}

/**
 * How `findPassages` searches: the first `limit` passages (1 to 50, 8) of the fused lists, each list `pool` long (1
 * to 100, 50), only of `sources` when given.
 *
 * @public
 */
export interface FindPassagesOptions {
  readonly limit?: number
  readonly pool?: number
  readonly sources?: ReadonlyArray<PassageSource>
}
