import { describe, expect, test } from "bun:test"
import { Array as Arr, Context, Deferred, Effect, ExecutionPlan, Fiber, Layer, Option, Order, Ref, Result, Schedule, Schema, Stream } from "effect"
import { AiError, LanguageModel, Prompt, Tool, Toolkit } from "effect/ai"
import type { Response } from "effect/ai"
import {
  kernel,
  ModelSpend,
  modelSpendMemory,
  Owner,
  Sessions,
  withSpendCap,
} from "@xandreed/core"
import type { ConformanceCheck } from "@xandreed/core"
import { framed, messageText } from "../memory/memory.entity.functions.js"
import { QueueId } from "../queue/queue.entity.js"
import { enqueue } from "../queue/queue.usecase.js"
import { ViewId } from "../render/render.entity.js"
import { defineSkill } from "../skill/skill.entity.functions.js"
import { retryable } from "../turn/planned.entity.functions.js"
import { AgentEngineError } from "./engine.entity.js"
import { defineTool } from "./freer.entity.functions.js"
import { interpretAgent } from "./interpret-agent.usecase.js"
import { definePromptPart } from "./prompt-part.entity.functions.js"
import { LOAD_PROMPT_PART, PromptPartId } from "./prompt-part.entity.js"
import {
  agent,
  customLoop,
  inspectAgent,
  parallelReadsSequentialWrites,
  reactLoop,
  stateGraphLoop,
} from "./step-algebra.entity.functions.js"
import { DurableRunId } from "./step-algebra.entity.js"
import { stepBackendConformance } from "./step-backend.conformance.js"
import type {
  StepBackendObservedStep,
  StepBackendScriptStep,
  StepBackendSubject,
} from "./step-backend.conformance.js"
import { StepBackend } from "./step-backend.port.js"
import { stepCheckpointStoreConformance } from "./step-checkpoint.conformance.js"
import type { StepCheckpointStoreSubject } from "./step-checkpoint.conformance.js"
import { StepCheckpointStore } from "./step-checkpoint.port.js"
import { durableReplayStepBackend, inMemoryStepCheckpoints } from "../../plugins/engine/durable-replay-backend.adapter.js"
import {
  foreignStepBackend,
  promiseForeignStepBackend,
} from "../../plugins/engine/foreign-step-backend.adapter.js"
import { freerToolkit } from "../../plugins/engine/freer-toolkit.adapter.js"
import { nativeStepBackend, plannedStepBackend } from "../../plugins/engine/native-step-backend.adapter.js"
import { promptParts } from "../../plugins/engine/prompt-parts.adapter.js"
import { simulateAgent, simulatorStepBackend } from "../../plugins/engine/simulator-backend.adapter.js"
import type { SimulationRule } from "../../plugins/engine/simulator-backend.adapter.js"
import { flatMemory } from "../../plugins/memory-flat/flat.adapter.js"
import { scriptedModel } from "../../plugins/model-scripted/scripted-model.adapter.js"
import { inProcessJournal } from "../../plugins/journal-in-process/journal.adapter.js"
import { sessions } from "../../plugins/session/sessions.adapter.js"
import { skills } from "../../plugins/skills/skills.adapter.js"
import { CanvasDoc, LookupPort } from "./testing.port.js"

const ids = (checks: ReadonlyArray<ConformanceCheck>) => checks.map((c) => c.id)

const failedChecks = (checks: ReadonlyArray<ConformanceCheck>) =>
  Effect.runPromise(
    Effect.forEach(
      checks,
      (check) =>
        Effect.result(check.run).pipe(
          Effect.map((res) =>
            res._tag === "Failure"
              ? [res.failure.check === check.id ? check.id : `${check.id} reported as ${res.failure.check}`]
              : []),
        ),
      { concurrency: 1 },
    ),
  ).then((failed) => Arr.sort(failed.flat(), Order.String))

const promptTextOf = (prompt: Prompt.Prompt): string =>
  prompt.content
    .map((msg) => {
      if (msg.role === "system") return `[system] ${msg.content}`
      if (typeof msg.content === "string") return `[${msg.role}] ${msg.content}`
      return `[${msg.role}] ${JSON.stringify(msg.content)}`
    })
    .join("\n")

const makeRecordingLanguageModel = (
  script: ReadonlyArray<StepBackendScriptStep>,
  observedRef: Ref.Ref<ReadonlyArray<StepBackendObservedStep>>,
  failAtCall?: (callOneBased: number) => boolean,
): Layer.Layer<LanguageModel.LanguageModel> =>
  Layer.effect(
    LanguageModel.LanguageModel,
    Effect.gen(function* () {
      const stepCursor = yield* Ref.make(0)
      return yield* LanguageModel.make({
        generateText: () => Effect.die("unused"),
        streamText: (options) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const idx = yield* Ref.getAndUpdate(stepCursor, (n) => n + 1)
              const spec = script[idx] ?? { pieces: [""] }
              const toolsCallable = options.toolChoice !== "none"
              const offeredTools = options.tools.map((t) => t.name)
              yield* Ref.update(observedRef, (prev) => [
                ...prev,
                {
                  offeredTools,
                  promptText: promptTextOf(options.prompt),
                  toolsCallable,
                },
              ])
              if (failAtCall?.(idx + 1) === true) {
                return Stream.fail(
                  AiError.make({
                    module: "RecordingModel",
                    method: "streamText",
                    reason: new AiError.UnknownError({ description: "simulated crash on parent step 2" }),
                  }),
                )
              }

              const parts: Array<Response.StreamPartEncoded> = []
              const pieces = spec.pieces ?? []
              if (pieces.length > 0) {
                parts.push({ type: "text-start", id: `txt-${idx}` })
                for (const delta of pieces) {
                  parts.push({ type: "text-delta", id: `txt-${idx}`, delta })
                }
                parts.push({ type: "text-end", id: `txt-${idx}` })
              }
              if (toolsCallable && spec.calls !== undefined) {
                let callIdx = 0
                for (const c of spec.calls) {
                  callIdx += 1
                  parts.push({
                    type: "tool-call",
                    id: `call-${idx}-${callIdx}`,
                    name: c.name,
                    params: c.params as Record<string, unknown>,
                  })
                }
              }
              parts.push({
                type: "finish",
                reason: spec.calls !== undefined && spec.calls.length > 0 && toolsCallable ? "tool-calls" : "stop",
                usage: {
                  inputTokens: { uncached: 10, total: 10, cacheRead: undefined, cacheWrite: undefined },
                  outputTokens: { total: 5, text: 5, reasoning: undefined },
                },
              })
              return Stream.fromIterable(parts)
            }),
          ),
      })
    }),
  )

const built = <I, S, E, R>(key: Context.Key<I, S>, layer: Layer.Layer<I, E, R>, over: Layer.Layer<R>) =>
  Effect.map(Effect.orDie(Layer.build(Layer.provide(layer, over))), (services) => Context.get(services, key))

