import { Array as Arr, Effect, Option, Schema } from "effect"
import { Finding } from "./finding.entity.js"
import type { Verdict } from "./finding.entity.js"
import { NOT_REVIEWED_BECAUSE } from "./file-group.entity.js"
import { ReviewReport } from "./review-report.entity.js"
import type { ReportedFinding } from "./review-report.entity.js"
import { FINDING_ORDER } from "./review-report.entity.functions.js"
import { ReviewSummaryError } from "./review-summary.entity.js"
import type { ReviewCoverage, ReviewSummary } from "./review-summary.entity.js"
import { INCOMPLETE_BECAUSE } from "./review-turn.entity.js"
import type { TurnEnded } from "./review-turn.entity.js"
import { BucketNumber } from "./vote.entity.js"
import type { BucketMember } from "./vote.entity.js"
import { hasCodeLine } from "./vote.entity.functions.js"

const incomplete = (ended: TurnEnded) =>
  ended._tag === "Answered" || ended._tag === "Judged" ? "" : INCOMPLETE_BECAUSE[ended._tag]

/** An ambiguous reference must resolve to neither record, independent of their order in the file. */
const uniqueIndex = <A, K>(rows: ReadonlyArray<A>, key: (row: A) => K): ReadonlyMap<K, A> => {
  const index = new Map<K, A>()
  const seen = new Set<K>()
  for (const row of rows) {
    const id = key(row)
    if (seen.has(id)) index.delete(id)
    else index.set(id, row)
    seen.add(id)
  }
  return index
}

const finderIndex = (report: ReviewReport) => uniqueIndex(report.turns.flatMap((turn) => turn.stage._tag === "Find"
  ? [{ number: turn.stage.turn, ended: turn.ended, opened: new Set(turn.opened) }] : []), (turn) => turn.number)

/** A whole review lists opened files only. A group can finish without opening every file it was shown. */
const coverageOf = (report: ReviewReport, turns: ReturnType<typeof finderIndex>): { readonly coverage: ReadonlyArray<ReviewCoverage>; readonly allOpened: boolean } => {
  if (report.focus === "whole") {
    const requested = new Set(report.turns.flatMap((turn) => turn.opened))
    return { coverage: Array.from(requested, (path) => ({ path, status: "Read requested" })), allOpened: false }
  }
  const assigned = new Set<number>()
  let allOpened = report.changedFiles > 0 && report.ungrouped.length === 0 && report.turnsAsked === report.turns.length
    && turns.size === report.turns.length && turns.size === report.groups.length
    && new Set(report.groups.map(({ group }) => group.number)).size === report.groups.length
    && report.turns.every((turn) => turn.ended._tag === "Answered" && turn.calls.length > 0)
  const coverage = report.groups.flatMap(({ group, turn, notReviewed }) => {
    const result = Option.isSome(turn) ? turns.get(turn.value) : undefined
    // A provider error can be part of notReviewed. Only the stock skip reasons belong in the host's UI.
    const skipped = Object.values(NOT_REVIEWED_BECAUSE).find((reason) => reason === notReviewed) ?? NOT_REVIEWED_BECAUSE.noCall
    const status = notReviewed !== "" ? `Skipped · ${skipped}`
      : result === undefined ? "No turn recorded"
        : incomplete(result.ended) !== "" ? `Incomplete · ${incomplete(result.ended)}` : `Group ${group.number} answered`
    if (Option.isSome(turn)) assigned.add(turn.value)
    if (notReviewed !== "" || result === undefined || group.paths.length === 0) allOpened = false
    return group.paths.map((path) => {
      const missing = notReviewed === "" && result?.ended._tag === "Answered" && !result.opened.has(path)
      if (missing) allOpened = false
      return { path, status: missing ? `${status} · no successful read recorded` : status }
    })
  })
  for (const { path, why } of report.ungrouped) coverage.push({ path, status: `Outside groups · ${why}` })
  const paths = new Set(coverage.map((entry) => entry.path))
  return { coverage, allOpened: allOpened && assigned.size === turns.size && coverage.length === report.changedFiles
    && paths.size === report.changedFiles && report.findings.every((item) => paths.has(item.path)) }
}

