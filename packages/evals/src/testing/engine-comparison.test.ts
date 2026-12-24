// Comparing two configured loop modules (`kernelEngine(loopOptions)` vs a foreign Promise/JSON-Schema loop over
// `bridgeAgent` and `promiseToolsOf`) as `@xandreed/evals` candidates running the exact same capability-only
// `AgentDefinition`, hybrid progressive `promptParts` (auto-loaded from `(history, request)` + on-demand
// `loadPromptPart`), progressive `skills`, workspace `Files`, and `Approval` policy (ADR 0053).
import { expect, test } from "bun:test"
import { Context, Effect, Layer, Option, Predicate, Schema } from "effect"
import { Toolkit } from "effect/ai"
import type { Tool } from "effect/ai"
import { kernel } from "@xandreed/core"
import {
  AgentEngine,
  AgentEngineError,
  Approval,
  autoApprove,
  bridgeAgent,
  defineAgent,
  definePromptPart,
  defineSkill,
  fileHandlers,
  FilePath,
  Files,
  fileTools,
  flatMemory,
  inMemoryFiles,
  inProcessJournal,
  kernelEngine,
  promiseToolsOf,
  promptParts,
  scriptedModel,
  sessions,
  skills,
} from "@xandreed/sdk"
import type { AgentDefinition, AgentRunInput, AgentRunResult, LoopOptions, OwnAgentTools } from "@xandreed/sdk"
import {
  defineRunnable,
  EvalId,
  EvaluationError,
  evaluationEnvironmentPort,
  EvaluationRunStore,
  EvaluationServicesLive,
  EvidenceProjector,
  GraderAssessment,
  gradingContext,
  runEvaluation,
  runnableExecutionPort,
  TrialRecorder,
  unknownEvaluationUsage,
} from "../index.js"
import type { EvaluationApp, ScriptedStep } from "./engine-comparison.types.testing.js"

const NotesRunnable = runnableExecutionPort<string, string, { readonly toolCalls: number; readonly tailSeen: boolean }, Files["Service"]>("notes-agent")
const NotesEnvironment = evaluationEnvironmentPort<string, Files["Service"]>("notes-workspace")

const notesSkill = defineSkill({
  id: "release-notes",
  summary: "Draft release summaries in the workspace.",
  instructions: "Write the summary markdown to notes/release.md using writeFile.",
  tools: fileTools,
})
const notesSkillSet = skills(Toolkit.empty, notesSkill)

/** Pure capability definition — zero prompt text and zero loop bounds. */
const portableReleaseAgent = defineAgent({
  name: "release-notes-agent",
  skills: notesSkillSet,
})

/** Shared loop configuration: fixed base system prompt + hybrid progressive promptParts + step bound. */
const releaseLoopOptions: LoopOptions = {
  system: "Prepare workspace release notes accurately.",
  promptParts: promptParts(
    definePromptPart({
      id: "changelog-format",
      summary: "Markdown heading rules for release notes.",
      instructions: "FORMAT_RULE: begin release notes with # Release.",
      match: ({ request }) => /\brelease\b/i.test(request),
    }),
    definePromptPart({
      id: "breaking-changes",
      summary: "Migration checklist when breaking changes exist.",
      instructions: "MIGRATION_RULE: list every removed export.",
    }),
  ),
  maxSteps: 4,
}

const plannedSteps: ReadonlyArray<ScriptedStep> = [
  { calls: [{ name: "loadSkill", params: { skill: "release-notes" } }] },
  { calls: [{ name: "writeFile", params: { path: "notes/release.md", text: "# Release\nVerified portable harness." } }] },
  { pieces: ["Wrote notes/release.md."] },
]