describe("stepCheckpointStoreConformance", () => {
  const expectedIds = ["empty-run", "roundtrip-receipts", "run-isolation", "clear-run"]

  const stockSubject: StepCheckpointStoreSubject = {
    open: built(StepCheckpointStore, inMemoryStepCheckpoints(), Layer.empty),
  }

  test("passes all checks on inMemoryStepCheckpoints", async () => {
    const checks = stepCheckpointStoreConformance(stockSubject)
    expect(ids(checks)).toEqual(expectedIds)
    expect(await failedChecks(checks)).toEqual([])
  })

  test("careless checkpoint store that seeds unvisited runs with a phantom receipt fails empty-run alone", async () => {
    const phantomEmpty: StepCheckpointStoreSubject = {
      open: Effect.map(built(StepCheckpointStore, inMemoryStepCheckpoints(), Layer.empty), (inner) =>
        StepCheckpointStore.of({
          ...inner,
          loadReceipts: (runId) =>
            runId === DurableRunId.make("run-empty")
              ? Effect.succeed({
                inferReceipts: [
                  { stepSeq: 1, opFingerprint: "fp_phantom", text: "ghost", calls: [], usage: Option.none() },
                ],
                toolReceipts: [],
              })
              : inner.loadReceipts(runId),
        })),
    }
    expect(await failedChecks(stepCheckpointStoreConformance(phantomEmpty))).toEqual(["empty-run"])
  })

  test("careless checkpoint store that omits toolReceipts fails roundtrip-receipts alone", async () => {
    const dropsTools: StepCheckpointStoreSubject = {
      open: Effect.map(built(StepCheckpointStore, inMemoryStepCheckpoints(), Layer.empty), (inner) =>
        StepCheckpointStore.of({
          ...inner,
          putToolsReceipt: () => Effect.void,
        })),
    }
    expect(await failedChecks(stepCheckpointStoreConformance(dropsTools))).toEqual(["roundtrip-receipts"])
  })

  test("careless checkpoint store whose clearRun is a no-op fails clear-run alone", async () => {
    const ignoresClear: StepCheckpointStoreSubject = {
      open: Effect.map(built(StepCheckpointStore, inMemoryStepCheckpoints(), Layer.empty), (inner) =>
        StepCheckpointStore.of({
          ...inner,
          clearRun: () => Effect.void,
        })),
    }
    expect(await failedChecks(stepCheckpointStoreConformance(ignoresClear))).toEqual(["clear-run"])
  })

  test("careless checkpoint store that leaks reads across sibling runIds fails run-isolation alone", async () => {
    const leakyIsolation: StepCheckpointStoreSubject = {
      open: Effect.gen(function* () {
        const inner = yield* built(StepCheckpointStore, inMemoryStepCheckpoints(), Layer.empty)
        const tagged = yield* Ref.make<ReadonlyArray<{ readonly owner: string; readonly r: any }>>([])
        const cleared = yield* Ref.make<ReadonlySet<string>>(new Set())
        return StepCheckpointStore.of({
          loadReceipts: (runId) =>
            Effect.gen(function* () {
              if (runId === DurableRunId.make("run-empty")) return yield* inner.loadReceipts(runId)
              const removed = yield* Ref.get(cleared)
              if (removed.has(runId)) return { inferReceipts: [], toolReceipts: [] }
              const own = yield* inner.loadReceipts(runId)
              if (own.inferReceipts.length > 0 || own.toolReceipts.length > 0) return own
              const all = (yield* Ref.get(tagged)).filter((e) => !removed.has(e.owner)).map((e) => e.r)
              return { inferReceipts: all, toolReceipts: [] }
            }),
          putInferReceipt: (runId, receipt) =>
            Effect.andThen(
              Ref.update(tagged, (prev) => [...prev, { owner: runId, r: receipt }]),
              inner.putInferReceipt(runId, receipt),
            ),
          putToolsReceipt: (runId, receipt) => inner.putToolsReceipt(runId, receipt),
          clearRun: (runId) =>
            Effect.andThen(
              Ref.update(cleared, (s) => new Set([...s, runId])),
              inner.clearRun(runId),
            ),
        })
      }),
    }
    expect(await failedChecks(stepCheckpointStoreConformance(leakyIsolation))).toEqual(["run-isolation"])
  })
})

