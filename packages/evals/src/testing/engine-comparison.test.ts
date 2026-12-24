// Comparing two Tier 3 `StepBackend` layers (`nativeStepBackend` vs `promiseForeignStepBackend`) as `@xandreed/evals`
// candidates running the exact same disconnected Tier 1 `AgentSpec` (`agent(...)`), hybrid progressive `promptParts`,
// progressive `skills`, `.aroundTool` instrumentation, workspace `Files`, and `Approval` policy (ADR 0053).
import { expect, test } from "bun:test"
import { Context, Effect, Layer, Option, Predicate, Schema } from "effect"
import { Toolkit } from "effect/ai"
import { kernel } from "@xandreed/core"
import {
  agent,
  Approval,
  autoApprove,
  definePromptPart,
  defineSkill,
  fileHandlers,
  FilePath,
  Files,
  fileTools,
  flatMemory,
  inMemoryFiles,
  inProcessJournal,
  interpretAgent,
  nativeStepBackend,
  promiseForeignStepBackend,
  promptParts,
  reactLoop,
  scriptedModel,
  sessions,
  skills,
  StepBackend,
} from "@xandreed/sdk"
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

const NotesRunnable = runnableExecutionPort<
  string,
  string,
  { readonly toolCalls: number; readonly tailSeen: boolean },
  Files["Service"]
>("notes-agent")
const NotesEnvironment = evaluationEnvironmentPort<string, Files["Service"]>("notes-workspace")

const notesSkill = defineSkill({
  id: "release-notes",
  summary: "Draft release summaries in the workspace.",
  instructions: "Write the summary markdown to notes/release.md using writeFile.",
  tools: fileTools,
})
const notesSkillSet = skills(Toolkit.empty, notesSkill)

const releasePrompts = promptParts(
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
)

/** Disconnected Tier 1 Free-Algebra `AgentSpec` shared identically across both candidate backends. */
const portableReleaseSpec = agent("release-notes-agent")
  .init({
    skills: notesSkillSet,
    prompts: {
      system: "Prepare workspace release notes accurately.",
      parts: releasePrompts,
    },
  })
  .loop(reactLoop({ maxSteps: 4 }))

const plannedSteps: ReadonlyArray<ScriptedStep> = [
  { calls: [{ name: "loadSkill", params: { skill: "release-notes" } }] },
  { calls: [{ name: "writeFile", params: { path: "notes/release.md", text: "# Release\nVerified portable harness." } }] },
  { pieces: ["Wrote notes/release.md."] },
]

const foreignPromiseCandidateBackend = (
  steps: ReadonlyArray<ScriptedStep>,
  onTail: (tail: string) => void,
): Layer.Layer<StepBackend> => {
  let cursor = 0
  return promiseForeignStepBackend(async (req) => {
    const idx = cursor
    cursor += 1
    if (idx === 0) {
      onTail(req.tailNote ?? "")
    }
    const entry = steps[Math.min(idx, steps.length - 1)] ?? {}
    for (const piece of entry.pieces ?? []) {
      await req.onText(piece)
    }
    const calls = req.toolsCallable
      ? (entry.calls ?? []).map((c, cIdx) => ({
        id: `fc-${idx}-${cIdx}`,
        name: c.name,
        params: c.params,
      }))
      : []
    return {
      text: (entry.pieces ?? []).join(""),
      toolCalls: calls,
    }
  })
}

const nativeKernelCandidateBackend = (onTail: (tail: string) => void): Layer.Layer<StepBackend> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { model, calls } = yield* scriptedModel([
        { _tag: "Calls", pieces: [], calls: [...(plannedSteps[0]?.calls ?? [])] },
        { _tag: "Calls", pieces: [], calls: [...(plannedSteps[1]?.calls ?? [])] },
        { _tag: "Answers", pieces: [...(plannedSteps[2]?.pieces ?? [])] },
      ])
      const base = nativeStepBackend.pipe(
        Layer.provide(Layer.mergeAll(flatMemory, model)),
        Layer.provide(sessions()),
        Layer.provide(inProcessJournal()),
        Layer.provide(kernel()),
      )
      return Layer.effect(
        StepBackend,
        Effect.map(StepBackend, (inner) =>
          StepBackend.of({
            openTurn: (init) =>
              Effect.map(inner.openTurn(init), (turn) => ({
                ...turn,
                inferStep: (inReq) =>
                  Effect.tap(turn.inferStep(inReq), () =>
                    Effect.map(calls, (recorded) => {
                      if (recorded.length === 1) {
                        onTail(recorded[0]?.at(-1)?.text ?? "")
                      }
                    })),
              })),
          })),
      ).pipe(Layer.provide(base))
    }),
  )

