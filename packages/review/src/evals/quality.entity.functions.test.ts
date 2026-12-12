import { expect, test } from "bun:test"
import { Effect, Result, Schema } from "effect"
import { parseEvaluationApp } from "@xandreed/evals"
import quality from "./quality.adapter.js"
import { Adjudication, QualityBatch } from "./quality.entity.js"
import { blindReviews, scoreReviews } from "./quality.entity.functions.js"

// Synthetic unit fixtures. These exercise the review.json wire shape without opening any evaluation dataset.
const at = { sha: "a".repeat(40), base: "b".repeat(40), source: "sha" }
const repo = "owner/project"
const usage = { input: 20, cached: 0, output: 10, cost: 0.1, calls: 1 }
const claim = (number: number, severity: string) => ({
  path: "test.ts", line: number, severity, claim: `Claim ${number}`, kind: "bug", evidence: "private context",
  number, turn: 1, bucket: number, votes: 1, checked: "private verdict", restatesCi: false,
})
const review = (number: number, run: string, claims: ReadonlyArray<string>) => ({
  run, repo, number, at, model: "hidden-model", promptVersion: "prompt-1", toolsVersion: "tools-1", hostTools: [],
  limits: { replayThinking: false, readTokens: null }, focus: "whole", effort: { find: "default", check: "default" },
  groups: [], ungrouped: [], notes: [], finder: "strict", vote: false, verify: false, complete: true, turnsAsked: 1,
  turns: [{ stage: { _tag: "Find", turn: 1 }, session: null, ended: { _tag: "Answered", summary: "" },
    calls: [{ step: 1, tokens: null, cost: 0.1 }], opened: [] }],
  checks: [], findings: [], buckets: [], verdicts: [], reported: claims.map((severity, i) => claim(i + 1, severity)), unsettled: [],
  packedFiles: 1, changedFiles: 1, usage, stages: { find: usage, verify: { ...usage, input: 0, output: 0, cost: 0, calls: 0 } },
  wallMs: 100 * number,
})
const reports = [
  review(1, "first", ["high", "high"]), review(1, "second", ["high", "high"]),
  review(2, "first", ["medium"]), review(2, "second", []), review(3, "first", ["low"]), review(3, "second", []),
]
const candidate = { id: "hidden-candidate", version: "commit", reports }
const source = { protocol: "protocol-1", repetitions: 2, tuning: [{ repo, number: 4 }], candidates: [candidate] }
const batch = Schema.decodeUnknownSync(QualityBatch)(source)
const blind = Result.getOrThrow(blindReviews(batch))
const pull = (number: number, severities: string[]) => ({
  repo, number, sha: at.sha, base: at.base,
  defects: severities.map((severity, i) => ({ id: `pr-${number}-${i + 1}`, severity })),
})
const evidence = {
  batch: blind.batch, dataset: "unit", version: "1", rubric: "1", independent: true, blinded: true,
  pulls: [pull(1, ["high", "low"]), pull(2, ["medium"]), pull(3, [])],
  verdicts: blind.reviews.flatMap((row) => row.findings.map(({ finding }) =>
    ({ finding, defect: row.number === 3 ? null : `pr-${row.number}-1`, reason: "Synthetic adjudication" }))),
}
const labels = Schema.decodeUnknownSync(Adjudication)(evidence)

test("the separate config exposes only blinded preparation and scoring, and neither command needs a model", async () => {
  const app = await Effect.runPromise(parseEvaluationApp(quality))
  expect([Object.keys(app.commands), app.suites, app.runnables]).toEqual([["blind", "score"], [], []])
  expect((await Effect.runPromise(app.commands.blind!([]).pipe(Effect.flip))).code).toBe("invalid")
  expect((await Effect.runPromise(app.commands.score!(["--batch", "a", "--batch", "b"]).pipe(Effect.flip))).code).toBe("invalid")
  expect(blind.reviews).toHaveLength(6)
  expect(blindReviews(batch)).toEqual(Result.succeed(blind))
  for (const secret of ["hidden-candidate", "hidden-model", "prompt-1", "first", "private context", "private verdict", "wallMs", "cost"])
    expect(JSON.stringify(blind)).not.toContain(secret)
})

