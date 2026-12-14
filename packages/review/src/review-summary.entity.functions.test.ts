import { describe, expect, test } from "bun:test"
import { Effect, Option, Schema } from "effect"
import { GroupNumber } from "./file-group.entity.js"
import { CheckNumber, TurnNumber } from "./finding.entity.js"
import { CommitSha, PullNumber, RepoName } from "./pull-request.entity.js"
import { ReviewReport } from "./review-report.entity.js"
import { ReviewSummary } from "./review-summary.entity.js"
import { decodeReviewSummary, summarizeReview } from "./review-summary.entity.functions.js"
import { BucketNumber } from "./vote.entity.js"

const path = "src/payment.ts"
const turn = TurnNumber.make(1)
const check = CheckNumber.make(1)
const bucket = BucketNumber.make(1)
const member = { turn, number: 1 }
const finding = { ...member, path, line: 42, kind: "bug", severity: "medium", claim: "Wrong total.", evidence: "return amount * 2" } as const
const reason = "The charge is doubled."
const usage = { calls: 1, input: 20, cached: 10, output: 5, cost: 0.01 }
const call = { step: 1, tokens: Option.some({ input: 20, cached: 10, output: 5 }), cost: 0.01 }
const finder = { stage: { _tag: "Find", turn }, session: Option.none(), ended: { _tag: "Answered", summary: "Done." }, calls: [call], opened: [path] } as const
const group = { group: { number: GroupNumber.make(1), package: ".", paths: [path], tokens: 10 }, turn: Option.some(turn), notReviewed: "", skills: [] }
const judgement = {
  bucket, finding: member, check, verdict: Option.some({ check, outcome: "confirmed" as const, quote: finding.evidence, reason }),
  quoteHolds: true, outcome: "confirmed", why: "",
} as const
const report: ReviewReport = {
  run: "one", repo: RepoName.make("owner/project"), number: PullNumber.make(7),
  at: { source: "head", sha: CommitSha.make("b".repeat(40)), base: CommitSha.make("a".repeat(40)) },
  model: "test", toolsVersion: "tools", promptVersion: "prompt", hostTools: [],
  limits: { readTokens: Option.none(), replayThinking: true }, effort: { find: "default", check: "default" },
  focus: "groups", finder: "candidates", vote: false, complete: true, verify: true, changedFiles: 1, packedFiles: 1, wallMs: 200,
  turnsAsked: 1, turns: [finder], groups: [group], ungrouped: [], notes: [], findings: [finding],
  checks: [{ ...finder, stage: { _tag: "Verify", check }, ended: { _tag: "Judged" } }],
  buckets: [{ number: bucket, path, kind: "bug", line: 42, endLine: 42, members: [member], votes: 1, best: finding, kept: true, why: "kept" }],
  verdicts: [judgement], reported: [{ ...finding, bucket, votes: 1, checked: reason, restatesCi: false }], unsettled: [],
  stages: { find: usage, verify: usage }, usage: { calls: 2, input: 40, cached: 20, output: 10, cost: 0.02 },
}

