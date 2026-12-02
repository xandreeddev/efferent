import { Array as Arr, Option, Order, Schema } from "effect"
import type { Vector } from "../embedder/embedder.entity.js"
import { cosine, notAVector, quoted } from "../embedder/embedder.entity.functions.js"
import { codePointOrder } from "../session-index/session-index.entity.functions.js"
import { KEY_LIMIT, KEYS_PAGE_LIMIT, VectorKey, VectorsRefused } from "./vector-store.entity.js"
import type { KeyPage, KeysRequest, Scored, SearchOptions, VectorEntry } from "./vector-store.entity.js"

const isKey = Schema.is(VectorKey)

/** Best first: the higher score, then the key, by code unit. A store that ranks elsewhere sorts its rows with it. */
export const bestFirst: Order.Order<Scored> = Order.combine(
  Order.mapInput(Order.flip(Order.Number), (scored: Scored) => scored.score),
  Order.mapInput(Order.String, (scored: Scored) => scored.key),
)

const KEPT_NONE = "Nothing of this put was kept."

/**
 * Why a store whose vectors are `dimension` numbers long (none, for a store that holds none) refuses a put, or
 * nothing when it takes it: a key that is no key, numbers that are no vector, or a vector of another length than the
 * store's or, in an empty store, than the put's first. A put is taken whole or not at all.
 */
export const refusedPut = (dimension: Option.Option<number>, entries: ReadonlyArray<VectorEntry>): Option.Option<VectorsRefused> => {
  let length = dimension
  for (const { key, vector } of entries) {
    if (!isKey(key)) {
      return Option.some(new VectorsRefused({ reason: "key", message: `${quoted(key)} is no key: a key is 1 to ${KEY_LIMIT} characters of well-formed Unicode. ${KEPT_NONE}` }))
    }
    const problem = notAVector(vector)
    if (Option.isSome(problem)) {
      return Option.some(new VectorsRefused({ reason: "vector", message: `The vector of ${quoted(key)} is no vector: ${problem.value}. ${KEPT_NONE}` }))
    }
    if (Option.isSome(length) && length.value !== vector.length) {
      return Option.some(new VectorsRefused({ reason: "dimension", message: `The vector of ${quoted(key)} is ${vector.length} numbers long, and this store's are ${length.value}. ${KEPT_NONE}` }))
    }
    length = Option.some(vector.length)
  }
  return Option.none()
}

/**
 * Why a store refuses a page of keys (ADR 0049): a limit that is no whole number of 1 to `KEYS_PAGE_LIMIT`, or a key
 * to start after that is no key (a surrogate alone among them, which two stores could order apart); or nothing.
 */
export const refusedKeys = (request: KeysRequest): Option.Option<VectorsRefused> =>
  !(Number.isInteger(request.limit) && request.limit >= 1 && request.limit <= KEYS_PAGE_LIMIT)
    ? Option.some(new VectorsRefused({ reason: "limit", message: `The limit ${String(request.limit)} is no whole number of 1 to ${KEYS_PAGE_LIMIT}.` }))
    : request.after !== undefined && !isKey(request.after)
    ? Option.some(new VectorsRefused({ reason: "key", message: `${quoted(request.after)} is no key to start a page after: a key is 1 to ${KEY_LIMIT} characters of well-formed Unicode.` }))
    : Option.none()

/**
 * A page of `keys` (ADR 0049): those after `request.after` in the order of their code points, at most its limit, and
 * the last of them when more follow. For a store that keeps its keys in the process; the limit checked first
 * (`refusedKeys`).
 */
export const keysPageOf = (keys: Iterable<VectorKey>, request: KeysRequest): KeyPage => {
  const after = request.after
  const ordered = Arr.sort(Array.from(keys).filter((key) => after === undefined || codePointOrder(key, after) > 0), codePointOrder)
  const page = ordered.slice(0, request.limit)
  const last = page.at(-1)
  return { keys: page, next: ordered.length > request.limit && last !== undefined ? Option.some(last) : Option.none() }
}

/**
 * Why a store whose vectors are `dimension` numbers long refuses a search, or nothing when it takes it: a limit that
 * is no whole number of at least 1, numbers that are no vector, or a vector of another length than the store's. A
 * store that holds no vector takes a search for any vector, and finds nothing.
 */
export const refusedSearch = (dimension: Option.Option<number>, vector: Vector, options: SearchOptions): Option.Option<VectorsRefused> => {
  if (!Number.isInteger(options.limit) || options.limit < 1) {
    return Option.some(new VectorsRefused({ reason: "limit", message: `The limit ${String(options.limit)} is no whole number of at least 1.` }))
  }
  const problem = notAVector(vector)
  if (Option.isSome(problem)) return Option.some(new VectorsRefused({ reason: "vector", message: `The vector searched for is no vector: ${problem.value}.` }))
  return Option.isSome(dimension) && dimension.value !== vector.length
    ? Option.some(new VectorsRefused({ reason: "dimension", message: `The vector searched for is ${vector.length} numbers long, and this store's are ${dimension.value}.` }))
    : Option.none()
}

/**
 * What a search finds among the vectors `stored`: the keys most alike to `vector` by cosine, best first, keys of one
 * score by code unit, at most `limit`. Given `among`, only its keys are candidates, a key not stored passed over, so
 * the result still holds `limit` keys when that many of them are stored.
 */
export const ranked = (stored: ReadonlyMap<VectorKey, Vector>, vector: Vector, options: SearchOptions): ReadonlyArray<Scored> => {
  const candidates = options.among === undefined ? Array.from(stored.keys()) : Arr.dedupe(options.among).filter((key) => stored.has(key))
  const scored = candidates.flatMap((key): ReadonlyArray<Scored> => {
    const kept = stored.get(key)
    return kept === undefined ? [] : [{ key, score: cosine(vector, kept) }]
  })
  return Arr.sort(scored, bestFirst).slice(0, options.limit)
}