describe("stepBackendConformance across all 4 Tier 3 Adapters & careless stubs", () => {
  const allChecks = [
    "direct-answer",
    "kleisli-outside-in",
    "parallel-pair-order",
    "view-orthogonality",
    "progressive-prompts",
    "step-cap-courtesy",
    "multi-turn",
  ]

  const nativeSubject: StepBackendSubject = {
    open: (script) =>
      Effect.gen(function* () {
        const observedRef = yield* Ref.make<ReadonlyArray<StepBackendObservedStep>>([])
        const stack = nativeStepBackend.pipe(
          Layer.provideMerge(flatMemory),
          Layer.provideMerge(sessions()),
          Layer.provideMerge(inProcessJournal()),
          Layer.provideMerge(kernel()),
          Layer.provideMerge(makeRecordingLanguageModel(script, observedRef)),
        )
        const services = yield* Layer.build(stack)
        return {
          backend: Context.get(services, StepBackend),
          observed: Ref.get(observedRef),
        }
      }),
  }

  const durableSubject: StepBackendSubject = {
    open: (script) =>
      Effect.gen(function* () {
        const observedRef = yield* Ref.make<ReadonlyArray<StepBackendObservedStep>>([])
        const runCounter = yield* Ref.make(0)
        const innerStack = nativeStepBackend.pipe(
          Layer.provideMerge(flatMemory),
          Layer.provideMerge(sessions()),
          Layer.provideMerge(inProcessJournal()),
          Layer.provideMerge(kernel()),
          Layer.provideMerge(makeRecordingLanguageModel(script, observedRef)),
        )
        const checkpointsLayer = inMemoryStepCheckpoints()
        const services = yield* Layer.build(Layer.merge(innerStack, checkpointsLayer))
        const innerBackend = Context.get(services, StepBackend)
        const checkpoints = Context.get(services, StepCheckpointStore)

        // Fresh runId per openTurn so multi-turn conformance runs two fresh durable turns
        const perTurnDurableBackend = StepBackend.of({
          openTurn: (init) =>
            Effect.gen(function* () {
              const turnSeq = yield* Ref.updateAndGet(runCounter, (n) => n + 1)
              const decorated = yield* Layer.build(
                durableReplayStepBackend({ runId: DurableRunId.make(`conf-run-${turnSeq}`) }).pipe(
                  Layer.provide(
                    Layer.merge(
                      Layer.succeed(StepBackend, innerBackend),
                      Layer.succeed(StepCheckpointStore, checkpoints),
                    ),
                  ),
                ),
              )
              return yield* Context.get(decorated, StepBackend).openTurn(init)
            }),
        })

        return {
          backend: perTurnDurableBackend,
          observed: Ref.get(observedRef),
        }
      }),
  }

  const foreignPromiseSubject: StepBackendSubject = {
    open: (script) =>
      Effect.gen(function* () {
        const observedRef = yield* Ref.make<ReadonlyArray<StepBackendObservedStep>>([])
        let cursor = 0
        const layer = promiseForeignStepBackend(async (req) => {
          const idx = cursor
          cursor += 1
          const step = script[idx] ?? { pieces: [""] }
          const promptPartsList = [
            req.system ?? "",
            ...req.messages.map((m) => `[${m.role}] ${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`),
            req.tailNote ?? "",
          ]
          await Effect.runPromise(
            Ref.update(observedRef, (prev) => [
              ...prev,
              {
                offeredTools: req.tools.map((t) => t.name),
                promptText: promptPartsList.join("\n"),
                toolsCallable: req.toolsCallable,
              },
            ]),
          )
          for (const piece of step.pieces ?? []) {
            await req.onText(piece)
          }
          const toolCalls =
            req.toolsCallable && step.calls !== undefined
              ? step.calls.map((c, cIdx) => ({
                id: `foreign-${idx}-${cIdx}`,
                name: c.name,
                params: c.params,
              }))
              : []
          return {
            text: (step.pieces ?? []).join(""),
            toolCalls,
          }
        })
        const services = yield* Layer.build(layer)
        return {
          backend: Context.get(services, StepBackend),
          observed: Ref.get(observedRef),
        }
      }),
  }

  const simulatorSubject: StepBackendSubject = {
    open: (script) =>
      Effect.gen(function* () {
        const rules: ReadonlyArray<SimulationRule> = script.map((s, idx): SimulationRule =>
          s.calls !== undefined && s.calls.length > 0
            ? {
              _tag: "CallTools",
              ...(s.pieces === undefined ? {} : { pieces: s.pieces }),
              calls: s.calls.map((c, cIdx) => ({
                id: `sim-${idx}-${cIdx}`,
                name: c.name,
                params: c.params,
              })),
            }
            : {
              _tag: "Answer",
              text: (s.pieces ?? []).join(""),
              ...(s.pieces === undefined ? {} : { pieces: s.pieces }),
            })
        const framesRef = yield* Ref.make<ReadonlyArray<StepBackendObservedStep>>([])
        const simServices = yield* Layer.build(simulatorStepBackend(rules))
        const rawSim = Context.get(simServices, StepBackend)

        const cleanObservingBackend = StepBackend.of({
          openTurn: (init) =>
            Effect.map(rawSim.openTurn(init), (turn) => ({
              ...turn,
              inferStep: (inReq) =>
                Effect.andThen(
                  Ref.update(framesRef, (prev) => [
                    ...prev,
                    {
                      offeredTools: inReq.prompt.offeredToolNames,
                      promptText: [
                        Option.getOrElse(inReq.prompt.system, () => ""),
                        ...inReq.prompt.messages.map((m) =>
                          typeof m.content === "string" ? m.content : JSON.stringify(m.content)),
                        ...inReq.prompt.tailNotes,
                      ].join("\n"),
                      toolsCallable: inReq.toolChoice !== "none",
                    },
                  ]),
                  turn.inferStep(inReq),
                ),
            })),
        })

        return {
          backend: cleanObservingBackend,
          observed: Ref.get(framesRef),
        }
      }),
  }

  test("Adapter A (nativeStepBackend) passes all 7 stepBackendConformance checks", async () => {
    const checks = stepBackendConformance(nativeSubject)
    expect(ids(checks)).toEqual(allChecks)
    expect(await failedChecks(checks)).toEqual([])
  })

  test("Adapter B (durableReplayStepBackend) passes all 7 stepBackendConformance checks", async () => {
    expect(await failedChecks(stepBackendConformance(durableSubject))).toEqual([])
  })

  test("Adapter C (promiseForeignStepBackend) passes all 7 stepBackendConformance checks", async () => {
    expect(await failedChecks(stepBackendConformance(foreignPromiseSubject))).toEqual([])
  })

  test("Adapter D (simulatorStepBackend) passes all 7 stepBackendConformance checks", async () => {
    expect(await failedChecks(stepBackendConformance(simulatorSubject))).toEqual([])
  })

  test("careless StepBackend that drops streaming onText deltas fails direct-answer alone", async () => {
    const noStreamDeltas: StepBackendSubject = {
      open: (script) =>
        Effect.map(nativeSubject.open(script), (opened) => ({
          ...opened,
          backend: StepBackend.of({
            openTurn: (init) =>
              Effect.map(opened.backend.openTurn(init), (turn) => ({
                ...turn,
                inferStep: (inReq) => turn.inferStep({ ...inReq, onText: () => Effect.void }),
              })),
          }),
        })),
    }
    expect(await failedChecks(stepBackendConformance(noStreamDeltas))).toEqual(["direct-answer"])
  })

  test("careless StepBackend that drops refused ToolResult drafts from the journal fails kleisli-outside-in alone", async () => {
    const dropsRefused: StepBackendSubject = {
      open: (script) =>
        Effect.map(nativeSubject.open(script), (opened) => ({
          ...opened,
          backend: StepBackend.of({
            openTurn: (init) =>
              Effect.map(opened.backend.openTurn(init), (turn) => ({
                ...turn,
                executeToolsStep: ({ calls, concurrency, executeOne }) =>
                  Effect.forEach(calls, executeOne, { concurrency }).pipe(
                    Effect.tap((items) =>
                      Effect.forEach(
                        items.filter((i) => i.outcome._tag !== "Refused"),
                        (i) => turn.append(i.draft),
                        { concurrency: 1, discard: true },
                      )),
                    Effect.map((items) => items.map((i) => i.outcome)),
                  ),
              })),
          }),
        })),
    }
    expect(await failedChecks(stepBackendConformance(dropsRefused))).toEqual(["kleisli-outside-in"])
  })

  test("careless StepBackend that commits concurrent tools in completion order instead of calls[] order fails parallel-pair-order alone", async () => {
    const outOfOrderSubject: StepBackendSubject = {
      open: (script) =>
        Effect.map(nativeSubject.open(script), (opened) => ({
          ...opened,
          backend: StepBackend.of({
            openTurn: (init) =>
              Effect.map(opened.backend.openTurn(init), (turn) => ({
                ...turn,
                executeToolsStep: ({ calls, concurrency, executeOne }) =>
                  // Buggy adapter: appends each draft inside executeOne as soon as its fiber finishes!
                  Effect.forEach(
                    calls,
                    (call) =>
                      Effect.flatMap(executeOne(call), ({ outcome, draft }) =>
                        Effect.as(turn.append(draft), outcome)),
                    { concurrency },
                  ),
              })),
          }),
        })),
    }
    expect(await failedChecks(stepBackendConformance(outOfOrderSubject))).toEqual(["parallel-pair-order"])
  })

  test("careless StepBackend that drops UI view records from runningTurn.append fails view-orthogonality alone", async () => {
    const dropsViews: StepBackendSubject = {
      open: (script) =>
        Effect.map(nativeSubject.open(script), (opened) => ({
          ...opened,
          backend: StepBackend.of({
            openTurn: (init) =>
              Effect.map(opened.backend.openTurn(init), (turn) => ({
                ...turn,
                runningTurn: {
                  ...turn.runningTurn,
                  append: (draft) =>
                    draft.name === "plugin.render.view"
                      ? Effect.map(Effect.orDie(turn.records), (evs) => evs[0]!)
                      : turn.runningTurn.append(draft),
                },
              })),
          }),
        })),
    }
    expect(await failedChecks(stepBackendConformance(dropsViews))).toEqual(["view-orthogonality"])
  })

  test("careless StepBackend that strips loadPromptPart and tailNotes fails progressive-prompts alone", async () => {
    const stripsPromptParts: StepBackendSubject = {
      open: (script) =>
        Effect.map(nativeSubject.open(script), (opened) => ({
          ...opened,
          backend: StepBackend.of({
            openTurn: (init) =>
              Effect.map(opened.backend.openTurn(init), (turn) => ({
                ...turn,
                inferStep: (inReq) =>
                  inReq.prompt.offeredToolNames.includes(LOAD_PROMPT_PART)
                    ? turn.inferStep({
                      ...inReq,
                      prompt: {
                        ...inReq.prompt,
                        offeredToolNames: inReq.prompt.offeredToolNames.filter((n) => n !== LOAD_PROMPT_PART),
                        tailNotes: [],
                      },
                    })
                    : turn.inferStep(inReq),
              })),
          }),
        })),
    }
    expect(await failedChecks(stepBackendConformance(stripsPromptParts))).toEqual(["progressive-prompts"])
  })

  test("careless StepBackend that ignores toolChoice none fails step-cap-courtesy alone", async () => {
    const ignoresToolChoiceNone: StepBackendSubject = {
      open: (script) =>
        Effect.map(nativeSubject.open(script), (opened) => ({
          ...opened,
          backend: StepBackend.of({
            openTurn: (init) =>
              Effect.map(opened.backend.openTurn(init), (turn) => ({
                ...turn,
                inferStep: (inReq) => turn.inferStep({ ...inReq, toolChoice: "auto" }),
              })),
          }),
        })),
    }
    expect(await failedChecks(stepBackendConformance(ignoresToolChoiceNone))).toEqual(["step-cap-courtesy"])
  })

  test("careless StepBackend that opens a fresh session ignoring init.session fails multi-turn alone", async () => {
    const statelessSessions: StepBackendSubject = {
      open: (script) =>
        Effect.map(nativeSubject.open(script), (opened) => ({
          ...opened,
          backend: StepBackend.of({
            openTurn: (init) => opened.backend.openTurn({ ...init, session: Option.none() }),
          }),
        })),
    }
    expect(await failedChecks(stepBackendConformance(statelessSessions))).toEqual(["multi-turn"])
  })

  test("freerToolkit, mixed { tools, toolkit }, and plannedStepBackend compose cleanly on nativeStepBackend", async () => {
    const ping = defineTool("ping", {
      description: "Zero-arg ping.",
      success: Schema.String,
      execute: function* () {
        return "pong"
      },
    })
    const double = defineTool("double", {
      description: "Double n.",
      parameters: Schema.Struct({ n: Schema.Number }),
      success: Schema.Number,
      execute: function* ({ n }) {
        return n * 2
      },
    })
    const Triple = Tool.make("triple", {
      description: "Triple n.",
      parameters: Schema.Struct({ n: Schema.Number }),
      success: Schema.Number,
    })
    const extraToolkit = Toolkit.make(Triple)
    const extraLive = extraToolkit.toLayer({ triple: ({ n }) => Effect.succeed(n * 3) })

    const baseBundle = freerToolkit(ping)
    const doubleBundle = freerToolkit(double)
    const mathSkill = defineSkill({
      id: "math",
      summary: "Double numbers.",
      instructions: "Use double.",
      tools: doubleBundle.toolkit,
    })
    const skillSet = skills(baseBundle.toolkit, mathSkill)

    const mixedSpec = agent("mixed-tools")
      .init({
        tools: [ping],
        toolkit: extraToolkit,
        prompts: { system: "Mix tools." },
      })
      .loop(reactLoop({ maxSteps: 3 }))

    const skillSpec = agent("skill-freer")
      .init({
        skills: skillSet,
        prompts: { system: "Use skills." },
      })
      .loop(reactLoop({ maxSteps: 4 }))

    const out = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const failing = yield* scriptedModel([
            { _tag: "Fails", retryable: true },
            { _tag: "Calls", pieces: [], calls: [{ name: "triple", params: { n: 7 } }] },
            { _tag: "Answers", pieces: ["21"] },
          ])
          const spare = yield* scriptedModel([{ _tag: "Answers", pieces: ["spare"] }])
          const plan = ExecutionPlan.make(
            { provide: failing.model, attempts: 2, schedule: Schedule.spaced("1 millis"), while: retryable },
            { provide: spare.model },
          )
          const mixedRes = yield* interpretAgent(mixedSpec, {
            message: "First.",
            messages: ["Triple 7."],
          }).pipe(
            Effect.provide(
              Layer.merge(
                extraLive,
                plannedStepBackend(plan).pipe(
                  Layer.provideMerge(flatMemory),
                  Layer.provideMerge(sessions()),
                  Layer.provideMerge(inProcessJournal()),
                  Layer.provideMerge(kernel()),
                ),
              ),
            ),
          )

          const skillTrace = yield* simulateAgent(skillSpec, {
            message: "Double 6.",
            rules: [
              { _tag: "CallTools", calls: [{ id: "k1", name: "loadSkill", params: { skill: "math" } }] },
              { _tag: "CallTools", calls: [{ id: "k2", name: "double", params: { n: 6 } }] },
              { _tag: "Answer", text: "12" },
            ],
          }).pipe(
            Effect.provide(Layer.mergeAll(baseBundle.handlers, doubleBundle.handlers, skillSet.handlers)),
          )

          return { mixedText: mixedRes.text, skillText: skillTrace.result.text }
        }),
      ),
    )

    expect(out).toEqual({ mixedText: "21", skillText: "12" })
  })
})