const sameFinding = Schema.toEquivalence(Finding)
const member = (finding: BucketMember) => `${finding.turn}/${finding.number}`

/** Before the first merge the saved record contains finder claims only. Give each a provisional display number. */
const awaitingMerge = (report: ReviewReport) => !report.complete && report.findings.length > 0
  && report.buckets.length === 0 && report.reported.length === 0 && report.unsettled.length === 0
  && report.checks.length === 0 && report.verdicts.length === 0

/**
 * A report can only establish internal consistency. Require matching evidence inside it before showing a
 * confirmation. A skipped check leaves a candidate for human review, never a successful verification.
 */
const checkEvidence = (report: ReviewReport, turns: ReturnType<typeof finderIndex>) => {
  const checks = uniqueIndex(report.checks.flatMap(({ stage, ended }) => stage._tag === "Verify" ? [{ check: stage.check, ended }] : []), (item) => item.check)
  const verdicts = uniqueIndex(report.verdicts, (item) => item.check)
  const buckets = uniqueIndex(report.buckets, (bucket) => bucket.number)
  const findings = uniqueIndex(report.findings, member)
  const members = report.buckets.flatMap((bucket) => bucket.members.map((item) => ({ key: member(item), bucket: bucket.number })))
  const membership = uniqueIndex(members, (item) => item.key)
  const confirmed = new Map<string, Verdict>()
  const refuted = new Set<string>()
  const conflicts = new Set<string>()
  let checked = checks.size === report.checks.length && checks.size === report.verdicts.length && checks.size === verdicts.size
    && buckets.size === report.buckets.length && findings.size === report.findings.length && membership.size === members.length
    && membership.size === findings.size && report.findings.every((item) => membership.has(member(item)) && turns.has(item.turn))
  for (const { bucket, check, finding, outcome, verdict, quoteHolds } of verdicts.values()) {
    const key = member(finding)
    const group = buckets.get(bucket)
    const source = findings.get(key)
    if (checks.get(check)?.ended._tag !== "Judged" || Option.isNone(verdict) || verdict.value.check !== check || verdict.value.outcome !== outcome
      || !group?.kept || group.why !== "kept" || source === undefined || !turns.has(source.turn) || membership.get(key)?.bucket !== bucket
      || source.path !== group.path || source.line < group.line || source.line > group.endLine || verdict.value.reason.trim() === "") {
      checked = false
      continue
    }
    if (outcome === "confirmed" && quoteHolds && hasCodeLine(verdict.value.quote)) {
      const previous = confirmed.get(key)
      if (previous === undefined || check < previous.check) confirmed.set(key, verdict.value)
    } else if (outcome === "refuted") refuted.add(key)
    else checked = false
  }
  // Different claims in one bucket can legitimately disagree. Conflicting checks of the very same claim cannot
  // establish a verdict either way, even if they arrived in separate verification rounds.
  for (const key of confirmed.keys()) {
    if (!refuted.delete(key)) continue
    conflicts.add(key)
    confirmed.delete(key)
    checked = false
  }
  return { findings, membership, buckets, confirmed, refuted, conflicts, checked }
}

const conflictReason = "The same claim was both confirmed and refuted. Review the conflicting verdicts."

