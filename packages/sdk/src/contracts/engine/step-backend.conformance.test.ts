import { describe, expect, test } from "bun:test"
import { Array as Arr, Context, Effect, ExecutionPlan, Layer, Option, Order, Ref, Result, Schedule, Schema, Stream } from "effect"
import { LanguageModel, Prompt, Tool, Toolkit } from "effect/ai"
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
import { CanvasDoc } from "./testing.port.js"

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

  test("careless checkpoint store that forgets writes fails roundtrip-receipts and clear-run", async () => {
    const forgetful: StepCheckpointStoreSubject = {
      open: Effect.succeed(
        StepCheckpointStore.of({
          loadReceipts: () => Effect.succeed({ inferReceipts: [], toolReceipts: [] }),
          putInferReceipt: () => Effect.void,
          putToolsReceipt: () => Effect.void,
          clearRun: () => Effect.void,
        }),
      ),
    }
    expect(await failedChecks(stepCheckpointStoreConformance(forgetful))).toEqual(["clear-run", "roundtrip-receipts"])
  })

  test("careless checkpoint store that shares one bucket across all runIds fails run-isolation and clear-run", async () => {
    const sharedBucket: StepCheckpointStoreSubject = {
      open: Effect.map(Ref.make({ inferReceipts: [] as any[], toolReceipts: [] as any[] }), (ref) =>
        StepCheckpointStore.of({
          loadReceipts: () => Ref.get(ref),
          putInferReceipt: (_id, r) =>
            Ref.update(ref, (cur) => ({
              ...cur,
              inferReceipts: [...cur.inferReceipts.filter((x) => x.stepSeq !== r.stepSeq), r].toSorted(
                (a, b) => a.stepSeq - b.stepSeq,
              ),
            })),
          putToolsReceipt: (_id, r) =>
            Ref.update(ref, (cur) => ({
              ...cur,
              toolReceipts: [...cur.toolReceipts.filter((x) => x.stepSeq !== r.stepSeq), r].toSorted(
                (a, b) => a.stepSeq - b.stepSeq,
              ),
            })),
          clearRun: () => Ref.set(ref, { inferReceipts: [], toolReceipts: [] }),
        })),
    }
    expect(await failedChecks(stepCheckpointStoreConformance(sharedBucket))).toEqual(["clear-run", "run-isolation"])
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

        const observingBackend = StepBackend.of({
          openTurn: (init) =>
            Effect.map(rawSim.openTurn(init), (turn) => ({
              ...turn,
              inferStep: (inReq) =>
                Effect.tap(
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
                  () => turn.inferStep(inReq),
                ).pipe(Effect.andThen(turn.inferStep(inReq))),
            })),
        })

        // Fix double-call above: run Ref.update BEFORE turn.inferStep once!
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
        void observingBackend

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

  test("Exploration B (stateGraphLoop) and AgentPlan (planSpecTurn) inspect statically and execute cleanly", async () => {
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
})
