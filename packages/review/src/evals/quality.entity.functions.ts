import { Array as Arr, Order, Result } from "effect"
import { EvaluationError, fingerprint, percentile } from "@xandreed/evals"
import { Severity } from "../finding.entity.js"
import type { Finding } from "../finding.entity.js"
import { FINDINGS_SHOWN } from "../review-report.entity.js"
import type { ReviewReport } from "../review-report.entity.js"
import { FINISHED } from "../review-turn.entity.js"
import type { Adjudication, QualityBatch, Reference } from "./quality.entity.js"

const invalid = (message: string) => Result.fail(new EvaluationError({ code: "invalid", message }))
const pullKey = (pull: Pick<Reference, "repo" | "number">) => `${pull.repo.toLowerCase()}#${pull.number}`
const versionOf = ({ model, promptVersion, toolsVersion, hostTools, limits, effort, finder, vote, verify }: ReviewReport) =>
  ({ model, promptVersion, toolsVersion, hostTools, limits, effort, finder, vote, verify })

/** The three lists a reader sees in reportText, each capped separately. A judge gets the claim and location only. */
const displayed = (report: ReviewReport) => {
  const members = new Map(report.findings.map((finding) => [`${finding.turn}/${finding.number}`, finding]))
  const unchecked = report.verdicts.flatMap((check) => {
    const member = members.get(`${check.finding.turn}/${check.finding.number}`)
    return check.outcome === "unchecked" && member ? [member] : []
  })
  return [report.reported, report.unsettled, unchecked].flatMap((list) => list.slice(0, FINDINGS_SHOWN))
}

const blindReport = (report: ReviewReport) => {
  const review = fingerprint(report)
  const findings = displayed(report).map(({ path, line, endLine, severity, kind, claim }: Finding, index) =>
    ({ finding: fingerprint({ review, index }), path, line, endLine, severity, kind, claim }))
  return { review, repo: report.repo, number: report.number, sha: report.at.sha, base: report.at.base, findings }
}

/** No reference, candidate, draw, model, cost, internal verdict or file path to a report leaves this projection. */
export const blindReviews = (batch: QualityBatch) => {
  const candidates = new Set<string>()
  const runs = new Set<string>()
  const excluded = new Set(batch.tuning.map(pullKey))
  const commits = new Map<string, string>()
  const reviews = []
  for (const candidate of batch.candidates) {
    if (candidates.has(candidate.id)) return invalid("Repeated candidate")
    const version = fingerprint(versionOf(candidate.reports[0]))
    const counts = new Map<string, number>()
    for (const report of candidate.reports) {
      const key = pullKey(report)
      if (excluded.has(key)) return invalid("A held-out pull request was used for tuning")
      if (!report.complete || !report.turns.some((turn) => FINISHED.includes(turn.ended._tag))) return invalid("Review incomplete or no finder finished")
      if (!report.model || !report.promptVersion || !report.toolsVersion || fingerprint(versionOf(report)) !== version) return invalid("Candidate configuration missing or inconsistent")
      const run = JSON.stringify([key, report.run])
      if (!report.run || runs.has(run)) return invalid("Missing or repeated review run")
      runs.add(run)
      const commit = `${report.at.sha}/${report.at.base}`
      if (candidates.size === 0 && !commits.has(key)) commits.set(key, commit)
      if (commits.get(key) !== commit) return invalid("Candidate pull request or commit differs")
      counts.set(key, (counts.get(key) ?? 0) + 1)
      reviews.push(blindReport(report))
    }
    if (counts.size !== commits.size || Array.from(counts.values()).some((n) => n !== batch.repetitions))
      return invalid("Missing pull request or unequal repetitions")
    candidates.add(candidate.id)
  }
  return Result.succeed({
    batch: fingerprint(batch),
    reviews: Arr.sort(reviews, Order.mapInput(Order.String, (row: ReturnType<typeof blindReport>) => row.review)),
  })
}

/** A deterministic 95% percentile bootstrap over pull requests. Keep all draws for a pull together. */
const estimate = (groups: ReadonlyArray<readonly [number, number]>) => {
  const numerator = groups.reduce((sum, [n]) => sum + n, 0)
  const denominator = groups.reduce((sum, [, d]) => sum + d, 0)
  const eligible = groups.filter(([, d]) => d > 0)
  const ratios: number[] = []
  // A fixed xorshift32 stream makes rescoring the same evidence reproducible.
  let seed = 0x9e3779b9
  if (eligible.length >= 2) {
    for (let draw = 0; draw < 1000; draw++) {
      let top = 0
      let bottom = 0
      for (let sample = 0; sample < eligible.length; sample++) {
        seed ^= seed << 13
        seed ^= seed >>> 17
        seed ^= seed << 5
        const [n, d] = eligible[(seed >>> 0) % eligible.length]!
        top += n
        bottom += d
      }
      ratios.push(top / bottom)
    }
  }
  return {
    numerator, denominator, pullRequests: eligible.length,
    value: denominator > 0 ? numerator / denominator : null,
    low: ratios.length ? percentile(ratios, 0.025) : null,
    high: ratios.length ? percentile(ratios, 0.975) : null,
  }
}

