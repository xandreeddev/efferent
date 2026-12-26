import { Effect, Layer, Match, Option, Ref } from "effect"
import type { Scope } from "effect"
import type { Tool } from "effect/ai"
import { assistantMessage, SessionId, userMessage } from "@xandreed/core"
import type { StoredDraft, StoredEvent, Usage } from "@xandreed/core"
import { AgentEngineError } from "../../contracts/engine/engine.entity.js"
import { interpretAgent } from "../../contracts/engine/interpret-agent.usecase.js"
import type {
  AgentSpec,
  InferInterceptorEntry,
  PromptTicket,
  StepToolOutcome,
  ToolInterceptorEntry,
} from "../../contracts/engine/step-algebra.entity.js"
import type {
  BackendExecuteToolsInput,
  BackendInferInput,
  BackendInferOutput,
  InterpretAgentInput,
  InterpretedTurnResult,
  StepBackendTurn,
  StepBackendTurnInit,
} from "../../contracts/engine/step-backend.entity.js"
import { StepBackend } from "../../contracts/engine/step-backend.port.js"
import { attachMedia } from "../../contracts/media/media.entity.functions.js"
import { MediaStore } from "../../contracts/media/media.port.js"
import { memoryTurn } from "../../contracts/turn/running-turn.entity.functions.js"
import type { ModelToolCall } from "../../contracts/turn/tool-call.entity.functions.js"
import { contextMessagesWithOptionalMedia } from "./foreign-step-backend.adapter.js"

/**
 * Declarative step rule driving Adapter D (`simulatorStepBackend` and `simulateAgent`) with zero sockets or disk IO.
 *
 * @public
 */
export type SimulationRule =
  | {
    readonly _tag: "CallTools"
    readonly text?: string
    readonly pieces?: ReadonlyArray<string>
    readonly calls: ReadonlyArray<ModelToolCall>
    readonly usage?: Usage
  }
  | {
    readonly _tag: "Answer"
    readonly text: string
    readonly pieces?: ReadonlyArray<string>
    readonly usage?: Usage
  }

/**
 * Immutable step snapshot captured by `simulateAgent` for time-travel inspection and counterfactual forking.
 *
 * @public
 */
export interface SimulationFrame {
  readonly stepSeq: number
  readonly opFingerprint: string
  readonly prompt: PromptTicket
  readonly toolsCallable: boolean
  readonly reply: BackendInferOutput
  readonly recordsAfterInfer: ReadonlyArray<StoredEvent>
}

/**
 * Options passed to `trace.forkAtStep(stepIndex, options)` to rewind an `AgentSpec` to `stepIndex` and branch
 * counterfactually (for example, injecting a tool failure to verify `.aroundTool` rollback logic in `< 0.2ms`).
 *
 * @public
 */
export interface CounterfactualForkOptions {
  /** Inject a simulated tool failure inside `.aroundTool` on `stepIndex` without calling the real tool handler. */
  readonly injectToolFailure?: {
    readonly tool: string
    readonly error: string
  }
  /** Replacement model rules starting after the replayed steps (`stepIndex` or `stepIndex + 1`). */
  readonly nextRules: ReadonlyArray<SimulationRule>
}

/**
 * Full simulation trace returned by `simulateAgent(spec, options)`, including all recorded `SimulationFrame`s and
 * `forkAtStep(k, ...)` for deterministic counterfactual branching.
 *
 * @public
 */
export interface SimulationTrace<State = void, Req = never> {
  readonly result: InterpretedTurnResult<State>
  readonly frames: ReadonlyArray<SimulationFrame>
  /** Rewind to `stepIndex` (1-indexed), optionally inject a counterfactual tool failure, and run `nextRules`. */
  readonly forkAtStep: (
    stepIndex: number,
    options: CounterfactualForkOptions,
  ) => Effect.Effect<InterpretedTurnResult<State>, AgentEngineError, Req>
}

