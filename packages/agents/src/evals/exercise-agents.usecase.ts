import { Effect, Equal, Match } from "effect"
import { Sessions } from "@xandreed/core"
import { EvaluationError } from "@xandreed/evals"
import { currentPage, inspect, startPage } from "../agents.usecase.js"
import type { Observation, Scenario } from "./scenarios.entity.js"

/** Exercise the real session through its use cases, without reading the task reference. */
export const exerciseAgents = Effect.fn("agents_eval.execute")(function* (task: Scenario) {
  const id = yield* (yield* Sessions).create({ owner: "review-eval" })
  yield* startPage(id)
  const first = yield* currentPage(id)
  const page = yield* Match.valueTags(task, {
    Demo: () => Effect.succeed(first),
    Patch: ({ diff }) => inspect(id, { _tag: "Diff", revision: first.revision, diff }),
    Import: ({ report }) => inspect(id, { _tag: "Inspect", revision: first.revision, report }),
  })
  const { report } = page
  const note = Match.valueTags(task, {
    Demo: () => "Scripted", Patch: () => "Local checks only", Import: () => "did not check the repository",
  })
  return {
    _tag: "Desk", risk: report.risk, paths: report.coverage.rows.map((row) => row[0] ?? ""),
    findings: report.findings.map(({ path, line, status, severity }) => ({ location: path + ":" + line, status, severity })),
    hasEvidence: report.findings.every((item) => item.card.title !== "" && item.evidence !== "" &&
      Match.valueTags(task, {
        Demo: () => item.card.body !== "" && report.checks > 0,
        Patch: ({ diff }) => item.evidence.split("\n").every((line) => diff.includes("+" + line)),
        Import: ({ report }) => report.includes(item.evidence) && !item.card.body.includes("Confirmed."),
      })),
    limitsShown: report.notes.items.some((line) => line.includes(note)),
    free: report.cost === 0 && !page.actions.includes("Run"),
    restored: Equal.equals(page, yield* currentPage(id)),
  } satisfies Observation
}, Effect.mapError((cause) => new EvaluationError({
  code: "invalid", message: "The agent could not complete its scripted task", cause,
})))
