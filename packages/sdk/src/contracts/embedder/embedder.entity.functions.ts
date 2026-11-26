import { Option } from "effect"
import type { Vector } from "./embedder.entity.js"

/**
 * How alike two vectors are: the cosine of the angle between them, from -1 (opposite) through 0 (unrelated) to 1
 * (the same direction, whatever their lengths). A vector of zeros points nowhere, so it is alike to nothing: 0.
 * Vectors of two lengths come from two kinds of embedding and are not compared: 0.
 *
 * @public
 */
export const cosine = (a: Vector, b: Vector): number => {
  if (a.length !== b.length) return 0
  // Each divided by its largest number first, so no square overflows or vanishes whatever their size.
  const scaledA = scaled(a)
  const scaledB = scaled(b)
  let dot = 0
  let squaresA = 0
  let squaresB = 0
  for (const [index, x] of scaledA.entries()) {
    const y = scaledB[index] ?? 0
    dot += x * y
    squaresA += x * x
    squaresB += y * y
  }
  if (squaresA === 0 || squaresB === 0) return 0
  // Rounding can carry the quotient of two equal directions a hair past 1.
  return Math.min(1, Math.max(-1, dot / Math.sqrt(squaresA * squaresB)))
}

/** A vector's numbers divided by the largest of them, or zeros: its direction, with no number past 1. */
const scaled = (vector: Vector): Vector => {
  const largest = vector.reduce((most, number) => Math.max(most, Math.abs(number)), 0)
  return largest === 0 || !Number.isFinite(largest) ? vector.map(() => 0) : vector.map((number) => number / largest)
}

/**
 * A vector of length 1 in the same direction, or the vector of zeros it is: its numbers divided by the largest of them
 * first, so no square overflows or vanishes whatever their size, then by its length. Cosine between two of them is
 * their dot product, always finite.
 *
 * @public
 */
export const unitVector = (vector: Vector): Vector => {
  const direction = scaled(vector)
  const length = Math.sqrt(direction.reduce((sum, number) => sum + number * number, 0))
  return length === 0 ? direction : direction.map((number) => number / length)
}

/** A text in words, quoted, cut at `limit` characters (never half a character) with what was cut counted. */
export const quoted = (text: string, limit = 80): string => {
  if (text.length <= limit) return JSON.stringify(text)
  const end = (text.charCodeAt(limit - 1) & 0xfc00) === 0xd800 ? limit - 1 : limit
  return `${JSON.stringify(text.slice(0, end))} [… ${text.length - end} characters clipped]`
}

/** The largest number a 32-bit float holds, which is what a store of vectors (pgvector's `vector`) keeps each number as. */
const FLOAT32_MAX = 3.4028234663852886e38

/**
 * Why numbers are no `Vector` (none, one that is not finite, or one past what a 32-bit float holds, which no store
 * of vectors could keep), in words, or nothing when they are one.
 */
export const notAVector = (numbers: ReadonlyArray<number>): Option.Option<string> => {
  if (numbers.length === 0) return Option.some("it holds no number")
  const at = numbers.findIndex((number) => !Number.isFinite(number))
  if (at !== -1) return Option.some(`its number at ${at} is ${String(numbers[at])}, not a finite number`)
  const past = numbers.findIndex((number) => Math.abs(number) > FLOAT32_MAX)
  return past === -1 ? Option.none() : Option.some(`its number at ${past} is ${String(numbers[past])}, more than a 32-bit float holds`)
}