const makeSimulatorLayerWithCapture = (
  rules: ReadonlyArray<SimulationRule>,
  framesRef: Ref.Ref<ReadonlyArray<SimulationFrame>>,
): Layer.Layer<StepBackend> =>
  Layer.effect(
    StepBackend,
    Effect.gen(function* () {
      const layerMedia = yield* Effect.serviceOption(MediaStore)
      const cursorRef = yield* Ref.make(0)
      const sessionsRef = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<StoredEvent>>>(new Map())
      const sessionSeqRef = yield* Ref.make(0)

      return StepBackend.of({
        openTurn: Effect.fn("step_backend.simulator.open")(function* (
          init: StepBackendTurnInit,
        ): Effect.fn.Return<StepBackendTurn, AgentEngineError, Scope.Scope> {
          const callMedia = yield* Effect.serviceOption(MediaStore)
          const activeMedia = Option.orElse(callMedia, () => layerMedia)
          const minted = yield* Ref.updateAndGet(sessionSeqRef, (n) => n + 1)
          const sessionId = Option.getOrElse(init.session, () => SessionId.make(`sim-session-${minted}`))
          const prior = yield* Ref.get(sessionsRef)
          const initial = prior.get(sessionId) ?? []
          const buf = yield* memoryTurn({ initial })

          const sync = <A>(eff: Effect.Effect<A>): Effect.Effect<A> =>
            Effect.tap(eff, () =>
              Effect.flatMap(buf.records, (latest) =>
                Ref.update(sessionsRef, (m) => {
                  const next = new Map(m)
                  next.set(sessionId, latest)
                  return next
                })))

          const firstDraft =
            init.initialDraft !== undefined
              ? Option.getOrElse(init.initialDraft, () => userMessage(init.message))
              : userMessage(init.message)
          const storedUser = yield* sync(buf.append(firstDraft))
          if (init.attachments.length > 0) {
            yield* sync(buf.append(attachMedia(init.attachments, { forSeq: storedUser.seq })))
          }
          for (const extra of init.extraMessages ?? []) {
            yield* sync(buf.append(userMessage(extra)))
          }

          const inferStep = Effect.fn("step_backend.simulator.infer")(function* (
            input: BackendInferInput,
          ): Effect.fn.Return<BackendInferOutput, AgentEngineError> {
            const idx = yield* Ref.getAndUpdate(cursorRef, (n) => n + 1)
            const rule = rules[idx]
            if (rule === undefined) {
              return yield* Effect.fail(
                new AgentEngineError({
                  reason: "ModelFailed",
                  message: `simulator ran out of SimulationRules at step ${idx + 1} (provided ${rules.length})`,
                }),
              )
            }

            const pieces: ReadonlyArray<string> = Match.valueTags(rule, {
              CallTools: (r) => r.pieces ?? (r.text !== undefined && r.text.length > 0 ? [r.text] : []),
              Answer: (r) => r.pieces ?? (r.text.length > 0 ? [r.text] : []),
            })

            yield* Effect.forEach(pieces, (p) => input.onText(p), { concurrency: 1, discard: true })

            const text = Match.valueTags(rule, {
              CallTools: (r) => r.text ?? pieces.join(""),
              Answer: (r) => (r.pieces !== undefined ? pieces.join("") : r.text),
            })
            const calls = Match.valueTags(rule, {
              CallTools: (r) => (input.toolChoice === "none" ? [] : r.calls),
              Answer: () => [],
            })
            const usage = Option.fromNullishOr(rule.usage)

            yield* Effect.forEach(
              calls,
              (c) => input.onToolStart({ id: c.id, name: c.name }),
              { concurrency: 1, discard: true },
            )

            yield* sync(
              buf.append(
                assistantMessage(text, {
                  toolCalls: calls,
                  ...(Option.isSome(usage) ? { usage: usage.value } : {}),
                }),
              ),
            )

            const reply: BackendInferOutput = { text, calls, usage }
            const recordsAfterInfer = yield* buf.records
            yield* Ref.update(framesRef, (prev) => [
              ...prev,
              {
                stepSeq: input.stepSeq,
                opFingerprint: input.opFingerprint,
                prompt: input.prompt,
                toolsCallable: input.toolChoice !== "none",
                reply,
                recordsAfterInfer,
              },
            ])
            return reply
          })

          const executeToolsStep = Effect.fn("step_backend.simulator.execute_tools")(function* ({
            calls,
            concurrency,
            executeOne,
          }: BackendExecuteToolsInput): Effect.fn.Return<ReadonlyArray<StepToolOutcome>, AgentEngineError> {
            const executed = yield* Effect.forEach(calls, executeOne, { concurrency })
            yield* Effect.forEach(
              executed,
              (entry) => sync(buf.append(entry.draft)),
              { concurrency: 1, discard: true },
            )
            return executed.map((entry) => entry.outcome)
          })

          const prepareSubturnSession = Effect.fn("step_backend.simulator.subturn_session")(function* ({
            mode,
          }: {
            readonly mode: "child" | "branch"
            readonly owner: string
          }): Effect.fn.Return<Option.Option<SessionId>, AgentEngineError> {
            const subIdx = yield* Ref.updateAndGet(sessionSeqRef, (n) => n + 1)
            const subId = SessionId.make(`sim-sub-${subIdx}`)
            if (mode === "branch") {
              const currentRecords = yield* buf.records
              yield* Ref.update(sessionsRef, (m) => {
                const next = new Map(m)
                next.set(subId, currentRecords)
                return next
              })
            }
            return Option.some(subId)
          })

          return {
            sessionId: Option.some(sessionId),
            runningTurn: {
              ...buf.running,
              append: (draft: StoredDraft) => sync(buf.running.append(draft)),
            },
            closed: Option.none(),
            providerChargesSpend: false,
            records: buf.records,
            append: (draft: StoredDraft) => sync(buf.append(draft)),
            contextMessages: contextMessagesWithOptionalMedia(buf.records, activeMedia),
            inferStep,
            executeToolsStep,
            drainSteersStep: () => Effect.succeed([]),
            prepareSubturnSession,
          }
        }),
      })
    }),
  )

