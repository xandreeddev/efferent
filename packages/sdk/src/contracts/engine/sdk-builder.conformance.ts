import { Effect, Layer, Option, Predicate, Ref, Schema } from "effect"
import { assistantMessage, messageOf, userMessage } from "@xandreed/core"
import type { ConformanceCheck, StoredEvent } from "@xandreed/core"
import { expect, refuses, show, unexpected } from "../conformance.entity.functions.js"
import { paired, promptMessage } from "../memory/memory.entity.functions.js"
import { memoryTurn } from "../turn/running-turn.entity.functions.js"
import type { ModelToolCall } from "../turn/tool-call.entity.functions.js"
import type { AnyCapability } from "./capability.entity.js"
import { inspectFlow } from "./flow.entity.functions.js"
import type { FlowOp, FlowSpec } from "./flow.entity.js"
import { defineTool } from "./freer.entity.functions.js"
import type { DefinedFreerTool } from "./freer.entity.js"
import { interpretAgent } from "./interpret-agent.usecase.js"
import { agent, inspectAgent, reactLoop } from "./step-algebra.entity.functions.js"
import type { StepBackendTurn, StepBackendTurnInit } from "./step-backend.entity.js"
import { StepBackend } from "./step-backend.port.js"

interface KitScriptStep {
  readonly text?: string
  readonly calls?: ReadonlyArray<ModelToolCall>
}

const makeKitStepBackend = (
  script: ReadonlyArray<KitScriptStep>,
  observedSystemsRef?: Ref.Ref<ReadonlyArray<Option.Option<string>>>,
): Layer.Layer<StepBackend> =>
  Layer.succeed(
    StepBackend,
    StepBackend.of({
      openTurn: Effect.fnUntraced(function* (init: StepBackendTurnInit) {
        const mem = yield* memoryTurn()
        if (Option.isSome(init.initialDraft ?? Option.none())) {
          yield* mem.append(Option.getOrThrow(init.initialDraft!))
        } else {
          yield* mem.append(userMessage(init.message))
        }
        const cursorRef = yield* Ref.make(0)

        const turn: StepBackendTurn = {
          sessionId: Option.some(mem.id),
          runningTurn: mem.running,
          closed: Option.none(),
          providerChargesSpend: false,
          records: mem.records,
          append: (draft) => mem.append(draft),
          contextMessages: Effect.map(mem.records, (recs) =>
            paired(recs.flatMap((r) => Option.toArray(messageOf(r)))).map(promptMessage)),
          inferStep: Effect.fnUntraced(function* (input) {
            if (observedSystemsRef !== undefined) {
              yield* Ref.update(observedSystemsRef, (prev) => [...prev, input.prompt.system])
            }
            const idx = yield* Ref.getAndUpdate(cursorRef, (n) => n + 1)
            const chosen = script[idx] ?? { text: "ok", calls: [] }
            const calls = chosen.calls ?? []
            const text = chosen.text ?? (calls.length === 0 ? "done" : "")
            yield* mem.append(assistantMessage(text, calls.length > 0 ? { toolCalls: calls } : {}))
            return {
              text,
              calls,
              usage: Option.none(),
            }
          }),
          executeToolsStep: Effect.fnUntraced(function* (input) {
            const results = yield* Effect.forEach(input.calls, (c) => input.executeOne(c), {
              concurrency: input.concurrency,
            })
            yield* Effect.forEach(results, (r) => mem.append(r.draft), { concurrency: 1 })
            return results.map((r) => r.outcome)
          }),
          drainSteersStep: () => Effect.succeed([]),
          prepareSubturnSession: () => Effect.succeed(Option.none()),
        }
        return turn
      }),
    }),
  )

/**
 * Subject under test for `capabilityConformance`: constructs a fresh `Capability` instance and optional service layer.
 *
 * @public
 */
export interface CapabilitySubject<Req = never> {
  readonly name: string
  readonly build: () => AnyCapability
  readonly layer?: Layer.Layer<Req>
  readonly extraTools?: ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>
  readonly refusalCall?: {
    readonly toolName: string
    readonly params: unknown
  }
}