const foreignPromiseEngineLayer = (
  steps: ReadonlyArray<ScriptedStep>,
  loopOptions: LoopOptions,
  onTail: (tail: string) => void,
): Layer.Layer<AgentEngine> =>
  Layer.succeed(
    AgentEngine,
    AgentEngine.of({
      run: <Tools extends Record<string, Tool.Any>>(
        agent: AgentDefinition<Tools> & OwnAgentTools<Tools>,
        input: AgentRunInput<Tools>,
      ) => Effect.gen(function* () {
        const bridged = yield* bridgeAgent(agent, {
          ...loopOptions,
          ...(input.around === undefined ? {} : { around: input.around }),
        })
        const promiseBridge = yield* promiseToolsOf(bridged)
        return yield* Effect.tryPromise({
          try: async (): Promise<AgentRunResult> => {
            await promiseBridge.appendUser(input.message)
            const firstTail = await promiseBridge.tailNote()
            onTail(firstTail ?? "")
            let callsCount = 0
            for (let step = 1; step <= promiseBridge.maxSteps; step += 1) {
              const tools = await promiseBridge.tools()
              const entry = steps[Math.min(step - 1, steps.length - 1)] ?? {}
              const text = (entry.pieces ?? []).join("")
              const calls = (entry.calls ?? []).map((c, idx) => ({ id: `fc-${step}-${idx}`, name: c.name, params: c.params }))
              await promiseBridge.appendAssistant(text, calls)
              if (calls.length === 0) {
                return await promiseBridge.finish({
                  outcome: "completed",
                  text,
                  steps: step,
                  toolCalls: callsCount,
                })
              }
              for (const call of calls) {
                callsCount += 1
                const found = tools.find((t) => t.name === call.name)
                if (found !== undefined) {
                  await found.execute(call.params, { toolCallId: call.id })
                }
              }
            }
            return await promiseBridge.finish({
              outcome: "step-cap",
              text: "",
              steps: promiseBridge.maxSteps,
              toolCalls: callsCount,
            })
          },
          catch: (cause) => new AgentEngineError({ reason: "ExecutionFailed", message: "foreign engine failed", cause }),
        })
      }),
    }),
  )

const kernelEngineCandidateLayer = (loopOptions: LoopOptions, onTail: (tail: string) => void) =>
  Layer.unwrap(Effect.gen(function* () {
    const { model, calls } = yield* scriptedModel([
      { _tag: "Calls", pieces: [], calls: [...(plannedSteps[0]?.calls ?? [])] },
      { _tag: "Calls", pieces: [], calls: [...(plannedSteps[1]?.calls ?? [])] },
      { _tag: "Answers", pieces: [...(plannedSteps[2]?.pieces ?? [])] },
    ])
    const base = kernelEngine(loopOptions).pipe(
      Layer.provide(Layer.mergeAll(flatMemory, model)),
      Layer.provide(sessions()),
      Layer.provide(inProcessJournal()),
      Layer.provide(kernel()),
    )
    return Layer.effect(
      AgentEngine,
      Effect.map(AgentEngine, (inner) =>
        AgentEngine.of({
          run: (agent, input) =>
            Effect.tap(inner.run(agent, input), () =>
              Effect.map(calls, (recorded) => {
                const tailText = recorded[0]?.at(-1)?.text ?? ""
                onTail(tailText)
              })),
        })),
    ).pipe(Layer.provide(base))
  }))