/**
 * Adapter D (`ADR 0053`): zero-IO deterministic `StepBackend` (`Layer<StepBackend>`) for sub-millisecond unit tests,
 * property-based `fast-check` fuzzing, and conformance verification.
 *
 * @public
 */
export const simulatorStepBackend = (
  rules: ReadonlyArray<SimulationRule>,
): Layer.Layer<StepBackend> =>
  Layer.unwrap(
    Effect.map(Ref.make<ReadonlyArray<SimulationFrame>>([]), (framesRef) =>
      makeSimulatorLayerWithCapture(rules, framesRef)),
  )

const withCounterfactualFailureInjection = <Tools extends Record<string, Tool.Any>, State, Req>(
  spec: AgentSpec<Tools, State, Req>,
  targetStepIndex: number,
  injection: { readonly tool: string; readonly error: string },
): AgentSpec<Tools, State, Req> => ({
  ...spec,
  instantiate: (setupIn) =>
    Effect.map(spec.instantiate(setupIn), (inst) => {
      let observedStep = 0
      const stepTracker: InferInterceptorEntry<unknown, never> = {
        label: Option.some("sim-step-counter"),
        run: function* (_req, next) {
          observedStep += 1
          return yield* next()
        },
      }
      const innermostFault: ToolInterceptorEntry<unknown, never> = {
        label: Option.some("sim-injected-failure"),
        targetNames: Option.some([injection.tool]),
        run: function* (call, next) {
          if (observedStep === targetStepIndex && call.name === injection.tool) {
            return {
              _tag: "Failed",
              callId: call.id,
              name: call.name,
              error: injection.error,
              whole: false,
            } satisfies StepToolOutcome
          }
          return yield* next()
        },
      }
      return {
        ...inst,
        inferInterceptors: [stepTracker, ...inst.inferInterceptors],
        toolInterceptors: [innermostFault, ...inst.toolInterceptors],
      }
    }),
})

/**
 * Run an untouched Tier 1 `AgentSpec` against declarative `SimulationRule`s in zero-IO memory (`< 0.2ms`), returning
 * both its `InterpretedTurnResult<State>` and `forkAtStep(k, ...)` for counterfactual time-travel branching.
 *
 * @public
 */
export const simulateAgent = Effect.fn("agent.simulate")(function* <
  Tools extends Record<string, Tool.Any>,
  State,
  Req,
>(
  spec: AgentSpec<Tools, State, Req>,
  options: InterpretAgentInput & { readonly rules: ReadonlyArray<SimulationRule> },
): Effect.fn.Return<SimulationTrace<State, Req>, AgentEngineError, Req> {
  const framesRef = yield* Ref.make<ReadonlyArray<SimulationFrame>>([])
  const layer = makeSimulatorLayerWithCapture(options.rules, framesRef)
  const result = yield* interpretAgent(spec, options).pipe(Effect.provide(layer))
  const frames = yield* Ref.get(framesRef)

  const forkAtStep = Effect.fn("agent.simulate.fork")(function* (
    stepIndex: number,
    forkOpts: CounterfactualForkOptions,
  ): Effect.fn.Return<InterpretedTurnResult<State>, AgentEngineError, Req> {
    const clampedIndex = Math.max(1, stepIndex)
    const prefixEnd = forkOpts.injectToolFailure !== undefined ? clampedIndex : clampedIndex - 1
    const forkedRules = [...options.rules.slice(0, prefixEnd), ...forkOpts.nextRules]
    const forkFramesRef = yield* Ref.make<ReadonlyArray<SimulationFrame>>([])
    const forkLayer = makeSimulatorLayerWithCapture(forkedRules, forkFramesRef)
    const effectiveSpec =
      forkOpts.injectToolFailure === undefined
        ? spec
        : withCounterfactualFailureInjection(spec, clampedIndex, forkOpts.injectToolFailure)

    return yield* interpretAgent(effectiveSpec, options).pipe(Effect.provide(forkLayer))
  })

  return {
    result,
    frames,
    forkAtStep,
  }
})