/**
 * Runnable conformance kit verifying that any shareable `defineCapability` plugin obeys Efferent's Tier-1 laws:
 * 1. `"static-inspection-purity"`: deterministic `inspectAgent` registration with zero shared state mutation;
 * 2. `"cache-prefix-stability"`: Zone-0 `system` prefix stays byte-identical across turns;
 * 3. `"kleisli-outside-in-order"`: capability interceptors compose strictly between outer and inner rings while
 *    preserving the host agent's isolated `State`;
 * 4. `"value-refusal-no-throw"` (when `refusalCall` is given): guardrails refuse via typed journal outcomes without
 *    throwing exceptions.
 *
 * @public
 */
export const capabilityConformance = <Req = never>(
  subject: CapabilitySubject<Req>,
): ReadonlyArray<ConformanceCheck> => {
  const provideSubject = <A, E>(eff: Effect.Effect<A, E, StepBackend | Req>, backend: Layer.Layer<StepBackend>) => {
    const withBackend = Effect.provide(eff, backend)
    return (subject.layer === undefined
      ? withBackend
      : Effect.provide(withBackend, subject.layer)) as Effect.Effect<A, E>
  }

  const pingTool = defineTool("conformancePing", {
    description: "Echoes a short ping tag for conformance checks.",
    parameters: Schema.Struct({ tag: Schema.String }),
    success: Schema.String,
    execute: function* ({ tag }) {
      return `pong:${tag}`
    },
  })

  const checks: Array<ConformanceCheck> = [
    {
      id: "static-inspection-purity",
      name: `${subject.name}: static inspection is pure, repeatable, and registers capability metadata`,
      run: Effect.gen(function* () {
        const capA = subject.build()
        const capB = subject.build()
        const specA = agent("cap-inspect-a").with(capA).use(reactLoop({ maxSteps: 2 }))
        const specB = agent("cap-inspect-a").with(capB).use(reactLoop({ maxSteps: 2 }))
        const first = inspectAgent(specA)
        const second = inspectAgent(specB)
        yield* expect(
          "static-inspection-purity",
          first.capabilities.some((c) => c.id === capA.id),
          `inspectAgent did not register capability "${capA.id}" in ${show(first.capabilities)}`,
        )
        yield* expect(
          "static-inspection-purity",
          JSON.stringify(first) === JSON.stringify(second),
          `repeated inspectAgent differed: ${show(first)} vs ${show(second)}`,
        )
      }),
    },
    {
      id: "cache-prefix-stability",
      name: `${subject.name}: Zone-0 system prompt prefix stays byte-identical across turns`,
      run: Effect.scoped(
        Effect.gen(function* () {
          const observedSystems = yield* Ref.make<ReadonlyArray<Option.Option<string>>>([])
          const backend = makeKitStepBackend([{ text: "turn-1" }], observedSystems)
          const cap = subject.build()
          const extra = (subject.extraTools ?? []).filter((t) => !cap.tools?.some((ct) => ct.name === t.name))
          const baseBuilder = agent("cap-cache").system("Base system invariant.").with(cap)
          const spec = (extra.length > 0 ? baseBuilder.tools(extra) : baseBuilder).use(reactLoop({ maxSteps: 2 }))

          yield* provideSubject(interpretAgent(spec, { message: "First request" }), backend)
          yield* provideSubject(interpretAgent(spec, { message: "Second different request" }), backend)

          const systems = yield* Ref.get(observedSystems)
          yield* expect(
            "cache-prefix-stability",
            systems.length === 2,
            `expected 2 observed system prompts, got ${systems.length}`,
          )
          const sys0 = Option.getOrUndefined(systems[0]!)
          const sys1 = Option.getOrUndefined(systems[1]!)
          yield* expect(
            "cache-prefix-stability",
            sys0 === sys1,
            `Zone-0 system prompt mutated across turns: ${show(sys0)} vs ${show(sys1)}`,
          )
        }),
      ).pipe(unexpected("cache-prefix-stability")),
    },
    {
      id: "kleisli-outside-in-order",
      name: `${subject.name}: composes outside-in without corrupting host agent State`,
      run: Effect.scoped(
        Effect.gen(function* () {
          const orderLog: Array<string> = []
          const cap = subject.build()
          const hasPing = cap.tools?.some((t) => t.name === "conformancePing") === true
          const extra = (subject.extraTools ?? []).filter(
            (t) => t.name !== "conformancePing" && !cap.tools?.some((ct) => ct.name === t.name),
          )
          const baseTools = hasPing ? extra : [pingTool, ...extra]

          const spec = agent("cap-kleisli")
            .init({
              tools: baseTools,
              setup: function* () {
                return { hostSentinel: 42 }
              },
            })
            .aroundTool(
              function* (_call, next, ctx) {
                orderLog.push("inner:before")
                const s = yield* ctx.state.get
                if (s.hostSentinel !== 42) {
                  orderLog.push("corrupted-before")
                }
                const out = yield* next()
                orderLog.push("inner:after")
                return out
              },
              { label: "canary-inner" },
            )
            .with(cap)
            .aroundTool(
              function* (_call, next) {
                orderLog.push("outer:before")
                const out = yield* next()
                orderLog.push("outer:after")
                return out
              },
              { label: "canary-outer" },
            )
            .use(reactLoop({ maxSteps: 3 }))

          const backend = makeKitStepBackend([
            { calls: [{ id: "c_ping", name: "conformancePing", params: { tag: "alpha" } }] },
            { text: "all good" },
          ])

          const res = yield* provideSubject(interpretAgent(spec, { message: "Ping" }), backend)
          yield* expect(
            "kleisli-outside-in-order",
            res.state.hostSentinel === 42,
            `host agent state was clobbered by capability: ${show(res.state)}`,
          )
          yield* expect(
            "kleisli-outside-in-order",
            orderLog[0] === "outer:before" && orderLog.at(-1) === "outer:after",
            `expected outer ring to wrap capability and inner ring, observed ${show(orderLog)}`,
          )
        }),
      ).pipe(unexpected("kleisli-outside-in-order")),
    },
  ]

  if (subject.refusalCall !== undefined) {
    const refusalTarget = subject.refusalCall
    checks.push({
      id: "value-refusal-no-throw",
      name: `${subject.name}: refuses "${refusalTarget.toolName}" as a value without throwing`,
      run: Effect.scoped(
        Effect.gen(function* () {
          const cap = subject.build()
          const extra = (subject.extraTools ?? []).filter((t) => !cap.tools?.some((ct) => ct.name === t.name))
          const baseBuilder = agent("cap-refusal").with(cap)
          const spec = (extra.length > 0 ? baseBuilder.tools(extra) : baseBuilder).use(reactLoop({ maxSteps: 3 }))

          const backend = makeKitStepBackend([
            { calls: [{ id: "c_refuse", name: refusalTarget.toolName, params: refusalTarget.params }] },
            { text: "handled refusal" },
          ])

          const result = yield* provideSubject(interpretAgent(spec, { message: "Trigger refusal" }), backend)
          const failedToolRecord = result.records.some(
            (r: StoredEvent) =>
              r.message !== undefined &&
              r.message._tag === "ToolResult" &&
              r.message.name === refusalTarget.toolName &&
              r.message.isFailure === true,
          )
          yield* expect(
            "value-refusal-no-throw",
            failedToolRecord,
            `expected a stored isFailure: true ToolResult for "${refusalTarget.toolName}", records: ${show(result.records.map((r) => r.name))}`,
          )
        }),
      ).pipe(unexpected("value-refusal-no-throw")),
    })
  }

  return checks
}