test("runEvaluation compares configured kernelEngine and foreign Promise loop modules on one capability-only AgentDefinition with progressive promptParts", async () => {
  const approvalPolicy = autoApprove(() => true)(
    Layer.succeed(Approval, Approval.of({ ask: () => Effect.succeed({ _tag: "Refused" as const }) })),
  )

  const environmentLayer = Layer.succeed(NotesEnvironment, {
    open: () => Effect.map(Layer.build(inMemoryFiles({ "README.md": "# Repo" })), (built) => Context.get(built, Files)),
    inspect: (files) => files.read(FilePath.make("notes/release.md")).pipe(
      Effect.map((summary) => ({ state: { summary }, references: ["notes/release.md"] })),
      Effect.mapError((cause) => new EvaluationError({ code: "missing", message: "missing file", cause })),
    ),
  })

  const runnableLayer = Layer.succeed(NotesRunnable, {
    execute: (input, candidate, files) => Effect.gen(function* () {
      const recorder = yield* TrialRecorder
      let tailSeen = false
      const isForeign = Predicate.hasProperty(candidate.configuration, "engine")
        && candidate.configuration.engine === "foreign-promise"
      const engineLayer = isForeign
        ? foreignPromiseEngineLayer(plannedSteps, releaseLoopOptions, (t) => { tailSeen = t.includes("FORMAT_RULE") && !t.includes("MIGRATION_RULE") })
        : kernelEngineCandidateLayer(releaseLoopOptions, (t) => { tailSeen = t.includes("FORMAT_RULE") && !t.includes("MIGRATION_RULE") })
      const toolStack = Layer.mergeAll(fileHandlers, notesSkillSet.handlers, approvalPolicy).pipe(
        Layer.provideMerge(Layer.succeed(Files, files)),
      )
      const result = yield* Effect.flatMap(AgentEngine, (engine) =>
        engine.run(portableReleaseAgent, {
          message: input,
          around: (run, call) => Effect.tap(run, () => Effect.orDie(recorder.record("tool.called", { tool: call.name }))),
        }),
      ).pipe(
        Effect.provide(Layer.merge(engineLayer, toolStack)),
        Effect.mapError((cause) => new EvaluationError({ code: "execution", message: cause.message, cause })),
      )
      return { output: result.text, evidence: { toolCalls: result.toolCalls, tailSeen } }
    }),
  })

  const app: EvaluationApp = {
    id: "engine-comparison",
    fingerprints: {},
    commands: {},
    calibrations: [],
    suites: [
      {
        id: EvalId.make("portable-harness"),
        version: "1",
        purpose: "regression",
        description: "Compare swappable loop modules on one capability-only AgentDefinition",
        repetitions: 1,
        concurrency: 2,
        timeoutMs: 5000,
        tasks: [
          {
            id: EvalId.make("write-release-notes"),
            version: "1",
            runnable: "notes-agent",
            dataset: "portable-tasks",
            datasetVersion: "1",
            family: "workspace",
            split: "validation",
            review: "reviewed",
            input: "Draft the release notes.",
            reference: "# Release\nVerified portable harness.",
            graders: [{ grader: "workspace-grader@1", projection: "workspace-projection", scope: "trial" }],
            provenance: "synthetic",
          },
        ],
        candidates: [
          { id: EvalId.make("kernel-engine"), configuration: { engine: "kernel" }, fingerprints: {} },
          { id: EvalId.make("foreign-promise-engine"), configuration: { engine: "foreign-promise" }, fingerprints: {} },
        ],
        gates: [
          {
            grader: "workspace-grader@1",
            metric: "accurate",
            aggregate: "mean",
            mode: "blocking",
            minimum: Option.some(1),
            maximum: Option.none(),
            requiresReviewedReference: true,
          },
        ],
      },
    ],
    runnables: [
      defineRunnable({
        definition: { id: EvalId.make("notes-agent"), version: "1", description: "portable agent", fingerprints: {} },
        input: Schema.String,
        output: Schema.String,
        evidence: Schema.Struct({ toolCalls: Schema.Number, tailSeen: Schema.Boolean }),
        runnable: NotesRunnable,
        environment: NotesEnvironment,
        layer: runnableLayer,
        environments: [{ id: "memory", layer: environmentLayer }],
      }),
    ],
    environmentFor: { "notes-agent": "memory" },
    projections: [
      {
        definition: { id: EvalId.make("workspace-projection"), version: "1", budget: { maxBytes: 768, reservedBytes: 32 } },
        layer: Layer.succeed(EvidenceProjector, {
          project: (trial) =>
            gradingContext({
              projection: "workspace-projection",
              version: "1",
              input: {
                output: Option.getOrNull(trial.output),
                evidence: Option.getOrNull(trial.evidence),
                outcome: Option.getOrNull(trial.outcome)?.state,
                tools: trial.transcript.map((e) => (e.data as { readonly tool?: string }).tool),
              },
              schema: Schema.Unknown,
              budget: { maxBytes: 768, reservedBytes: 32 },
              references: [trial.id],
              omissions: [],
            }),
        }),
      },
    ],
    graders: [
      {
        definition: { id: EvalId.make("workspace-grader"), version: "1", kind: "code", metrics: ["accurate"], fingerprints: {} },
        layer: Layer.succeed(GraderAssessment, {
          assess: (context) => {
            const projected = context.input as {
              readonly output?: unknown
              readonly evidence?: { readonly tailSeen?: boolean }
              readonly outcome?: { readonly summary?: string }
              readonly tools?: ReadonlyArray<string | undefined>
            }
            const passed = projected.output === "Wrote notes/release.md."
              && projected.outcome?.summary === "# Release\nVerified portable harness."
              && (projected.tools ?? []).join(",") === "loadSkill,writeFile"
              && projected.evidence?.tailSeen === true
            return Effect.succeed({
              status: "scored",
              metrics: [{ kind: "boolean", name: "accurate", value: passed }],
              reason: passed ? "both loop modules auto-loaded the matching partial prompt and wrote identical files" : "mismatch",
              usage: unknownEvaluationUsage,
              metadata: {},
            })
          },
        }),
      },
    ],
  }

  const store = Layer.succeed(EvaluationRunStore, {
    writeTrial: () => Effect.void,
    appendTranscript: () => Effect.void,
    writeRun: () => Effect.void,
  })
  const report = await Effect.runPromise(
    runEvaluation(app, "engine-bakeoff", { ids: ["portable-harness"], split: "validation" }).pipe(
      Effect.provide(Layer.merge(EvaluationServicesLive(app), store)),
    ),
  )

  expect(report.trials).toHaveLength(2)
  expect(report.trials.map((t) => [String(t.candidate.id), t.status])).toEqual([
    ["kernel-engine", "completed"],
    ["foreign-promise-engine", "completed"],
  ])
  expect(report.trials.every((t) => t.grades[0]?.metrics[0]?.value === true)).toBe(true)
  expect(report.gates.every((g) => g.passed)).toBe(true)
})
