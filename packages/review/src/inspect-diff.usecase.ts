import { Array as Arr, Clock, Effect, Option, Result } from "effect"
import { clipTo } from "@xandreed/sdk"
import type { FileDiff } from "./diff.entity.js"
import { parseUnifiedDiff } from "./diff.entity.functions.js"
import { DROPPED_BECAUSE } from "./file-verdict.entity.js"
import { fileVerdict } from "./file-verdict.entity.functions.js"
import { EVIDENCE_LIMIT, TurnNumber } from "./finding.entity.js"
import type { FindingReport, Severity } from "./finding.entity.js"
import { isTestPath } from "./packed-diff.entity.functions.js"
import { FINDING_ORDER, runNameOf } from "./review-report.entity.functions.js"
import { ReviewSummaryError } from "./review-summary.entity.js"
import type { ReviewSummary } from "./review-summary.entity.js"
import { treePath } from "./review-tools.entity.functions.js"
import { BucketNumber } from "./vote.entity.js"

const MAX_BYTES = 1_048_576
const MAX_FILES = 1_000
const MAX_FINDINGS = 100
const focused = /^\s*(?:await\s+)?(?:it|test(?:\.describe)?|describe)(?:\.(?:concurrent|serial))?\.only(?:\s*\(|\.each\s*[(`])/
const invalid = (message: string) => Effect.fail(new ReviewSummaryError({ reason: "diff", message }))

const skipped = (file: FileDiff): Option.Option<string> => {
  const verdict = fileVerdict(file.path, file, [])
  if (verdict._tag === "Dropped") return Option.some(DROPPED_BECAUSE[verdict.reason])
  if (file.additions === 0) return Option.some("no added lines")
  return Option.none()
}

/** Scan only new-side additions. A conflict requires all three markers in order within one hunk. */
const scan = (file: FileDiff, report: (item: FindingReport) => void): void => {
  const { path } = file
  const test = isTestPath(path) && /\.[cm]?[jt]sx?$/i.test(path)
  for (const hunk of file.hunks) {
    let start = 0
    let opening = ""
    let divided = false
    for (const line of hunk.lines) {
      if (line._tag !== "Added") continue
      const { text } = line
      if (/^<<<<<<<(?: |$)/.test(text)) {
        start = line.line
        opening = text
        divided = false
      } else if (start > 0 && text === "=======") divided = true
      else if (start > 0 && /^>>>>>>>(?: |$)/.test(text)) {
        if (divided) report({
          path, line: start, endLine: line.line, severity: "high", kind: "bug",
          claim: "These lines look like an unresolved merge conflict. Resolve both sides or confirm this is an intentional example.",
          evidence: clipTo(`${opening}\n=======\n${text}`, EVIDENCE_LIMIT),
        })
        start = 0
        divided = false
      }
      if (test && focused.test(text)) report({
        path, line: line.line, severity: "medium", kind: "rule",
        claim: "This looks like a focused test. Remove .only so the runner can execute the rest of the suite.",
        evidence: clipTo(text, EVIDENCE_LIMIT),
      })
    }
  }
}

/**
 * Local checks for a pasted unified diff. No repository, model or shell is consulted. A clean scan establishes
 * neither correctness nor coverage of deleted code. Keep the amount parsed and the number of findings bounded.
 */
export const inspectDiff = Effect.fn("review.inspect_diff")(function* (diff: string) {
  const started = yield* Clock.currentTimeMillis
  if (diff.length > MAX_BYTES || new TextEncoder().encode(diff).byteLength > MAX_BYTES) return yield* invalid("Paste at most 1 MiB of unified diff.")
  const parsed = parseUnifiedDiff(diff.replaceAll("\r\n", "\n"), "paste")
  if (Result.isFailure(parsed)) return yield* invalid(`The patch does not read as a unified diff at line ${parsed.failure.line}. Include the file headers and complete hunks.`)
  const files = parsed.success
  if (files.length === 0 || files.length > MAX_FILES) return yield* invalid(`Paste a unified diff for 1 to ${MAX_FILES} files, including its file headers.`)
  const paths = new Set<string>()
  // Keep the first matches at each severity so a late conflict survives a long list of focused tests.
  const findings: Record<Severity, Array<FindingReport>> = { high: [], medium: [], low: [] }
  let matches = 0
  let inspected = 0
  const coverage: Array<{ path: string; status: string }> = []
  for (const file of files) {
    const { additions, deletions } = file
    const name = treePath(file.path)
    if (file.path.length > 4096 || Result.isFailure(name) || paths.has(name.success)) return yield* invalid("Each file must have one repository-relative path in the patch.")
    const path = name.success
    paths.add(path)
    if (!file.binary && file.hunks.length === 0 && file.change === "modified" && Option.isNone(file.modeChange)) return yield* invalid("A file header has no change. Include its complete hunks.")
    const counts = `+${additions} −${deletions}`
    const why = skipped(file)
    if (Option.isSome(why)) {
      coverage.push({ path, status: `Skipped · ${why.value} · ${counts}` })
      continue
    }
    inspected++
    coverage.push({ path, status: `Checked ${additions} added ${additions === 1 ? "line" : "lines"} · ${counts}` })
    scan({ ...file, path }, (finding) => {
      matches++
      const tier = findings[finding.severity]
      if (tier.length < MAX_FINDINGS) tier.push(finding)
    })
  }
  const visible = Arr.sort(Object.values(findings).flat(), FINDING_ORDER).slice(0, MAX_FINDINGS)
  const notes = [
    "Local checks only. Scans added lines for complete conflict blocks and JavaScript or TypeScript test files for .only calls. No model, test runner or repository access.",
    "These text patterns can match examples and miss defects. Removed lines and skipped files need separate review.",
    ...(inspected === 0 ? ["No eligible added lines were checked."] : []),
    ...(matches > visible.length ? [`Showing ${visible.length} of ${matches} matches, highest severity first.`] : []),
  ]
  return {
    mode: "diff", run: `diff-${runNameOf(started)}`, repo: "", number: 0, head: "", model: "Local checks",
    focus: "whole", complete: true, coverageComplete: false, verify: false, changedFiles: files.length, packedFiles: inspected,
    wallMs: Math.max(0, (yield* Clock.currentTimeMillis) - started), usage: { calls: 0, input: 0, cached: 0, output: 0, cost: 0 },
    turns: 0, turnsAsked: 0, checks: 0, notes, coverage, unsettled: [],
    reported: visible.map((finding, i) => ({
      ...finding, number: i + 1, bucket: BucketNumber.make(i + 1), turn: TurnNumber.make(1), votes: 0, checked: "", restatesCi: false,
    })),
  } satisfies ReviewSummary
})