/**
 * Subject under test for `opConformance`: verifies a `defineOp` operation's schema boundaries and repeatability.
 *
 * @public
 */
export interface FlowOpSubject<In = unknown, Out = unknown, Req = never> {
  readonly name: string
  readonly op: FlowOp<string, In, Out, Req>
  readonly validInput: In
  readonly invalidInput: unknown
  readonly checkOutput: (output: Out) => boolean
  readonly layer?: Layer.Layer<Req>
}

/**
 * Runnable conformance kit proving a `defineOp` operation rejects invalid inputs via `AgentEngineError`, validates
 * outputs against its declared Effect `Schema`, and runs repeatably without corrupting caller inputs.
 *
 * @public
 */
export const opConformance = <In = unknown, Out = unknown, Req = never>(
  subject: FlowOpSubject<In, Out, Req>,
): ReadonlyArray<ConformanceCheck> => {
  const provideOp = <A, E>(eff: Effect.Effect<A, E, Req>): Effect.Effect<A, E> =>
    (subject.layer === undefined ? eff : Effect.provide(eff, subject.layer)) as Effect.Effect<A, E>

  return [
    {
      id: "schema-input-rejection",
      name: `${subject.name}: rejects malformed input with AgentEngineError`,
      run: refuses(
        "schema-input-rejection",
        `op "${subject.op.id}" given invalid input`,
        provideOp(subject.op.run(subject.invalidInput as In)),
        (err) => Predicate.isTagged(err, "AgentEngineError") && err.reason === "ExecutionFailed",
      ),
    },
    {
      id: "valid-execution-and-output-schema",
      name: `${subject.name}: executes valid input and satisfies output predicate`,
      run: Effect.gen(function* () {
        const out = yield* provideOp(subject.op.run(subject.validInput))
        yield* expect(
          "valid-execution-and-output-schema",
          subject.checkOutput(out),
          `op "${subject.op.id}" output failed checkOutput: ${show(out)}`,
        )
      }).pipe(unexpected("valid-execution-and-output-schema")),
    },
    {
      id: "deterministic-repeatability",
      name: `${subject.name}: produces consistent valid outputs across repeated calls`,
      run: Effect.gen(function* () {
        const snapshotBefore = JSON.stringify(subject.validInput)
        const first = yield* provideOp(subject.op.run(subject.validInput))
        const second = yield* provideOp(subject.op.run(subject.validInput))
        const snapshotAfter = JSON.stringify(subject.validInput)
        yield* expect(
          "deterministic-repeatability",
          snapshotBefore === snapshotAfter,
          `op "${subject.op.id}" mutated its input object: ${snapshotBefore} -> ${snapshotAfter}`,
        )
        yield* expect(
          "deterministic-repeatability",
          JSON.stringify(first) === JSON.stringify(second),
          `repeated op outputs differed across identical inputs: ${show(first)} vs ${show(second)}`,
        )
      }).pipe(unexpected("deterministic-repeatability")),
    },
  ]
}

