import { Effect, Layer, Option, Schema } from "effect"
import {
  defineEvaluationApp, defineRunnable, EvalId, EvaluationError, evaluationEnvironmentPort, EvidenceProjector,
  GraderAssessment, gradingContext, runnableExecutionPort, unknownEvaluationUsage,
} from "@xandreed/evals"
import type { Task, Trial } from "@xandreed/evals"
import { hostKernel } from "../http.adapter.js"
import { localReviews } from "../reviewer.adapter.js"
import { exerciseAgents } from "./exercise-agents.usecase.js"
import { graderKey, reviewTasks, version } from "./scenarios.adapter.js"
import { Judgment, Observation, Scenario } from "./scenarios.entity.js"
import { judge } from "./scenarios.entity.functions.js"

const empty = Schema.Struct({})
type Empty = typeof empty.Type
const runner = runnableExecutionPort<Scenario, Observation, Empty, Empty>("web")
const environment = evaluationEnvironmentPort<Scenario, Empty>("web")
const offline = Layer.merge(hostKernel, localReviews({ enabled: false, model: "claude", maxCost: 1 }, "/unused", {}))

const web = defineRunnable({
  definition: { id: EvalId.make("web"), version, description: "An isolated web agent session", fingerprints: {} },
  input: Scenario, output: Observation, evidence: empty, runnable: runner, environment,
  layer: Layer.succeed(runner, runner.of({
    execute: (input) => exerciseAgents(input).pipe(
      Effect.provide(offline), Effect.map((output) => ({ output, evidence: {} })),
    ),
  })),
  environments: [{ id: "local", layer: Layer.succeed(environment, environment.of({
    open: () => Effect.succeed({}), inspect: () => Effect.succeed({ state: {}, references: [] }),
  })) }],
})

const budget = { maxBytes: 16_384, reservedBytes: 0 }
const read = (input: unknown) => Schema.decodeUnknownEffect(Judgment)(input).pipe(
  Effect.mapError((cause) => new EvaluationError({ code: "invalid", message: "Invalid agent observation", cause })),
)
const projection = Layer.succeed(EvidenceProjector, EvidenceProjector.of({
  project: Effect.fn("agents_eval.project")(function* (trial: Trial, task: Task) {
    if (Option.isNone(trial.output)) return yield* Effect.fail(new EvaluationError({ code: "unavailable", message: "Missing session output" }))
    const input = yield* read({ observed: trial.output.value, expected: task.reference })
    return yield* gradingContext({ projection: "screen", version, input, schema: Judgment, budget, references: [trial.id], omissions: [] })
  }),
}))

const metrics = ["result", "evidence", "continuity"] as const
const grader = Layer.succeed(GraderAssessment, GraderAssessment.of({
  assess: (context) => read(context.input).pipe(Effect.map((input) => {
    const scores = judge(input)
    const failed = metrics.filter((key) => !scores[key])
    return {
      status: "scored" as const,
      metrics: metrics.map((name) => ({ kind: "boolean" as const, name, value: scores[name] })),
      reason: failed.length === 0 ? "Matches the session reference" : "Check " + failed.join(", "),
      usage: unknownEvaluationUsage, metadata: {},
    }
  })),
}))

const suite = (id: string, description: string, tasks: ReadonlyArray<Task>) => ({
  id: EvalId.make(id), version, purpose: "regression" as const, description,
  repetitions: 1, concurrency: 2, timeoutMs: 20_000, tasks,
  candidates: [{ id: EvalId.make("local"), configuration: {}, fingerprints: { protocol: "web-4", scenarios: version } }],
  gates: metrics.map((metric) => ({
    grader: graderKey, metric, aggregate: "mean" as const, mode: "blocking" as const,
    minimum: Option.some(1), maximum: Option.none(), requiresReviewedReference: false,
  })),
})

export const agentEvalApp = defineEvaluationApp({
  id: "agents", fingerprints: {}, commands: {}, calibrations: [],
  suites: [
    suite("review-desk", "Check the desk's locations, severity, status, scope and evidence on synthetic changes", reviewTasks),
  ],
  runnables: [web], environmentFor: { web: "local" },
  projections: [{ definition: { id: EvalId.make("screen"), version, budget }, layer: projection }],
  graders: [{ definition: { id: EvalId.make("screen"), version, kind: "code", metrics, fingerprints: {} }, layer: grader }],
})
