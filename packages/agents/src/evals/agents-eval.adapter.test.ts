import { expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { EvaluationRunStore, EvaluationServicesLive, runEvaluation } from "@xandreed/evals"
import { agentEvalApp } from "./agents-eval.adapter.js"
import { judge } from "./scenarios.entity.functions.js"

test("the review desk completes every scenario and passes all three gates", async () => {
  const run = await Effect.runPromise(runEvaluation(agentEvalApp, "run", {
    ids: ["review-desk"], split: "regression",
  }).pipe(
    Effect.provide(EvaluationServicesLive(agentEvalApp)),
    Effect.provide(Layer.succeed(EvaluationRunStore, {
      writeTrial: () => Effect.void, appendTranscript: () => Effect.void, writeRun: () => Effect.void,
    })),
  ))
  expect(run.failures).toEqual([])
  expect(run.trials).toHaveLength(10)
  expect(new Set(run.gates.map((gate) => gate.grader))).toEqual(new Set(["screen@5"]))
  expect(run.gates.filter((gate) => gate.suiteId === "review-desk").map((gate) => gate.measured)).toEqual([10, 10, 10])
  expect(run.gates.map((gate) => [String(gate.suiteId), gate.passed])).toEqual([
    ["review-desk", true], ["review-desk", true], ["review-desk", true],
  ])
}, 60_000)

test("a false confirmation, lost file or missing evidence cannot pass as a clean review", () => {
  const finding = { location: "sum.test.ts:2", status: "unverified", severity: "medium" }
  const expected = { _tag: "Desk", risk: "medium", paths: ["sum.test.ts"], findings: [finding] } as const
  const observed = { ...expected, hasEvidence: true, limitsShown: true, free: true, restored: true }
  expect(judge({ expected, observed })).toEqual({ result: true, evidence: true, continuity: true })
  expect(judge({ expected, observed: { ...observed, findings: [{ ...finding, status: "confirmed" }] } }).result).toBe(false)
  expect(judge({ expected, observed: { ...observed, paths: [] } }).evidence).toBe(false)
  expect(judge({ expected, observed: { ...observed, hasEvidence: false } }).evidence).toBe(false)
  expect(judge({ expected, observed: { ...observed, findings: [] } }).result).toBe(false)
})