describe("3-Tier Domain Archetypes, Durable Crash-Replay, Counterfactual Simulation & Static Inspection", () => {
  test("Archetype 2 (Canvas Studio) + Adapter D counterfactual forkAtStep verifies transactional .aroundTool rollback", async () => {
    const makeCanvasLayer = (rolledBack: Array<string>) =>
      Layer.effect(
        CanvasDoc,
        Effect.map(Ref.make(0), (seq) =>
          CanvasDoc.of({
            checkpoint: (_docId, _label) =>
              Effect.map(Ref.updateAndGet(seq, (n) => n + 1), (id) => ({ id: `cp_${id}` })),
            patch: (nodeId, fillHex) => Effect.succeed(`patched:${nodeId}=${fillHex}`),
            rollback: (_docId, cpId) =>
              Effect.sync(() => {
                rolledBack.push(cpId)
              }),
          })),
      )

    const inspectLayer = defineTool("inspectLayer", {
      description: "Inspect a canvas layer.",
      parameters: Schema.Struct({ nodeId: Schema.String }),
      success: Schema.String,
      execute: function* ({ nodeId }) {
        return `layer:${nodeId}:16px`
      },
    })

    const patchCanvasNode = defineTool("patchCanvasNode", {
      description: "Patch a canvas node.",
      parameters: Schema.Struct({ nodeId: Schema.String, fillHex: Schema.String }),
      success: Schema.String,
      execute: function* ({ nodeId, fillHex }, ctx) {
        return yield* ctx.port(CanvasDoc, (c) => c.patch(nodeId, fillHex))
      },
    })

    const canvasStudio = agent("creative-canvas-studio")
      .init({
        tools: [inspectLayer, patchCanvasNode],
        prompts: { system: "Inspect first, then patch non-destructively." },
        setup: function* () {
          return { docId: "active-artboard", checkpoints: [] as ReadonlyArray<string> }
        },
      })
      .aroundTool("patchCanvasNode", function* (call, next, ctx) {
        const { docId } = yield* ctx.state.get
        const cp = yield* ctx.port(CanvasDoc, (c) => c.checkpoint(docId, `before:${call.params.nodeId}`))
        const outcome = yield* next()
        if (outcome._tag !== "Executed") {
          yield* ctx.port(CanvasDoc, (c) => c.rollback(docId, cp.id))
          return outcome
        }
        yield* ctx.state.update((s) => ({ ...s, checkpoints: [...s.checkpoints, cp.id] }))
        return outcome
      }, { label: "undo-checkpoint" })
      .loop(
        parallelReadsSequentialWrites({
          readTools: ["inspectLayer"],
          readConcurrency: 4,
          maxSteps: 6,
          writeView: { id: ViewId.make("live-canvas-diff"), title: "Canvas Updated" },
        }),
      )

    const inspection = inspectAgent(canvasStudio)
    expect(inspection.topologyKind).toBe("read-write")
    expect(inspection.interceptors.tool).toEqual(["undo-checkpoint"])
    expect(inspection.graphStates).toContain("parallel_reads")
    expect(inspection.graphStates).toContain("sequential_writes")

    const happyRollbacks: Array<string> = []
    const trace = await Effect.runPromise(
      simulateAgent(canvasStudio, {
        message: "Update hero card palette",
        rules: [
          { _tag: "CallTools", calls: [{ id: "c1", name: "inspectLayer", params: { nodeId: "hero" } }] },
          {
            _tag: "CallTools",
            calls: [{ id: "c2", name: "patchCanvasNode", params: { nodeId: "hero", fillHex: "#10171e" } }],
          },
          { _tag: "Answer", text: "Updated hero palette with 1 undo checkpoint." },
        ],
      }).pipe(Effect.provide(makeCanvasLayer(happyRollbacks))),
    )

    expect(trace.result.outcome).toBe("completed")
    expect(trace.result.state.checkpoints).toEqual(["cp_1"])
    expect(trace.result.views.length).toBe(1)
    expect(happyRollbacks).toEqual([])

    // Counterfactual time-travel fork at Step 2: inject CanvasLockedByCollaborator and prove rollback!
    const forkRollbacks: Array<string> = []
    const counterfactual = await Effect.runPromise(
      trace
        .forkAtStep(2, {
          injectToolFailure: { tool: "patchCanvasNode", error: "CanvasLockedByCollaborator" },
          nextRules: [{ _tag: "Answer", text: "Canvas was locked; rolled back checkpoint cp_1 cleanly." }],
        })
        .pipe(Effect.provide(makeCanvasLayer(forkRollbacks))),
    )

    expect(counterfactual.text).toBe("Canvas was locked; rolled back checkpoint cp_1 cleanly.")
    expect(counterfactual.state.checkpoints).toEqual([])
    expect(forkRollbacks).toEqual(["cp_1"])
  })

  test("Adapter B (durableReplayStepBackend) fast-forwards crashed multi-step runs with zero duplicate tool or LLM calls (Law D7)", async () => {
    let externalMutations = 0
    let llmCallsMade = 0

    const deployStep = defineTool("deployStep", {
      description: "Mutate external deployment target.",
      parameters: Schema.Struct({ target: Schema.String }),
      success: Schema.String,
      execute: function* ({ target }) {
        externalMutations += 1
        return `deployed:${target}#${externalMutations}`
      },
    })

    const deployer = agent("durable-deployer")
      .init({ tools: [deployStep], prompts: { system: "Deploy safely." } })
      .loop(reactLoop({ maxSteps: 4 }))

    const checkpointsLayer = inMemoryStepCheckpoints()
    const checkpointServices = await Effect.runPromise(Effect.scoped(Layer.build(checkpointsLayer)))
    const sharedCheckpoints = Layer.succeed(
      StepCheckpointStore,
      Context.get(checkpointServices, StepCheckpointStore),
    )
    const runId = DurableRunId.make("deploy-run-42")

    // Worker 1: executes Step 1 (Infer + ExecuteTools), then crashes inside Step 2's Infer!
    const worker1Backend = durableReplayStepBackend({ runId }).pipe(
      Layer.provide(
        Layer.merge(
          sharedCheckpoints,
          foreignStepBackend({
            generateStep: () =>
              Effect.gen(function* () {
                llmCallsMade += 1
                if (llmCallsMade === 1) {
                  return {
                    text: "",
                    toolCalls: [{ id: "d1", name: "deployStep", params: { target: "prod-eu" } }],
                  }
                }
                return yield* Effect.fail(
                  new AgentEngineError({
                    reason: "ModelFailed",
                    message: "Worker 1 network severed mid-Step 2",
                  }),
                )
              }),
          }),
        ),
      ),
    )

    const worker1Exit = await Effect.runPromise(
      Effect.result(interpretAgent(deployer, { message: "Deploy prod-eu" }).pipe(Effect.provide(worker1Backend))),
    )
    expect(Result.isFailure(worker1Exit)).toBe(true)
    expect(externalMutations).toBe(1)
    expect(llmCallsMade).toBe(2)

    // Worker 2: resumes with the SAME runId! Step 1 Infer AND Step 1 deployStep fast-forward with 0 re-execution!
    let worker2LlmCalls = 0
    const worker2Backend = durableReplayStepBackend({ runId }).pipe(
      Layer.provide(
        Layer.merge(
          sharedCheckpoints,
          foreignStepBackend({
            generateStep: () =>
              Effect.sync(() => {
                worker2LlmCalls += 1
                return { text: "Deployment verified after crash recovery!" }
              }),
          }),
        ),
      ),
    )

    const recovered = await Effect.runPromise(
      interpretAgent(deployer, { message: "Deploy prod-eu" }).pipe(Effect.provide(worker2Backend)),
    )
    expect(recovered.outcome).toBe("completed")
    expect(recovered.text).toBe("Deployment verified after crash recovery!")
    expect(externalMutations).toBe(1) // ZERO duplicate tool side-effect!
    expect(worker2LlmCalls).toBe(1)   // ONLY Step 2 ran live on Worker 2!
  })

  test("Archetype 3 (PR Reviewer Subturns) enforces non-aborting $0.04 sub-budgets and timeline isolation (Law D6)", async () => {
    const auditGroup = agent("group-finder")
      .init({ prompts: { system: "Audit one diff group." } })
      .loop(reactLoop({ maxSteps: 4 }))

    const reviewer = agent("pr-orchestrator")
      .init({
        prompts: { system: "Synthesize subturn findings." },
        setup: function* () {
          return { groups: ["sql", "noisy-ui", "auth"] }
        },
      })
      .loop(
        customLoop({ maxSteps: 4, maxSubturns: 4 }, function* (step) {
          const { groups } = yield* step.state.get
          const summaries: Array<string> = []
          for (const g of groups) {
            const sub = yield* step.subturn({
              mode: "child",
              spec: auditGroup,
              message: `Review group: ${g}`,
              budgetUsd: 0.04,
            })
            summaries.push(`${g}:${sub.outcome}`)
          }
          const synth = yield* step.infer(
            yield* step.assemblePrompt({ extraTailNote: framed("group-results", summaries.join(", ")) }),
          )
          return yield* step.finish("completed", `${synth.text} [${summaries.join(" | ")}]`)
        }),
      )

    let noisyStep = 0
    const backend = foreignStepBackend({
      generateStep: (req) =>
        Effect.sync(() => {
          const allText = req.records.map((r) => (r.message ? messageText(r.message) : "")).join(" ")
          if (allText.includes("Review group: noisy-ui")) {
            noisyStep += 1
            if (noisyStep === 1) {
              // 13,000 tokens * $0.003/1K = $0.039 settled, so step 2 hold exceeds $0.04 child cap!
              return {
                text: "Reading huge bundle...",
                toolCalls: [{ id: "u1", name: "missingTool", params: {} }],
                usage: { inputTokens: 10_000, outputTokens: 3_000 },
              }
            }
            return { text: "Should be blocked by $0.04 sub-budget!" }
          }
          if (allText.includes("Review group:")) {
            return {
              text: "LGTM",
              usage: { inputTokens: 3_000, outputTokens: 2_000 },
            }
          }
          return {
            text: "PR Verdict Ready",
            usage: { inputTokens: 4_000, outputTokens: 2_000 },
          }
        }),
    })

    const outcome = await Effect.runPromise(
      interpretAgent(reviewer, { message: "Review PR #689" }).pipe(
        Effect.provide(Layer.merge(backend, withSpendCap(0.20)(modelSpendMemory))),
      ),
    )

    expect(outcome.outcome).toBe("completed")
    expect(outcome.text).toBe("PR Verdict Ready [sql:completed | noisy-ui:budget-exhausted | auth:completed]")
    // Parent journal remained completely free of child subturn chatter!
    expect(outcome.records.filter((r) => r.message?._tag === "ToolResult")).toEqual([])
  })

  test("Exploration B (stateGraphLoop) and progressive promptParts inspect statically and execute cleanly", async () => {
    const graphAgent = agent("state-graph-verifier")
      .init({
        prompts: {
          system: "Follow state machine.",
          parts: promptParts(
            definePromptPart({
              id: "algebra-rules",
              summary: "Equational verification rules.",
              instructions: "Check monoid identity and associativity.",
              match: ({ request }) => request.includes("monoid"),
            }),
          ),
        },
      })
      .loop(
        stateGraphLoop({
          initialState: "infer",
          maxTransitions: 10,
          states: {
            infer: {
              _tag: "InferStepNode",
              transitions: [
                { when: { _tag: "NoToolCalls" }, to: "done" },
                { when: { _tag: "HasToolCalls" }, to: "tools" },
              ],
              fallbackTo: "done",
            },
            tools: { _tag: "ExecuteToolsNode", concurrency: 1, to: "steer" },
            steer: { _tag: "DrainSteersNode", to: "infer" },
            done: { _tag: "TerminalNode", outcome: "completed" },
          },
        }),
      )

    const specInfo = inspectAgent(graphAgent)
    expect(specInfo.topologyKind).toBe("state-graph")
    expect(specInfo.graphStates).toEqual(["infer", "tools", "steer", "done"])
    expect(specInfo.graphEdges.length).toBe(5)

    const result = await Effect.runPromise(
      interpretAgent(graphAgent, { message: "Check monoid laws" }).pipe(
        Effect.provide(
          Layer.merge(
            simulatorStepBackend([{ _tag: "Answer", text: "Monoid laws verified." }]),
            withSpendCap(0.15)(modelSpendMemory),
          ),
        ),
      ),
    )
    expect(result.text).toBe("Monoid laws verified.")
  })

  test("Law D4: DrainSteers claims queued mid-turn steers on nativeStepBackend between steps", async () => {
    const ping = defineTool("ping", {
      description: "Ping.",
      parameters: Schema.Struct({}),
      success: Schema.String,
      execute: function* () {
        return "pong"
      },
    })

    const steerableAgent = agent("steerable-agent")
      .init({ tools: [ping], prompts: { system: "Listen for steers." } })
      .loop(reactLoop({ maxSteps: 4, drainSteers: true }))

    const observedRef = await Effect.runPromise(Ref.make<ReadonlyArray<StepBackendObservedStep>>([]))
    const fullStack = nativeStepBackend.pipe(
      Layer.provideMerge(flatMemory),
      Layer.provideMerge(sessions()),
      Layer.provideMerge(inProcessJournal()),
      Layer.provideMerge(kernel()),
      Layer.provideMerge(
        makeRecordingLanguageModel(
          [
            { pieces: [], calls: [{ name: "ping", params: {} }] },
            { pieces: ["Applied mid-turn steer!"] },
          ],
          observedRef,
        ),
      ),
    )

    const ran = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const allSessions = yield* Sessions
          const sessionId = yield* allSessions.create({ owner: Owner.make("artist") })
          // Enqueue a steer BEFORE or beside the turn; ReactTopology drains it after step 1's ping pairs!
          yield* enqueue(sessionId, QueueId.make("steer-1"), {
            text: "Use 16px border radius instead!",
            delivery: "steer",
          })
          return yield* interpretAgent(steerableAgent, {
            session: sessionId,
            owner: "artist",
            message: "Design card.",
          })
        }).pipe(Effect.provide(fullStack)),
      ),
    )

    expect(ran.outcome).toBe("completed")
    expect(ran.text).toBe("Applied mid-turn steer!")
    const observed = await Effect.runPromise(Ref.get(observedRef))
    expect(observed[1]?.promptText).toContain("Use 16px border radius instead!")
  })

  test("ModelSpend conservation: foreignStepBackend charges and releases ledger holds accurately", async () => {
    const spec = agent("metered-foreign")
      .init({ prompts: { system: "Answer briefly." } })
      .loop(reactLoop({ maxSteps: 2 }))

    const ledgerLayer = withSpendCap(0.10)(modelSpendMemory)
    const foreignLayer = foreignStepBackend({
      generateStep: () =>
        Effect.succeed({
          text: "Counted!",
          usage: { inputTokens: 3_000, outputTokens: 1_000 },
        }),
    })

    const snap = await Effect.runPromise(
      Effect.gen(function* () {
        yield* interpretAgent(spec, { message: "Meter this turn." })
        const ledger = yield* ModelSpend
        return yield* ledger.totals
      }).pipe(Effect.provide(Layer.merge(ledgerLayer, foreignLayer))),
    )

    expect(snap.settled).toBeCloseTo(0.012, 5)
    expect(snap.reserved).toBe(0) // Zero leaked reservation!
  })

  test("fiber interruption during foreignStepBackend or promiseForeignStepBackend releases ModelSpend hold and aborts in-flight PromiseBridgedTool", async () => {
    let toolAborted = false
    const started = await Effect.runPromise(Deferred.make<void>())
    const slowTool = defineTool("slowFetch", {
      description: "Wait until interrupted.",
      success: Schema.String,
      execute: function* (_params, ctx) {
        return yield* ctx.effect(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                toolAborted = true
              })),
          ),
        )
      },
    })

    const spec = agent("interruptible-foreign")
      .init({ tools: [slowTool], prompts: { system: "Run slow tool." } })
      .loop(reactLoop({ maxSteps: 2 }))

    const foreignLayer = promiseForeignStepBackend(async (req) => {
      const tool = req.tools.find((t) => t.name === "slowFetch")!
      // Intentionally omit `{ signal: req.signal }` to verify default AbortSignal propagation!
      await tool.execute({})
      return { text: "never reached" }
    })

    const totals = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(interpretAgent(spec, { message: "Start slow call." }))
        yield* Deferred.await(started)
        yield* Effect.yieldNow
        yield* Fiber.interrupt(fiber)
        const ledger = yield* ModelSpend
        return yield* ledger.totals
      }).pipe(Effect.provide(Layer.merge(withSpendCap(0.25)(modelSpendMemory), foreignLayer))),
    )

    expect(totals).toEqual({ settled: 0, reserved: 0 })
    expect(toolAborted).toBe(true)
  })

  test("Kleisli pre-next() overrides propagate across aroundPrompt, aroundInfer (including short-circuit journal commits), and aroundTool (skipping invalid schemas and keeping SentWhole on refuse)", async () => {
    const wholeNote = defineTool("wholeNote", {
      description: "Read a note sent whole.",
      parameters: Schema.Struct({ key: Schema.String }),
      success: Schema.String,
      failure: Schema.String,
      sentWhole: true,
      execute: function* ({ key }, ctx) {
        return yield* ctx.port(LookupPort, (p) => p.read(key))
      },
    })

    const hiddenTool = defineTool("hiddenTool", {
      description: "Filtered out by aroundPrompt.",
      success: Schema.String,
      execute: function* () {
        return "hidden"
      },
    })

    const seenByInnerTool: Array<string> = []
    const seenByInnerPrompt: Array<ReadonlyArray<string>> = []
    const seenByInnerInfer: Array<string> = []

    const spec = agent("kleisli-transform")
      .init({
        tools: [wholeNote, hiddenTool],
        prompts: { system: "Base." },
      })
      .aroundPrompt(function* (ticket, next) {
        seenByInnerPrompt.push(ticket.offeredToolNames)
        return yield* next()
      })
      .aroundPrompt(function* (ticket, next) {
        return yield* next({
          ...ticket,
          offeredToolNames: ticket.offeredToolNames.filter((n) => n !== "hiddenTool"),
        })
      })
      .aroundInfer(function* (req, next) {
        seenByInnerInfer.push(Option.getOrElse(req.prompt.system, () => ""))
        if (req.prompt.step === 4) {
          // Short-circuit without calling next() -> must still commit assistantMessage to journal!
          return {
            text: "Short-circuited answer.",
            calls: [],
            usage: Option.none(),
            spendRefused: Option.none(),
          }
        }
        return yield* next()
      })
      .aroundInfer(function* (req, next) {
        return yield* next({
          ...req,
          prompt: { ...req.prompt, system: Option.some("Overridden system.") },
        })
      })
      .aroundTool("wholeNote", function* (call, next, ctx) {
        // Must NEVER be called when schema decoding fails (e.g. `{}` missing `key`)!
        seenByInnerTool.push(call.params.key.trim())
        if (call.params.key === "blocked") {
          return ctx.refuse("Blocked whole note.")
        }
        return yield* next()
      })
      .aroundTool("wholeNote", function* (call, next) {
        return yield* next({
          ...call,
          params: { key: call.params.key.toLowerCase() },
        })
      })
      .loop(reactLoop({ maxSteps: 5 }))

    const portLayer = Layer.succeed(
      LookupPort,
      LookupPort.of({
        read: (key) => (key === "boom" ? Effect.fail(new Error("port failed cleanly")) : Effect.succeed(`val:${key}`)),
      }),
    )

    let seenForeignTools: ReadonlyArray<string> = []
    let stepIdx = 0
    const driver = foreignStepBackend({
      generateStep: (req) =>
        Effect.sync(() => {
          stepIdx += 1
          seenForeignTools = req.tools.map((t) => t.name)
          if (stepIdx === 1) {
            // 1) Invalid params `{}` (missing `key`), 2) `"BLOCKED"` (lower-cased by outer -> refused with SentWhole!), 3) `"BOOM"` (port failure with explicit `failure: Schema.String`)
            return {
              text: "",
              toolCalls: [
                { id: "c1", name: "wholeNote", params: {} },
                { id: "c2", name: "wholeNote", params: { key: "BLOCKED" } },
                { id: "c3", name: "wholeNote", params: { key: "BOOM" } },
              ],
            }
          }
          if (stepIdx === 2) {
            return {
              text: "",
              toolCalls: [{ id: "c4", name: "wholeNote", params: { key: "HELLO" } }],
            }
          }
          if (stepIdx === 3) {
            // Force a 4th step where `.aroundInfer` short-circuits without calling `next()`!
            return {
              text: "",
              toolCalls: [{ id: "c5", name: "wholeNote", params: { key: "FINAL" } }],
            }
          }
          return { text: "Driver step 4 should be short-circuited!" }
        }),
    })

    const res = await Effect.runPromise(
      interpretAgent(spec, { message: "Test transforms." }).pipe(Effect.provide(Layer.merge(driver, portLayer))),
    )

    expect(res.text).toBe("Short-circuited answer.")
    expect(seenByInnerPrompt[0]).toEqual(["wholeNote"])
    expect(seenForeignTools).toEqual(["wholeNote"])
    expect(seenByInnerInfer[0]).toBe("Overridden system.")
    // Invalid `{}` call `c1` never entered `.aroundTool`, while `BLOCKED`, `BOOM`, `HELLO`, `FINAL` arrived lowercased:
    expect(seenByInnerTool).toEqual(["blocked", "boom", "hello", "final"])
    // `c2` refused via `ctx.refuse(...)` preserved `SentWhole` (`whole: true`), and `c3` encoded port error cleanly:
    const toolMsgs = res.records.flatMap((r) => (r.message?._tag === "ToolResult" ? [r.message] : []))
    const refusedMsg = toolMsgs.find((m) => m.id === "c2")
    const failedPortMsg = toolMsgs.find((m) => m.id === "c3")
    expect(refusedMsg?.whole).toBe(true)
    expect(failedPortMsg?.isFailure).toBe(true)
    expect(String(failedPortMsg?.result)).toContain("port failed cleanly")
    // Short-circuited step 4 appended `Assistant("Short-circuited answer.")` to the journal:
    expect(res.records.some((r) => r.message?._tag === "Assistant" && r.message.text === "Short-circuited answer.")).toBe(true)
  })

  test("step.loadPromptPart persistence journal pairs cleanly in flatMemory, step.subturn branch works on Turn 1, durableReplayStepBackend replays nested subturns and detects content divergence, and customLoop enforces maxSteps/maxSubturns", async () => {
    const parts = promptParts(
      definePromptPart({
        id: "audit-checklist",
        summary: "Security checklist.",
        instructions: "CHECKLIST_BODY: verify auth tokens.",
      }),
      definePromptPart({
        id: "tail-rubric",
        summary: "Tail rubric.",
        instructions: "TAIL_RUBRIC_BODY: cite line numbers.",
      }),
    )

    const branchChild = agent("branch-child")
      .init({ prompts: { system: "Inspect branched history." } })
      .loop(reactLoop({ maxSteps: 2 }))

    let seenLoadedParts: ReadonlyArray<string> = []
    const parentSpec = agent("parent-orchestrator")
      .init({
        prompts: { system: "Coordinate audit.", parts },
      })
      .loop(
        customLoop({ maxSteps: 2, maxSubturns: 1 }, function* (step) {
          yield* step.loadPromptPart(PromptPartId.make("audit-checklist"), "journal")
          yield* step.loadPromptPart(PromptPartId.make("tail-rubric"), "turn-tail")
          const snap = yield* step.readState()
          seenLoadedParts = snap.loadedPromptParts
          const firstPrompt = yield* step.assemblePrompt()
          const first = yield* step.infer(firstPrompt)
          const branched = yield* step.subturn({
            mode: "branch",
            spec: branchChild,
            message: "Verify branch sees parent turn 1.",
          })
          const second = yield* step.infer(
            yield* step.assemblePrompt({ extraTailNote: `branch:${branched.text}` }),
          )
          return yield* step.finish("completed", second.text)
        }),
      )

    // 1. Run on nativeStepBackend + durableReplayStepBackend on Turn 1 (testing branch on Turn 1 + journal promptPart pairing + nested subturn durable replay!)
    const observedPrompts: Array<string> = []
    let crashSecondStepOnce = true
    const checkpointsLayer = inMemoryStepCheckpoints()

    const out = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const checkpoints = Context.get(yield* Layer.build(checkpointsLayer), StepCheckpointStore)
          const firstObs = yield* Ref.make<ReadonlyArray<StepBackendObservedStep>>([])
          const buildStack = (script: ReadonlyArray<StepBackendScriptStep>) => {
            const base = nativeStepBackend.pipe(
              Layer.provideMerge(flatMemory),
              Layer.provideMerge(sessions()),
              Layer.provideMerge(inProcessJournal()),
              Layer.provideMerge(kernel()),
              Layer.provideMerge(
                makeRecordingLanguageModel(script, firstObs, (callNum) => {
                  if (callNum === 3 && crashSecondStepOnce) {
                    crashSecondStepOnce = false
                    return true
                  }
                  return false
                }),
              ),
            )
            return durableReplayStepBackend({ runId: DurableRunId.make("run-nested-subturn") }).pipe(
              Layer.provide(Layer.merge(base, Layer.succeed(StepCheckpointStore, checkpoints))),
            )
          }

          // Attempt 1: parent step 1 succeeds, branch subturn succeeds on Turn 1, parent step 2 crashes!
          const firstAttempt = yield* Effect.result(
            interpretAgent(parentSpec, { message: "Audit Turn 1 root question." }).pipe(
              Effect.provide(
                buildStack([
                  { pieces: ["Parent step 1 ok."] },
                  { pieces: ["Branch reply ok."] },
                  { pieces: ["Unreached."] },
                ]),
              ),
            ),
          )
          observedPrompts.push(...(yield* Ref.get(firstObs)).map((s) => s.promptText))
          expect(firstAttempt._tag).toBe("Failure")

          // Attempt 2: replays parent step 1 AND branch subturn from StepCheckpointStore (0 model calls for steps 1 & subturn!), runs only parent step 2!
          const replayObs = yield* Ref.make<ReadonlyArray<StepBackendObservedStep>>([])
          const replayBase = nativeStepBackend.pipe(
            Layer.provideMerge(flatMemory),
            Layer.provideMerge(sessions()),
            Layer.provideMerge(inProcessJournal()),
            Layer.provideMerge(kernel()),
            Layer.provideMerge(
              makeRecordingLanguageModel([{ pieces: ["Recovered parent step 2!"] }], replayObs),
            ),
          )
          const replayStack = durableReplayStepBackend({ runId: DurableRunId.make("run-nested-subturn") }).pipe(
            Layer.provide(Layer.merge(replayBase, Layer.succeed(StepCheckpointStore, checkpoints))),
          )
          const recovered = yield* interpretAgent(parentSpec, { message: "Audit Turn 1 root question." }).pipe(
            Effect.provide(replayStack),
          )
          const replayCalls = yield* Ref.get(replayObs)
          expect(replayCalls.length).toBe(1)

          // Attempt 3 with altered message of SAME message count -> must fail with ReplayDiverged!
          const diverged = yield* Effect.flip(
            interpretAgent(parentSpec, { message: "Different root question!!" }).pipe(
              Effect.provide(replayStack),
            ),
          )
          expect(diverged.reason).toBe("ReplayDiverged")

          return recovered
        }),
      ),
    )

    expect(out.text).toBe("Recovered parent step 2!")
    expect(seenLoadedParts).toEqual(["audit-checklist", "tail-rubric"])
    // Journal-persisted promptPart instructions were paired (NOT dropped as compacted!) AND branch subturn saw Turn 1 root message:
    expect(observedPrompts[0]).toContain("CHECKLIST_BODY: verify auth tokens.")
    expect(observedPrompts[0]).not.toContain("no longer in this conversation")
    expect(observedPrompts[1]).toContain("Audit Turn 1 root question.")

    // 2. Verify customLoop runtime safety envelope enforces maxSteps and maxSubturns
    const runawaySteps = agent("runaway-steps")
      .init()
      .loop(
        customLoop({ maxSteps: 1 }, function* (step) {
          yield* step.infer(yield* step.assemblePrompt())
          yield* step.infer(yield* step.assemblePrompt())
          return yield* step.finish("completed", "unreachable")
        }),
      )
    const maxStepsErr = await Effect.runPromise(
      Effect.flip(
        interpretAgent(runawaySteps, { message: "Loop." }).pipe(
          Effect.provide(simulatorStepBackend([{ _tag: "Answer", text: "1" }, { _tag: "Answer", text: "2" }])),
        ),
      ),
    )
    expect(maxStepsErr.reason).toBe("ExecutionFailed")
    expect(maxStepsErr.message).toContain("maxSteps (1)")

    const runawaySubturns = agent("runaway-subturns")
      .init()
      .loop(
        customLoop({ maxSteps: 1, maxSubturns: 0 }, function* (step) {
          yield* step.subturn({ mode: "child", spec: branchChild, message: "Forbidden subturn." })
          return yield* step.finish("completed", "unreachable")
        }),
      )
    const maxSubturnsErr = await Effect.runPromise(
      Effect.flip(
        interpretAgent(runawaySubturns, { message: "Subturn." }).pipe(
          Effect.provide(simulatorStepBackend([{ _tag: "Answer", text: "1" }])),
        ),
      ),
    )
    expect(maxSubturnsErr.reason).toBe("ExecutionFailed")
    expect(maxSubturnsErr.message).toContain("maxSubturns (0)")
  })
})
