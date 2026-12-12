import { describe, expect, test } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { kernel } from "@xandreed/core"
import { inMemoryVectors, inProcessJournal, recallKnowledgeByMeaning, recordedEmbedder, sessions } from "./index.js"
import type { MeaningOptions } from "./index.js"
import { ended } from "./contracts/knowledge/knowledge.testing.js"
import { KEPT, keep, recording } from "./knowledge-meaning.testing.js"

/**
 * Replay the same e5-small-v2 recording with one relevant memory among distractors. Then forget that memory
 * without clearing the index and repeat the query. A correct answer retrieves the current sentence and its
 * correction history. A correct abstention sends nothing. Returning any forgotten record fails independently.
 * The 0.78 floor is a sensitivity check on this recording (ADR 0025). It was chosen on these examples.
 */
const cases = [
  { query: "Where does Ana Silva work?", current: "m1", before: [] },
  { query: "Who keeps a bird?", current: "m3", before: [] },
  { query: "Who gives music lessons?", current: "m9", before: ["m8"] },
]

const vector = { seed: 0, words: 0, meaning: 1 }
const modes: Array<{ name: string; options: MeaningOptions; correct: number; abstained: number }> = [
  { name: "keywords", options: { weights: { seed: 0, words: 1, meaning: 0 } }, correct: 1, abstained: 2 },
  { name: "vectors", options: { weights: vector }, correct: 3, abstained: 0 },
  { name: "hybrid", options: {}, correct: 3, abstained: 0 },
  { name: "vectors with floor", options: { weights: vector, floor: 0.78 }, correct: 3, abstained: 3 },
  { name: "hybrid with floor", options: { floor: 0.78 }, correct: 3, abstained: 2 },
]

const runCase = ({ query, current, before }: typeof cases[number], options: MeaningOptions) => {
  const store = sessions().pipe(Layer.provideMerge(inProcessJournal()), Layer.provideMerge(kernel()))
  const recall = recallKnowledgeByMeaning({ last: query, before: { user: "", answer: "" } }, {
    limit: 1, walk: 0, stopWords: ["who", "where", "does", "a"], ...options,
  })
  return Effect.gen(function* () {
    yield* keep(KEPT)
    const positive = yield* recall
    yield* keep([ended(current, "asked", { from: "s2" })])
    const negative = yield* recall
    for (const result of [positive, negative]) {
      expect(Option.map(result.meaning, (by) => by.skipped)).toEqual(Option.some(Option.none()))
    }
    const first = positive.sent[0]
    const forgotten = new Set([current, ...before])
    const leaked = negative.sent.flatMap((one) => [one.memory, ...one.before]).filter((memory) => forgotten.has(memory.id))
    expect(leaked).toEqual([])
    return {
      correct: first?.memory.id === current && first.before.length === before.length && first.before.every((memory, at) => memory.id === before[at]),
      abstained: negative.sent.length === 0,
    }
  }).pipe(Effect.provide(Layer.mergeAll(store, recordedEmbedder(recording), inMemoryVectors())))
}

describe("memory retrieval v1, three top-one queries and three abstention controls", () => {
  test.each(modes)("$name with $correct correct retrievals and $abstained abstentions", async ({ options, correct, abstained }) => {
    expect(recording.model).toBe("Xenova/e5-small-v2")
    const scores = await Effect.runPromise(Effect.forEach(cases, (item) => runCase(item, options), { concurrency: 1 }))
    expect(scores.filter((score) => score.correct)).toHaveLength(correct)
    expect(scores.filter((score) => score.abstained)).toHaveLength(abstained)
  })
})
