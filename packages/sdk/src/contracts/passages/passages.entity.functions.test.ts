import { describe, expect, test } from "bun:test"
import { Option, Result } from "effect"
import { PassageSource, PassageText } from "./passages.entity.js"
import type { FoundPassage } from "./passages.entity.js"
import { checkedFind, fusedPassages, passagesOf, wordsOf } from "./passages.entity.functions.js"

const pieces = (text: string, size: number, overlap: number) => Result.getOrThrow(passagesOf(text, { size, overlap }))

describe("a text cut into passages (ADR 0047)", () => {
  test("pieces end at white space and start at a word within the overlap, else where the one before was cut", () => {
    expect<unknown>(pieces("alpha beta gamma delta epsilon zeta eta theta iota kappa", 20, 6)).toEqual(["alpha beta gamma", "gamma delta epsilon", "zeta eta theta iota", "iota kappa"])
  })

  test("a text with no white space overlaps by characters, and a character is never cut in two", () => {
    expect<unknown>(pieces("abcdefghijklmnopqrstuvwxyz", 10, 3)).toEqual(["abcdefghij", "hijklmnopq", "opqrstuvwx", "vwxyz"])
    const faces = pieces("😀".repeat(9), 7, 2)
    expect<unknown>(faces).toEqual(["😀😀😀", "😀😀😀", "😀😀😀", "😀😀😀"])
    expect(faces.every((piece) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(piece))).toBe(true)
  })

  test("a short text is one passage, trimmed; white space alone is none; every piece is within the size", () => {
    expect<unknown>(Result.getOrThrow(passagesOf("  one two three \n"))).toEqual(["one two three"])
    expect<unknown>(Result.getOrThrow(passagesOf(" \n\t "))).toEqual([])
    const long = Array.from({ length: 400 }, (_, at) => `word${at}`).join(" ")
    const cut = Result.getOrThrow(passagesOf(long))
    expect(cut.length).toBeGreaterThan(2)
    expect(cut.every((piece) => piece.length <= 1000)).toBe(true)
    // Every word of the text is in some passage.
    expect(long.split(" ").every((word) => cut.some((piece) => piece.split(" ").includes(word)))).toBe(true)
  })

  test("options that are none are refused in words", () => {
    expect(passagesOf("text", { size: 1 })).toEqual(Result.fail("a passage's size is a whole number of 2 to 4000 characters, not 1"))
    expect(Result.isFailure(passagesOf("text", { size: 4001 }))).toBe(true)
    expect(passagesOf("text", { size: 10, overlap: 10 })).toEqual(Result.fail("a passage's overlap is a whole number of characters less than its size (10), not 10"))
    expect(Result.isFailure(passagesOf("text", { overlap: -1 }))).toBe(true)
    expect(Result.isFailure(checkedFind({ limit: 0 }))).toBe(true)
    expect(Result.isFailure(checkedFind({ pool: 101 }))).toBe(true)
  })
})

describe("the words a store in memory compares", () => {
  test("lower case, split on what is no letter, digit or mark, each once", () => {
    expect(wordsOf("Ana's café, CAFÉ and 2 ДОМА!")).toEqual(["ana", "s", "café", "and", "2", "дома"])
  })
})

describe("two lists of passages fused by rank", () => {
  const found = (source: string, place: number, score: number): FoundPassage => ({ source: PassageSource.make(source), place, text: PassageText.make(`${source} ${place}`), score })

  test("a passage in both lists comes first, each with its place and score in each list", () => {
    const fused = fusedPassages([found("a", 0, 0.9), found("b", 0, 0.8)], [found("b", 0, 3), found("c", 1, 2)], 3)
    expect(fused.map((one) => `${one.source}#${one.place}`)).toEqual(["b#0", "a#0", "c#1"])
    expect(fused[0]?.score).toBeCloseTo(1 / 11 + 1 / 10, 12)
    expect(fused[0]?.meaning).toEqual(Option.some({ place: 1, cosine: 0.8 }))
    expect(fused[0]?.words).toEqual(Option.some({ place: 0, score: 3 }))
    expect(fused[1]?.words).toEqual(Option.none())
    expect<unknown>(fusedPassages([found("a", 0, 1)], [found("b", 0, 1)], 1).map((one) => one.source)).toEqual(["a"])
  })
})
