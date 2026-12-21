import { expect, test } from "bun:test"
import { Option } from "effect"
import { rankingMetrics } from "./ranking.entity.functions.js"

test("observations cannot credit missing hits, unlabelled anchors or invalid grades", () => {
  for (const metrics of [
    rankingMetrics([], { a: 1 }, 2, [1]),
    rankingMetrics(["a", "b"], { a: 1, b: 1 }, 1, [1]),
    rankingMetrics(["a"], { a: 1 }, 1, [2]),
    rankingMetrics(["b"], { a: 1 }, 1, [1]),
    rankingMetrics(["a"], { a: 1 }, 1, [Number.NaN]),
    rankingMetrics(["a"], { a: 1 }, 1, [-1]),
    rankingMetrics(["a"], { a: Number.POSITIVE_INFINITY }, 1),
    rankingMetrics(["a"], { a: 1 }, -1),
  ]) {
    expect([metrics.hit, metrics.precision, metrics.recall, metrics.mrr, metrics.ndcg, metrics.anchorNdcg].every(Option.isNone)).toBe(true)
  }
  const empty = rankingMetrics([], { a: 1 }, 2, [])
  expect([empty.hit, empty.mrr, empty.ndcg]).toEqual([Option.some(0), Option.some(0), Option.some(0)])
})

test("observations can suppress aliases, and repeated ids never gain a second credit", () => {
  const duplicate = rankingMetrics(["a", "a"], { a: 1 }, 2, [1, 1])
  expect([duplicate.duplicates, duplicate.precision, duplicate.ndcg, duplicate.recall])
    .toEqual([1, Option.some(0.5), Option.some(1), Option.some(1)])
  const alias = rankingMetrics(["a", "b", "c"], { a: 1, b: 1, c: 1 }, 2, [1, 0, 1])
  expect([alias.precision, alias.recall]).toEqual([Option.some(0.5), Option.some(1 / 3)])
  expect(Option.getOrThrow(alias.ndcg)).toBeCloseTo(1 / (1 + 1 / Math.log2(3)))
  expect(rankingMetrics(["a"], { a: 1024 }, 1).ndcg).toEqual(Option.some(1))
  expect(rankingMetrics(["toString", "a"], { a: 1 }, 2).anchorNdcg).toEqual(Option.some(1 / Math.log2(3)))
})