describe("review.json summaries", () => {
  test("the stored report decodes, the summary is JSON, and a matched verdict gets its actual reason", async () => {
    const json = await Effect.runPromise(Schema.encodeEffect(Schema.fromJsonString(ReviewReport))(report))
    const summary = await Effect.runPromise(decodeReviewSummary(json))
    expect(summary).toEqual({
      mode: "review", run: "one", repo: "owner/project", number: 7, head: "b".repeat(40), model: "test",
      complete: true, verify: true, turns: 1, turnsAsked: 1, checks: 1, changedFiles: 1, packedFiles: 1, wallMs: 200, focus: "groups",
      reported: report.reported, unsettled: [], notes: [], generatedNoteCount: 0, usage: report.usage,
      coverage: [{ path, status: "Group 1 answered" }], coverageComplete: true,
    })
    expect(await Effect.runPromise(Schema.decodeUnknownEffect(Schema.fromJsonString(ReviewSummary))(JSON.stringify(summary)))).toEqual(summary)
  })

  test("the importer derives its warning count even if report notes copy warnings and the input claims a different count", async () => {
    const warning = "This is an interim report. Later stages may change the results."
    const encoded = await Effect.runPromise(Schema.encodeEffect(ReviewReport)({ ...report, complete: false, notes: [warning] }))
    expect(encoded).not.toHaveProperty("generatedNoteCount")
    const summary = await Effect.runPromise(decodeReviewSummary(JSON.stringify({ ...encoded, generatedNoteCount: 2 })))
    expect(summary.notes).toEqual([warning, warning])
    expect(summary.generatedNoteCount).toBe(1)
  })

  test("corrupt nested data, summaries in place of reports and bad JSON produce a safe diagnostic", async () => {
    const encoded = await Effect.runPromise(Schema.encodeEffect(ReviewReport)(report))
    for (const json of ["bad JSON", JSON.stringify(summarizeReview(report)), JSON.stringify({ ...encoded, turns: [{ calls: "secret" }] })]) {
      const result = await Effect.runPromise(Effect.result(decodeReviewSummary(json)))
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "report", message: "Expected a review.json file from this version of the reviewer." } })
    }
  })

  test("checked text alone, a missing quote, a different claim or a different verdict cannot establish confirmation", () => {
    for (const patch of [
      { checks: [] }, { verdicts: [] }, { verdicts: [{ ...judgement, quoteHolds: false }] },
      { verdicts: [{ ...judgement, verdict: Option.some({ check, outcome: "confirmed" as const, quote: "", reason }) }] },
      { verdicts: [{ ...judgement, verdict: Option.some({ check, outcome: "refuted" as const, quote: finding.evidence, reason }) }] },
      { verdicts: [{ ...judgement, check: CheckNumber.make(2) }] },
      { findings: [{ ...finding, claim: "Another claim." }] }, { buckets: [] },
    ]) {
      const summary = summarizeReview({ ...report, ...patch })
      expect(summary.reported).toEqual([])
      expect(summary.unsettled).toMatchObject([{ ...finding, checked: "No matching confirmation with a checked quote was recorded." }])
      expect(summary.coverageComplete).toBe(false)
    }
    const unchecked = summarizeReview({ ...report, verify: false, checks: [], verdicts: [] })
    expect(unchecked.reported[0]?.checked).toBe("")
    expect(unchecked.verify).toBe(false)
    expect(unchecked.coverageComplete).toBe(false)
  })

  test("interim findings are visible before merge without implying votes or confirmation", async () => {
    const partial = { ...report, complete: false, buckets: [], checks: [], verdicts: [], reported: [] }
    const json = await Effect.runPromise(Schema.encodeEffect(Schema.fromJsonString(ReviewReport))(partial))
    const summary = await Effect.runPromise(decodeReviewSummary(json))
    expect(summary.coverageComplete).toBe(false)
    expect(summary.reported).toEqual([])
    expect(summary.unsettled).toMatchObject([{ ...finding, votes: 0, checked: "Awaiting merge. No verdict is available." }])
    expect(summary.notes.join(" ")).toContain("provisional")
  })

  test("duplicate references or contradictory classifications cannot confer a confirmed badge", () => {
    const group = report.buckets[0]!
    for (const patch of [
      { turns: [] }, { turns: [finder, finder] }, { checks: [...report.checks, ...report.checks] }, { verdicts: [judgement, judgement] },
      { buckets: [group, group] }, { buckets: [{ ...group, path: "other.ts" }] },
      { buckets: [{ ...group, members: [member, member] }] },
      { findings: [{ ...finding, claim: "Other." }, finding] },
      { reported: [...report.reported, ...report.reported] }, { unsettled: report.reported },
    ]) {
      const summary = summarizeReview({ ...report, ...patch })
      expect(summary.reported).toEqual([])
      expect(summary.unsettled.length).toBe(1)
      expect(summary.coverageComplete).toBe(false)
    }
  })

  test("only the checked quote is displayed as confirmed evidence and it must satisfy the stock minimum", () => {
    const withQuote = (quote: string) => summarizeReview({ ...report, verdicts: [
      { ...judgement, verdict: Option.some({ check, outcome: "confirmed", quote, reason }) },
    ] })
    for (const text of ["}", "return", "123456789| a + b"]) {
      expect(withQuote(text).reported).toEqual([])
      expect(withQuote(text).coverageComplete).toBe(false)
    }
    const quote = "return amount * quantity"
    expect(withQuote(quote).reported[0]?.evidence).toBe(quote)
    expect(report.reported[0]?.evidence).toBe(finding.evidence)
  })

  test("opposing verdicts on a single claim are unsettled in either order, and uncertainty can be resolved later", () => {
    const second = CheckNumber.make(2)
    const checks: ReviewReport["checks"] = [...report.checks, { ...finder, stage: { _tag: "Verify", check: second }, ended: { _tag: "Judged" } }]
    const opposite = {
      ...judgement, check: second, outcome: "refuted" as const,
      verdict: Option.some({ check: second, outcome: "refuted" as const, quote: "", reason: "Working as intended." }),
    }
    for (const verdicts of [[judgement, opposite], [opposite, judgement]]) {
      const summary = summarizeReview({ ...report, checks, verdicts })
      expect(summary.reported).toEqual([])
      expect(summary.unsettled.length).toBe(1)
      expect(summary.unsettled[0]?.checked).toContain("both confirmed and refuted")
      expect(summary.coverageComplete).toBe(false)
    }
    const resolved = summarizeReview({ ...report, checks, verdicts: [
      { ...judgement, outcome: "unsure", quoteHolds: false, verdict: Option.some({ check, outcome: "unsure", quote: "", reason: "Need context." }) },
      { ...judgement, check: second, verdict: Option.some({ check: second, outcome: "confirmed", quote: finding.evidence, reason }) },
    ] })
    expect(resolved.reported).toEqual(report.reported)
    expect(resolved.unsettled).toEqual([])
  })

  test("an unchecked kept bucket survives as a candidate, a refuted one stays out", () => {
    const unchecked = summarizeReview({ ...report, reported: [], verdicts: [{ ...judgement, outcome: "unchecked", quoteHolds: false, verdict: Option.none() }] })
    expect(unchecked.unsettled).toMatchObject([{ path, checked: "This claim has no conclusive check." }])
    expect(unchecked.coverageComplete).toBe(false)
    const refuted = summarizeReview({ ...report, reported: [], verdicts: [{ ...judgement, outcome: "refuted", verdict: Option.some({ check, outcome: "refuted", quote: "", reason: "This is intentional." }) }] })
    expect(refuted.unsettled).toEqual([])
    expect(refuted.coverageComplete).toBe(true)
  })

  test("incomplete coverage stays visible without leaking failed calls into notes", () => {
    for (const patch of [
      { complete: false }, { turnsAsked: 2 }, { turns: [] }, { groups: [] }, { turns: [{ ...finder, opened: [] }] },
      { turnsAsked: 2, turns: [finder, finder] },
      { changedFiles: 2, ungrouped: [{ path: "README.md", why: "docs" }] },
      { groups: [{ ...group, notReviewed: "private details" }] },
      { turns: [{ ...finder, ended: { _tag: "ModelFailed" as const, message: "private details" } }] },
      { focus: "whole" as const },
    ]) {
      const summary = summarizeReview({ ...report, ...patch })
      expect(summary.coverageComplete).toBe(false)
      expect(JSON.stringify(summary)).not.toContain("private details")
    }
  })
})