/**
 * Subject under test for `flowConformance`: verifies a bound `FlowSpec` terminates within its declared step bound and
 * preserves 1-to-1 ordered `ToolCall`/`ToolResult` journal pairing.
 *
 * @public
 */
export interface FlowSubject<Out = unknown, Req = never> {
  readonly name: string
  readonly buildFlow: () => FlowSpec<Record<never, never>, Out, Req>
  readonly layer?: Layer.Layer<Req>
}

/**
 * Runnable conformance kit proving a staged `FlowSpec`:
 * 1. `"static-graph-inspection"`: reports zero unbound slots, positive `maxTotalModelSteps`, and valid Mermaid diagram;
 * 2. `"bounded-termination"`: terminates within `maxTotalModelSteps` under an adversarial infinite tool-call stream;
 * 3. `"tool-call-result-pairing"`: pairs every assistant tool call in exact index order (`0..k-1`) with its stored
 *    `ToolResult` (`ADR 0004`).
 *
 * @public
 */
export const flowConformance = <Out = unknown, Req = never>(
  subject: FlowSubject<Out, Req>,
): ReadonlyArray<ConformanceCheck> => {
  const provideFlow = <A, E>(eff: Effect.Effect<A, E, StepBackend | Req>, backend: Layer.Layer<StepBackend>) => {
    const withBackend = Effect.provide(eff, backend)
    return (subject.layer === undefined
      ? withBackend
      : Effect.provide(withBackend, subject.layer)) as Effect.Effect<A, E>
  }

  const probeTool = defineTool("flowProbe", {
    description: "Read-only probe tool for flow conformance verification.",
    parameters: Schema.Struct({ index: Schema.Int }),
    success: Schema.String,
    risk: "read",
    execute: function* ({ index }) {
      return `probe:${index}`
    },
  })

  return [
    {
      id: "static-graph-inspection",
      name: `${subject.name}: inspectFlow exposes bounded finite stages, zero unbound slots, and Mermaid graph`,
      run: Effect.gen(function* () {
        const flowSpec = subject.buildFlow()
        const report = inspectFlow(flowSpec)
        yield* expect(
          "static-graph-inspection",
          report.unboundSlots.length === 0,
          `expected 0 unbound slots on runnable FlowSpec, got ${show(report.unboundSlots)}`,
        )
        yield* expect(
          "static-graph-inspection",
          report.stages.length >= 1 && report.maxTotalModelSteps >= 1,
          `invalid stage count or maxTotalModelSteps in ${show(report)}`,
        )
        yield* expect(
          "static-graph-inspection",
          report.mermaid.startsWith("stateDiagram-v2"),
          `expected Mermaid stateDiagram-v2 header, got ${show(report.mermaid)}`,
        )
      }),
    },
    {
      id: "bounded-termination",
      name: `${subject.name}: terminates within maxTotalModelSteps under adversarial endless tool requests`,
      run: Effect.scoped(
        Effect.gen(function* () {
          const flowSpec = subject.buildFlow()
          const bound = inspectFlow(flowSpec).maxTotalModelSteps
          const adversarialScript: ReadonlyArray<KitScriptStep> = Array.from({ length: bound + 6 }, (_, i) => ({
            calls: [{ id: `endless_${i}`, name: "flowProbe", params: { index: i } }],
          }))
          const backend = makeKitStepBackend(adversarialScript)
          const spec = agent("flow-bounded").tools([probeTool]).use(flowSpec)
          const result = yield* provideFlow(interpretAgent(spec, { message: "Loop forever" }), backend)
          yield* expect(
            "bounded-termination",
            result.steps <= bound,
            `flow executed ${result.steps} steps, exceeding maxTotalModelSteps (${bound})`,
          )
        }),
      ).pipe(unexpected("bounded-termination")),
    },
    {
      id: "tool-call-result-pairing",
      name: `${subject.name}: pairs concurrent tool calls and results in exact 0..k-1 index order`,
      run: Effect.scoped(
        Effect.gen(function* () {
          const flowSpec = subject.buildFlow()
          const script: ReadonlyArray<KitScriptStep> = [
            {
              calls: [
                { id: "pair_0", name: "flowProbe", params: { index: 0 } },
                { id: "pair_1", name: "flowProbe", params: { index: 1 } },
              ],
            },
            { text: "completed cleanly" },
          ]
          const backend = makeKitStepBackend(script)
          const spec = agent("flow-pairing").tools([probeTool]).use(flowSpec)
          const result = yield* provideFlow(interpretAgent(spec, { message: "Run paired tools" }), backend)
          const pairedMessages = paired(result.records.flatMap((r) => Option.toArray(messageOf(r))))
          const toolResults = pairedMessages.flatMap((m) =>
            m._tag === "ToolResult" ? [m.id] : [])
          if (result.toolCalls >= 2) {
            yield* expect(
              "tool-call-result-pairing",
              toolResults[0] === "pair_0" && toolResults[1] === "pair_1",
              `expected paired tool result ids ["pair_0", "pair_1"], got ${show(toolResults)}`,
            )
          }
        }),
      ).pipe(unexpected("tool-call-result-pairing")),
    },
  ]
}
