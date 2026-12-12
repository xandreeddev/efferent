import { Result } from "effect"
import type { EvaluationApp } from "../contracts/evaluation-app.contract.js"
import { EvaluationError } from "../domain/identity.entity.js"
import type { Suite } from "../domain/suite.entity.js"
import type { Trial } from "../domain/trial.entity.js"

/** A gate applies to the candidates captured for its suite, including candidates no longer configured. */
export const suitesRun = (suites: ReadonlyArray<Suite>, trials: ReadonlyArray<Trial>): ReadonlyArray<Suite> => {
  const captured = Map.groupBy(trials, (trial) => trial.suiteId)
  return suites.flatMap((suite) => {
    const ran = captured.get(suite.id)
    if (!ran) return []
    const candidates = Array.from(Map.groupBy(ran, (trial) => trial.candidate.id).values(), (group) => group[0]!.candidate)
    return [{ ...suite, candidates }]
  })
}

const invalid = (message: string) => Result.fail(new EvaluationError({ code: "invalid", message }))
// Validation established a registered id@version for every binding. An EvalId cannot contain @.
const graderId = (key: string) => key.slice(0, key.indexOf("@"))

/** Resolve the entire revision before writing any trials. Only a captured task can satisfy a grader selection. */
export const selectGrading = (app: EvaluationApp, captured: ReadonlyArray<Trial>, requested: ReadonlyArray<string>) => {
  if (!captured.some((trial) => trial.status !== "skipped")) return invalid("Captured execution has no trials to grade")
  const suites = suitesRun(app.suites.concat(app.calibrations.map((entry) => entry.suite)), captured)
  const tasks = new Map(suites.flatMap((suite) => suite.tasks.map((task) =>
    [`${suite.id}/${task.id}`, { task, timeoutMs: suite.timeoutMs }] as const)))
  const selected = new Set(requested)
  const unmatched = new Set(selected)
  const matches = (key: string) => selected.size === 0 || selected.has(key) || selected.has(graderId(key))
  const work = []
  for (const trial of captured) {
    const key = `${trial.suiteId}/${trial.task.id}` as const
    const configured = tasks.get(key)
    if (!configured) return invalid(`Saved task ${key} is not registered`)
    const graders = configured.task.graders.filter((binding) => matches(binding.grader))
    work.push({ trial, graders, timeoutMs: configured.timeoutMs })
    if (trial.status === "skipped") continue
    for (const { grader } of graders) {
      unmatched.delete(grader)
      unmatched.delete(graderId(grader))
    }
  }
  if (unmatched.size) return invalid(`No eligible captured trial binds selected grader(s): ${Array.from(unmatched).join(", ")}`)
  return Result.succeed({ suites, matches, work })
}