const findingsOf = (report: ReviewReport, turns: ReturnType<typeof finderIndex>) => {
  if (awaitingMerge(report)) {
    const unsettled = Arr.sort(report.findings, FINDING_ORDER).map((finding, i) => ({
      ...finding, bucket: BucketNumber.make(i + 1), votes: 0, restatesCi: false, checked: "Awaiting merge. No verdict is available.",
    }))
    return { reported: [], unsettled, checked: false }
  }
  if (!report.verify) return { reported: report.reported.map((item) => ({ ...item, checked: "" })), unsettled: report.unsettled, checked: false }
  const { findings, membership, buckets, confirmed, refuted, conflicts, checked } = checkEvidence(report, turns)
  const reported: Array<ReportedFinding> = []
  const shown = new Set<number>()
  const uncertain = new Map(report.unsettled.map((item) => [item.bucket, item]))
  const uniqueReports = uniqueIndex(report.reported, (item) => item.bucket)
  for (const item of report.reported) {
    const key = member(item)
    const source = findings.get(key)
    const confirmation = confirmed.get(key)
    if (uniqueReports.has(item.bucket) && !uncertain.has(item.bucket) && membership.get(key)?.bucket === item.bucket
      && source !== undefined && confirmation !== undefined && sameFinding(source, item)) {
      reported.push({ ...item, checked: confirmation.reason, evidence: confirmation.quote })
      shown.add(item.bucket)
    } else uncertain.set(item.bucket, { ...item, checked: conflicts.has(key) ? conflictReason : "No matching confirmation with a checked quote was recorded." })
  }
  for (const bucket of buckets.values()) {
    if (!bucket.kept || uncertain.has(bucket.number) || shown.has(bucket.number)) continue
    const pending = bucket.members.map((item) => findings.get(member(item))).find((item) => item !== undefined && !refuted.has(member(item)))
    if (pending === undefined) continue
    uncertain.set(bucket.number, { ...pending, bucket: bucket.number, votes: bucket.votes, checked: conflicts.has(member(pending)) ? conflictReason : "This claim has no conclusive check.", restatesCi: false })
  }
  const concluded = report.buckets.every((bucket) => bucket.kept
    ? shown.has(bucket.number) || (bucket.members.length > 0 && bucket.members.every((item) => refuted.has(member(item))))
    : bucket.why !== "kept")
  return { reported, unsettled: Arr.sort(Array.from(uncertain.values()), FINDING_ORDER), checked: checked && uncertain.size === 0 && concluded }
}

/** Expose incomplete work even when the last stage ran and no finding was confirmed. */
export const summarizeReview = (report: ReviewReport): ReviewSummary => {
  const turns = finderIndex(report)
  const { coverage, allOpened } = coverageOf(report, turns)
  const { reported, unsettled, checked } = findingsOf(report, turns)
  const notes: Array<string> = []
  if (!report.complete) notes.push("This is an interim report. Later stages may change the results.")
  if (awaitingMerge(report)) notes.push("These are unmerged candidates. Their display numbers are provisional, and several may describe the same issue.")
  if (report.complete && report.turns.length === 0) notes.push("No finder turn ran.")
  if (report.turnsAsked > report.turns.length) notes.push(`${report.turnsAsked - report.turns.length} requested finder turns did not start.`)
  if (report.focus === "whole") notes.push("Coverage lists read requests only. The packed diff can include other files.")
  const skipped = report.groups.filter((group) => group.notReviewed !== "").length
  if (skipped > 0) notes.push(`Groups skipped or without an answer · ${skipped}`)
  const unchecked = report.verdicts.filter((check) => check.outcome === "unchecked").length
  if (unchecked > 0) notes.push(`Checks without a verdict · ${unchecked}.`)
  if (!report.verify) notes.push("Verification was off. The findings have no independent check.")
  if (reported.length < report.reported.length) notes.push("Some findings had missing or conflicting confirmation evidence. They need human review.")
  for (const turn of report.turns) {
    const why = incomplete(turn.ended)
    if (why !== "" && turn.stage._tag === "Find") notes.push(`Finder turn ${turn.stage.turn} incomplete · ${why}`)
  }
  return {
    mode: "review", run: report.run, repo: report.repo, number: report.number, head: report.at.sha,
    model: report.model, focus: report.focus, complete: report.complete, verify: report.verify,
    changedFiles: report.changedFiles, packedFiles: report.packedFiles, wallMs: report.wallMs, usage: report.usage,
    notes: [...notes, ...report.notes], generatedNoteCount: notes.length,
    reported, unsettled, turns: report.turns.length, turnsAsked: report.turnsAsked, checks: report.checks.length,
    coverage, coverageComplete: report.complete && allOpened && checked,
  }
}

/** Decode the complete current review.json contract before projecting any of it into a host's display. */
export const decodeReviewSummary = (json: string): Effect.Effect<ReviewSummary, ReviewSummaryError> =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(ReviewReport))(json).pipe(
    Effect.map(summarizeReview),
    Effect.mapError((cause) => new ReviewSummaryError({ reason: "report", message: "Expected a review.json file from this version of the reviewer.", cause })),
  )