const scoreCandidate = (candidate: QualityBatch["candidates"][number], references: ReadonlyMap<string, Reference>,
  verdicts: ReadonlyMap<string, Adjudication["verdicts"][number]>) => {
  const results = candidate.reports.map((report) => {
    const key = pullKey(report)
    const defects = references.get(key)!.defects
    const matched = new Set<string>()
    const shown = blindReport(report).findings.map((finding) => {
      const { defect } = verdicts.get(finding.finding)!
      const duplicate = defect !== null && matched.has(defect)
      if (defect !== null) matched.add(defect)
      return { severity: finding.severity, credited: defect !== null && !duplicate, duplicate }
    })
    return { key, defects, matched, shown }
  })
  const groups = Map.groupBy(results, (one) => one.key)
  const clustered = Arr.sort([...groups.keys()], Order.String).map((key) => groups.get(key)!)
  const measure = (count: (review: typeof results[number]) => readonly [number, number]) =>
    estimate(clustered.map((group) => group.reduce<readonly [number, number]>(([a, b], review) => {
      const [n, d] = count(review)
      return [a + n, b + d]
    }, [0, 0])))
  const scores = (severity?: Severity) => ({
    precision: measure(({ shown }) => {
      const claims = shown.filter((one) => severity === undefined || one.severity === severity)
      return [claims.filter((one) => one.credited).length, claims.length]
    }),
    recall: measure(({ matched, defects }) => {
      const labels = defects.filter((one) => severity === undefined || one.severity === severity)
      return [labels.filter((one) => matched.has(one.id)).length, labels.length]
    }),
  })
  const costs = candidate.reports.map((report) => report.usage.cost)
  const latencies = candidate.reports.map((report) => report.wallMs)
  const total = costs.reduce((a, b) => a + b, 0)
  return {
    candidate: candidate.id, version: candidate.version, configuration: versionOf(candidate.reports[0]),
    reviews: results.length, pullRequests: groups.size,
    ...scores(),
    bySeverity: Severity.literals.map((severity) => ({ severity, ...scores(severity) })),
    falsePositivesPerCleanReview: measure(({ defects, shown }) => defects.length ? [0, 0] : [shown.length, 1]),
    duplicateClaims: results.reduce((sum, one) => sum + one.shown.filter((claim) => claim.duplicate).length, 0),
    costUsd: { total, mean: total / results.length },
    latencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) },
  }
}

/** Validate the entire independently reviewed inventory and every assignment before scoring any candidate. */
export const scoreReviews = (batch: QualityBatch, labels: Adjudication) => Result.flatMap(blindReviews(batch), (blind) => {
  if (blind.batch !== labels.batch) return invalid("Adjudication belongs to another review batch")
  const references = new Map(labels.pulls.map((pull) => [pullKey(pull), pull]))
  if (references.size !== labels.pulls.length || references.size * batch.repetitions !== batch.candidates[0].reports.length)
    return invalid("Missing, extra or duplicate pull request in reference inventory")
  if (!labels.pulls.some((pull) => pull.defects.length === 0) || !labels.pulls.some((pull) => pull.defects.length > 0))
    return invalid("Include both known defects and clean controls")
  for (const pull of labels.pulls) {
    if (new Set(pull.defects.map((one) => one.id)).size !== pull.defects.length) return invalid("Repeated reference defect")
  }
  const verdicts = new Map(labels.verdicts.map((verdict) => [verdict.finding, verdict]))
  if (verdicts.size !== labels.verdicts.length || verdicts.size !== blind.reviews.reduce((sum, one) => sum + one.findings.length, 0))
    return invalid("Each displayed finding needs exactly one verdict")
  for (const review of blind.reviews) {
    const reference = references.get(pullKey(review))
    if (!reference || review.sha !== reference.sha || review.base !== reference.base) return invalid("Reference pull request or commit differs")
    for (const { finding } of review.findings) {
      const verdict = verdicts.get(finding)
      if (!verdict || (verdict.defect !== null && !reference.defects.some((one) => one.id === verdict.defect)))
        return invalid("Unknown finding or defect for this pull request")
    }
  }
  return Result.succeed({
    schema: "review-quality-1", protocol: batch.protocol, batch: blind.batch, adjudication: fingerprint(labels),
    dataset: labels.dataset, version: labels.version, rubric: labels.rubric, repetitions: batch.repetitions,
    candidates: batch.candidates.map((candidate) => scoreCandidate(candidate, references, verdicts)),
  })
})