test("blinding uses each displayed list's cap and includes unchecked claims", () => {
  const report = {
    ...review(5, "test", Array.from({ length: 7 }, () => "high")),
    unsettled: [claim(8, "low")], findings: [claim(9, "medium")],
    verdicts: [{ bucket: 9, finding: { turn: 1, number: 9 }, check: 1, verdict: null, quoteHolds: false, outcome: "unchecked", why: "" }],
  }
  const input = Schema.decodeUnknownSync(QualityBatch)({ ...source, repetitions: 1, candidates: [{ ...candidate, reports: [report] }] })
  expect(Result.getOrThrow(blindReviews(input)).reviews[0]!.findings.map((item) => item.line)).toEqual([1, 2, 3, 4, 5, 6, 8, 9])
})

test("two draws of the same pull stay together and repeated claims earn one credit per review", () => {
  const score = Result.getOrThrow(scoreReviews(batch, labels))
  expect(scoreReviews(batch, labels)).toEqual(Result.succeed(score))
  const result = score.candidates[0]!
  expect([result.pullRequests, result.reviews, result.duplicateClaims]).toEqual([3, 6, 2])
  expect(result.precision).toMatchObject({ numerator: 3, denominator: 6, value: 0.5, pullRequests: 3, low: 0, high: 1 })
  expect(result.recall).toEqual({ numerator: 3, denominator: 6, value: 0.5, pullRequests: 2, low: 0.5, high: 0.5 })
  expect(result.falsePositivesPerCleanReview).toEqual({ numerator: 1, denominator: 2, value: 0.5, pullRequests: 1, low: null, high: null })
  expect(result.bySeverity.map((row) => [row.severity, row.precision.value, row.recall.value])).toEqual([
    ["high", 0.5, 1], ["medium", 1, 0.5], ["low", 0, 0],
  ])
  expect(result.costUsd.total).toBeCloseTo(0.6)
  expect(result.costUsd.mean).toBeCloseTo(0.1)
  expect(result.latencyMs).toEqual({ p50: 200, p95: 300 })
  expect(JSON.stringify(score)).not.toContain("Synthetic adjudication")
})

test("the same reviewed inventory applies to each candidate and silence is unavailable precision", () => {
  const other = { ...candidate, id: "silent", reports: reports.map((r) => review(r.number, `silent-${r.run}`, [])) }
  const input = Schema.decodeUnknownSync(QualityBatch)({ ...source, candidates: [candidate, other] })
  const joined = Result.getOrThrow(blindReviews(input))
  const scored = Result.getOrThrow(scoreReviews(input, { ...labels, batch: joined.batch }))
  expect(scored.candidates.map((row) => [row.precision.value, row.recall.value])).toEqual([[0.5, 0.5], [null, 0]])
})

test("incomplete coverage, tuning overlap, reused runs and configuration drift are refused before blinding", () => {
  const changed = (field: Partial<typeof reports[number]>) =>
    ({ ...source, candidates: [{ ...candidate, reports: [{ ...reports[0]!, ...field }, ...reports.slice(1)] }] })
  for (const input of [
    { ...source, tuning: [{ repo: repo.toUpperCase(), number: 1 }] },
    { ...source, candidates: [{ ...candidate, reports: reports.slice(1) }] },
    { ...source, candidates: [candidate, { ...candidate, id: "copied" }] },
    changed({ complete: false }), changed({ turns: [] }), changed({ model: "other" }), changed({ run: "second" }),
    changed({ at: { ...at, base: "c".repeat(40) } }),
  ]) expect(Result.isFailure(blindReviews(Schema.decodeUnknownSync(QualityBatch)(input)))).toBe(true)
})

test("unblinded labels, wrong commits, missing controls and unmatched verdicts cannot produce a score", () => {
  const decode = Schema.decodeUnknownResult(Adjudication)
  expect(Result.isFailure(decode({ ...evidence, blinded: false }))).toBe(true)
  expect(Result.isFailure(decode({ ...evidence, independent: false }))).toBe(true)
  const verdict = evidence.verdicts[0]!
  for (const change of [
    { batch: "0".repeat(64) }, { pulls: evidence.pulls.slice(1) },
    { pulls: [pull(1, ["high"]), pull(2, ["medium"]), pull(3, ["low"])] },
    { pulls: [{ ...evidence.pulls[0], sha: "b".repeat(40) }, ...evidence.pulls.slice(1)] },
    { verdicts: evidence.verdicts.slice(1) }, { verdicts: [...evidence.verdicts, verdict] },
    { verdicts: [{ ...verdict, finding: "0".repeat(64) }, ...evidence.verdicts.slice(1)] },
    { verdicts: [{ ...verdict, defect: "another-pull" }, ...evidence.verdicts.slice(1)] },
  ]) expect(Result.isFailure(scoreReviews(batch, Result.getOrThrow(decode({ ...evidence, ...change }))))).toBe(true)
})
