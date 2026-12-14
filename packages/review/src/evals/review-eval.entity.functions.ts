import { Array as Arr, Option, Order } from "effect"
import type { FileDiff } from "../diff.entity.js"
import { FINDINGS_SHOWN } from "../review-report.entity.js"
import { FINDING_ORDER } from "../review-report.entity.functions.js"
import { mergeFindings } from "../vote.entity.functions.js"
import type { BucketMember } from "../vote.entity.js"
import type { GoldCase, GoldId, RecordedFinding, Replayed } from "./review-eval.entity.js"

/** A review's key in the recordings: the pull request and the first eight digits of the commit reviewed (`418-eaea24a5`). */
export const reviewKeyOf = (gold: Pick<GoldCase, "pr" | "reviewSha">): string => `${gold.pr}-${gold.reviewSha.slice(0, 8)}`

/** The known defects some of the findings were matched to, each once, in code-unit order. */
const goldsOf = (findings: ReadonlyArray<RecordedFinding>): ReadonlyArray<GoldId> =>
  Arr.sort(Arr.dedupe(findings.flatMap((finding) => (finding.judged === null ? [] : [finding.judged]))), Order.String)

/**
 * A review's recorded findings as a review with no check shows them: merged into buckets by the reviewer's own
 * `mergeFindings` (the vote off, as the command line runs) over the diffs given, each kept bucket's best finding in the
 * report's order (`FINDING_ORDER`: severity, then path, then line), the first `FINDINGS_SHOWN` shown. A known defect
 * is shown when a shown bucket's best finding, the one the report prints, was matched to it: another finding of the
 * bucket the person never reads. A change to the merge, to which finding is a bucket's best, or to the order moves
 * `shown`; nothing the reviewer does now moves `found`, which is the recorded draw's.
 */
export const replayed = (findings: ReadonlyArray<RecordedFinding>, files: ReadonlyArray<FileDiff>): Replayed => {
  const kept = mergeFindings(findings, files, { vote: false }).filter((bucket) => bucket.kept)
  const key = ({ turn, number }: BucketMember) => `${turn}/${number}`
  const matched = new Map(findings.map((finding) => [key(finding), finding]))
  const recorded = (member: BucketMember) => Option.toArray(Option.fromNullishOr(matched.get(key(member))))
  const ordered = Arr.sort(kept, Order.mapInput(FINDING_ORDER, (bucket: (typeof kept)[number]) => bucket.best))
  return {
    found: goldsOf(findings),
    onChange: goldsOf(kept.flatMap((bucket) => bucket.members.flatMap(recorded))),
    inFullReport: goldsOf(ordered.flatMap((bucket) => recorded(bucket.best))),
    shown: goldsOf(ordered.slice(0, FINDINGS_SHOWN).flatMap((bucket) => recorded(bucket.best))),
    findings: findings.length,
    kept: kept.length,
  }
}

/** Which stages retained at least one match for this defect. */
export const goldScore = (replay: Replayed, gold: GoldId) => ({
  found: replay.found.includes(gold),
  onChange: replay.onChange.includes(gold),
  inFullReport: replay.inFullReport.includes(gold),
  shown: replay.shown.includes(gold),
})

export const replayReason = (score: ReturnType<typeof goldScore>): string => {
  if (!score.found) return "No recorded finding matched the defect."
  if (!score.onChange) return "Every matching finding fell outside the changed lines."
  if (!score.inFullReport) return "Another claim represented each matching group."
  if (!score.shown) return "The match appears after the default cutoff. Use --all-findings to see it."
  return "The default report shows a match in the recorded groups. A whole review can rank it lower."
}