test("runEvaluation compares nativeStepBackend and promiseForeignStepBackend on one Tier 1 AgentSpec with progressive promptParts", async () => {
  const approvalPolicy = autoApprove(() => true)(
    Layer.succeed(Approval, Approval.of({ ask: () => Effect.succeed({ _tag: "Refused" as const }) })),
  )

  const environmentLayer = Layer.succeed(NotesEnvironment, {
    open: () => Effect.map(Layer.build(inMemoryFiles({ "README.md": "# Repo" })), (built) => Context.get(built, Files)),
    inspect: (files) =>
      files.read(FilePath.make("notes/release.md")).pipe(
        Effect.map((summary) => ({ state: { summary }, references: ["notes/release.md"] })),
        Effect.mapError((cause) => new EvaluationError({ code: "missing", message: "missing file", cause })),
      ),
  })

  const runnableLayer = Layer.succeed(NotesRunnable, {
    execute: (input, candidate, files) =>
      Effect.gen(function* () {
        const recorder = yield* TrialRecorder
        let tailSeen = false
        const isForeign =
          Predicate.hasProperty(candidate.configuration, "backend") &&
          candidate.configuration.backend === "foreign-promise"
        const backendLayer = isForeign
          ? foreignPromiseCandidateBackend(plannedSteps, (t) => {
            tailSeen = t.includes("FORMAT_RULE") && !t.includes("MIGRATION_RULE")
          })
          : nativeKernelCandidateBackend((t) => {
            tailSeen = t.includes("FORMAT_RULE") && !t.includes("MIGRATION_RULE")
          })

        const observedSpec = portableReleaseSpec.on("ToolFinished", ({ toolName }) =>
          Effect.orDie(recorder.record("tool.called", { tool: toolName })),
        )

        const toolStack = Layer.mergeAll(fileHandlers, notesSkillSet.handlers, approvalPolicy).pipe(
          Layer.provideMerge(Layer.succeed(Files, files)),
        )
        const result = yield* interpretAgent(observedSpec, { message: input }).pipe(
          Effect.provide(Layer.merge(backendLayer, toolStack)),
          Effect.mapError((cause) => new EvaluationError({ code: "execution", message: cause.message, cause })),
        )
        return { output: result.text, evidence: { toolCalls: result.toolCalls, tailSeen } }
      }),
  })

  const app: EvaluationApp = {
    id: "step-backend-comparison",
    fingerprints: {},
    commands: {},
    calibrations: [],
    suites: [
      {
        id: EvalId.make("portable-harness"),
        version: "1",
        purpose: "regression",
        description: "Compare swappable StepBackend layers on one disconnected Tier 1 AgentSpec",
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
          { id: EvalId.make("native-step-backend"), configuration: { backend: "native" }, fingerprints: {} },
          { id: EvalId.make("foreign-promise-backend"), configuration: { backend: "foreign-promise" }, fingerprints: {} },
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
            const passed =
              projected.output === "Wrote notes/release.md." &&
              projected.outcome?.summary === "# Release\nVerified portable harness." &&
              (projected.tools ?? []).join(",") === "loadSkill,writeFile" &&
              projected.evidence?.tailSeen === true
            return Effect.succeed({
              status: "scored",
              metrics: [{ kind: "boolean", name: "accurate", value: passed }],
              reason: passed
                ? "both StepBackend candidates auto-loaded the matching partial prompt and wrote identical files"
                : "mismatch",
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
    runEvaluation(app, "step-backend-bakeoff", { ids: ["portable-harness"], split: "validation" }).pipe(
      Effect.provide(Layer.merge(EvaluationServicesLive(app), store)),
    ),
  )

  expect(report.trials).toHaveLength(2)
  expect(report.trials.map((t) => [String(t.candidate.id), t.status])).toEqual([
    ["native-step-backend", "completed"],
    ["foreign-promise-backend", "completed"],
  ])
  expect(report.trials.every((t) => t.grades[0]?.metrics[0]?.value === true)).toBe(true)
  expect(report.gates.every((g) => g.passed)).toBe(true)
})
