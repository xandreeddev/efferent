import { Option } from "effect"
import { DecisionCaseId } from "./decision-comparison.entity.js"
import type { DecisionComparison, DecisionDelta, DecisionTrial, SelectionObservation } from "./decision-comparison.entity.js"
import type { Trial } from "./domain/trial.entity.js"

const sampleIndex = (draw: number, position: number, length: number) => {
  const seed = (Math.imul(draw + 1, 0x9e3779b1) + Math.imul(position + 1, 0x85ebca6b)) >>> 0
  const first = Math.imul(seed ^ (seed >>> 16), 0x7feb352d)
  const second = Math.imul(first ^ (first >>> 15), 0x846ca68b)
  return ((second ^ (second >>> 16)) >>> 0) % length
}
const mean = (xs: ReadonlyArray<number>) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null
const quantile = (xs: ReadonlyArray<number>, q: number) => [...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil(xs.length * q) - 1)] ?? null
/** @public */
export const selectionMetrics = (rows: ReadonlyArray<SelectionObservation>) => {
  const accepted = rows.filter((r) => r.selected !== null)
  // Choice probabilities require a single categorical gold label. Multiple
  // acceptable alternatives still support accuracy, but not a unique Brier target.
  const categorical = rows.filter((r) => r.acceptable.length <= 1 && Object.keys(r.probabilities).length > 0 && Object.hasOwn(r.probabilities, r.acceptable[0] ?? "abstain"))
  return {
    probabilityCases: categorical.length,
    attempts: rows.length, accepted: accepted.length,
    coverage: rows.length ? accepted.length / rows.length : null,
    acceptedErrorRate: accepted.length ? accepted.filter((r) => !r.acceptable.includes(r.selected ?? "")).length / accepted.length : null,
    brier: mean(categorical.map((r) => Object.entries(r.probabilities).reduce((sum, [id, probability]) => sum + (probability - Number(id === (r.acceptable[0] ?? "abstain"))) ** 2, 0))),
  }
}
const pairKey = (row: DecisionTrial) => JSON.stringify([row.suiteId, row.caseId, row.sample])

/** Match by suite, case and repetition. A duplicate on either side makes the key ambiguous.
 * Count missing and ambiguous pairs by key, including cases found on only one side.
 * Bootstrap units are scenario groups, so translations and repetitions stay together.
 *
 * @public
 */
export const compareDecisionTrials = (rows: ReadonlyArray<DecisionTrial>, baseline: string): ReadonlyArray<DecisionComparison> => {
  const candidates = Map.groupBy(rows, (row) => row.candidate)
  const base = Map.groupBy(candidates.get(baseline) ?? [], pairKey)
  const multiSuite = new Set(rows.map((row) => row.suiteId)).size > 1
  return Array.from(candidates, ([candidate, current]) => {
    const compared = Map.groupBy(current, pairKey)
    const pairs: Array<{ b: DecisionTrial; r: DecisionTrial }> = []
    let missingPairs = 0
    for (const key of new Set([...compared.keys(), ...base.keys()])) {
      const observed = compared.get(key) ?? []
      const reference = base.get(key) ?? []
      if (observed.length === 1 && reference.length === 1) pairs.push({ b: reference[0]!, r: observed[0]! })
      else missingPairs += Math.max(observed.length, reference.length)
    }
    const deltas = (field: "quality" | "latencyMs" | "costUsd"): DecisionDelta => {
      const valid = pairs.filter(({ b, r }) => b.status !== "infrastructure" && r.status !== "infrastructure" && b[field] !== null && r[field] !== null)
      const groups = Array.from(Map.groupBy(valid, ({ r }) => r.group).values(), (group) =>
        mean(group.map(({ b, r }) => (r[field] ?? 0) - (b[field] ?? 0))) ?? 0)
      const draws = groups.length < 2 ? [] : Array.from({ length: 1000 }, (_, n) => mean(Array.from({ length: groups.length }, (_, k) => groups[sampleIndex(n, k, groups.length)] ?? 0)) ?? 0)
      return { pairs: valid.length, groups: groups.length, mean: mean(groups), low: quantile(draws, .025), high: quantile(draws, .975) }
    }
    const costs = current.flatMap((r) => r.costUsd === null ? [] : [r.costUsd])
    const successes = current.filter((r) => r.status === "completed" && r.passed).length
    return {
      candidate, attempts: current.length, successes, infrastructure: current.filter((r) => r.status === "infrastructure").length,
      pairs: pairs.length, missingPairs,
      measuredCostCalls: costs.length,
      costPerSuccess: costs.length === current.length && successes > 0 ? costs.reduce((a, b) => a + b, 0) / successes : null,
      p50Ms: quantile(current.flatMap((r) => r.latencyMs === null ? [] : [r.latencyMs]), .5),
      p95Ms: quantile(current.flatMap((r) => r.latencyMs === null ? [] : [r.latencyMs]), .95),
      quality: deltas("quality"), latency: deltas("latencyMs"), cost: deltas("costUsd"),
      regressions: pairs.filter(({ b, r }) => b.status !== "infrastructure" && b.passed && !r.passed && r.status !== "infrastructure")
        .map(({ r }) => multiSuite && r.suiteId !== undefined ? DecisionCaseId.make(`${r.suiteId}/${r.caseId}`) : r.caseId),
    }
  })
}

/**
 * A trial as `compareDecisionTrials` reads it: its candidate, suite, task (the case) and task family (the group),
 * its sample, how it ended, whether it passed, how long it took and what it settled. Whether it passed is the
 * caller's to say (`passed`): which grade decides is a suite's choice, not the trial's. A trial that completed is
 * `completed`; one that ended in an error, was cancelled or was skipped by the run's spend budget measured nothing
 * about the candidate and is `infrastructure`, which the comparison counts apart and never takes for a regression;
 * no row is `failed` (a caller that tells a failure of the candidate's own from the infrastructure's writes its row).
 * A trial still running is no row yet. Its latency is how long a completed trial took, and none for one that measured
 * nothing (so it does not pull the comparison's percentiles toward zero). Its cost is what its sends settled, in the
 * unit of the run's price table (usually USD), or none when it reserved nothing (unknown, not zero); its quality is the
 * caller's, or none.
 *
 * @public
 */
export const decisionTrialOf = (trial: Trial, options: { readonly passed: boolean; readonly quality?: number }): Option.Option<DecisionTrial> =>
  trial.status === "running" ? Option.none() : Option.some({
    candidate: trial.candidate.id,
    suiteId: trial.suiteId,
    caseId: DecisionCaseId.make(trial.task.id),
    group: trial.task.family,
    sample: trial.sample,
    status: trial.status === "completed" ? "completed" : "infrastructure",
    passed: trial.status === "completed" && options.passed,
    quality: options.quality ?? null,
    latencyMs: trial.status === "completed" ? Math.max(0, trial.endedAt - trial.startedAt) : null,
    costUsd: trial.spend === undefined ? null : trial.spend.settled,
  })
