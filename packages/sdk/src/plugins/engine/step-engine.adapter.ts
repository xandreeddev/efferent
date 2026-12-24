import { Effect, Exit, Layer, Option, Predicate, Ref } from "effect"
import type { Tool } from "effect/ai"
import { SessionId } from "@xandreed/core"
import type { AssistantMessageData, StoredEvent, Usage } from "@xandreed/core"
import type {
  AgentStepDriver,
  DriverStepReply,
  DriverStepRequest,
} from "../../contracts/engine/agent-plan.entity.js"
import { bridgeAgent } from "../../contracts/engine/engine-bridge.usecase.js"
import { checkedLoopOptions, mergeUsage, stepCapNoteText } from "../../contracts/engine/engine.entity.functions.js"
import { AgentEngineError } from "../../contracts/engine/engine.entity.js"
import type {
  AgentDefinition,
  AgentOutcome,
  AgentRunInput,
  AgentRunResult,
  BridgedTool,
  LoopOptions,
  OwnAgentTools,
} from "../../contracts/engine/engine.entity.js"
import { AgentEngine } from "../../contracts/engine/engine.port.js"
import type { ModelToolCall } from "../../contracts/turn/tool-call.entity.functions.js"
import type { PromiseBridgedTool } from "./kernel-engine.adapter.js"

/**
 * Plain-JS/Promise request passed to `promiseStepEngine(generateStep, options)` (`ADR 0053`), ready to forward directly
 * to Vercel AI SDK, OpenAI SDK, Anthropic SDK, LangGraph, or any custom async model client without rewriting Efferent's
 * turn, skill, prompt-part, view, or approval algebra.
 *
 * @public
 */
export interface PromiseStepRequest {
  readonly system: string | undefined
  readonly records: ReadonlyArray<StoredEvent>
  readonly tailNote: string | undefined
  readonly tools: ReadonlyArray<PromiseBridgedTool>
  readonly toolsCallable: boolean
  readonly onText?: (piece: string) => Promise<void>
  readonly onReasoning?: (piece: string) => Promise<void>
}

/**
 * Fold the complete eight-law `AgentEngine` turn algebra (`ADR 0053`) over a single primitive `AgentStepDriver`
 * (`generateStep`): manages multi-turn session history, progressive `skills` unlocking, cache-stable `system` prefixes,
 * auto-matched + on-demand `promptParts`, `CurrentTurn` UI views (`showView`), standing `approve` grants, `aroundTools`
 * middleware, and tool-free `stepCapNote` courtesy summaries automatically.
 *
 * @public
 */
export const engineFromStepDriver = (
  driver: AgentStepDriver,
  options: LoopOptions = {},
): Layer.Layer<AgentEngine> => {
  const loop = checkedLoopOptions(options)
  return Layer.effect(
    AgentEngine,
    Effect.gen(function* () {
      const sessionsState = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<StoredEvent>>>(new Map())
      const counter = yield* Ref.make(0)

      return AgentEngine.of({
        run: Effect.fn("agent_engine.step_driver")(function* <Tools extends Record<string, Tool.Any>>(
          agent: AgentDefinition<Tools> & OwnAgentTools<Tools>,
          input: AgentRunInput<Tools>,
        ) {
          const mintedIdx = yield* Ref.updateAndGet(counter, (n) => n + 1)
          const sessionId = input.session ?? SessionId.make(`step-session-${mintedIdx}`)
          const priorMap = yield* Ref.get(sessionsState)
          const initial = priorMap.get(sessionId) ?? []

          const bridged = yield* bridgeAgent(agent, {
            ...options,
            initial,
            ...(input.around === undefined ? {} : { around: input.around }),
          })

          yield* bridged.appendUser(input.message)
          let text = ""
          let toolCalls = 0
          let usage = Option.none<Usage>()

          const askStep = (toolsCallable: boolean, extraTail?: string): Effect.Effect<DriverStepReply, AgentEngineError> =>
            Effect.gen(function* () {
              const records = yield* bridged.records
              const tools = yield* bridged.offeredTools
              const partsNote = yield* bridged.promptTailNote()
              const dynamicNote = input.note === undefined ? "" : (yield* input.note)
              const combined = [
                Option.getOrElse(partsNote, () => ""),
                dynamicNote,
                ...(extraTail === undefined ? [] : [extraTail]),
              ]
                .filter((s) => s.length > 0)
                .join("\n\n")

              const request: DriverStepRequest = {
                system: bridged.systemPrompt,
                records,
                tailNote: combined.length === 0 ? Option.none() : Option.some(combined),
                tools,
                toolsCallable,
                ...(input.onText === undefined ? {} : { onText: input.onText }),
                ...(input.onReasoning === undefined ? {} : { onReasoning: input.onReasoning }),
                ...(input.onToolStart === undefined ? {} : { onToolStart: input.onToolStart }),
                ...(input.onToolParams === undefined ? {} : { onToolParams: input.onToolParams }),
              }
              return yield* driver.generateStep(request)
            })

          const saveHistory = (events: ReadonlyArray<StoredEvent>) =>
            Ref.update(sessionsState, (prev) => {
              const next = new Map(prev)
              next.set(sessionId, events)
              return next
            })

          for (let step = 1; step <= loop.maxSteps; step += 1) {
            const reply = yield* askStep(true)
            usage = mergeUsage(usage, Option.fromNullishOr(reply.usage))
            if (reply.text.trim().length > 0 || step === 1) {
              text = reply.text
            }
            const askedCalls = reply.toolCalls ?? []
            yield* bridged.appendAssistant(
              reply.text,
              askedCalls,
              reply.usage === undefined ? {} : { usage: reply.usage },
            )
            if (askedCalls.length === 0) {
              const [records, views] = yield* Effect.all([bridged.records, bridged.views], { concurrency: 1 })
              yield* saveHistory(records)
              return {
                outcome: "completed",
                text: reply.text,
                steps: step,
                toolCalls,
                views,
                records,
                session: Option.some(sessionId),
                usage,
              } satisfies AgentRunResult
            }
            for (const call of askedCalls) {
              toolCalls += 1
              yield* bridged.runCall(call)
            }
          }

          let stepsTaken = loop.maxSteps
          if (Option.isSome(loop.stepCapNote)) {
            const closing = yield* Effect.exit(askStep(false, stepCapNoteText(loop.stepCapNote.value)))
            if (Exit.isSuccess(closing)) {
              stepsTaken += 1
              usage = mergeUsage(usage, Option.fromNullishOr(closing.value.usage))
              if (closing.value.text.trim().length > 0) {
                text = closing.value.text
              }
              yield* bridged.appendAssistant(
                closing.value.text,
                [],
                closing.value.usage === undefined ? {} : { usage: closing.value.usage },
              )
            } else {
              yield* Effect.logWarning("an agent's courtesy reply at its step cap failed", closing.cause)
            }
          }

          const [records, views] = yield* Effect.all([bridged.records, bridged.views], { concurrency: 1 })
          yield* saveHistory(records)
          return {
            outcome: "step-cap",
            text,
            steps: stepsTaken,
            toolCalls,
            views,
            records,
            session: Option.some(sessionId),
            usage,
          } satisfies AgentRunResult
        }),
      })
    }),
  )
}

/**
 * Build a complete, conformance-tested `Layer<AgentEngine>` from a single `async` JavaScript/TypeScript step function
 * (`ADR 0053`): external frameworks only implement `generateStep(req)` (~10 lines) while Efferent folds sessions,
 * progressive `skills`, progressive `promptParts`, `CurrentTurn` UI views, `approve` grants, `aroundTools`, and
 * multi-stage `AgentPlan` workflows.
 *
 * @public
 */
export const promiseStepEngine = (
  generateStep: (request: PromiseStepRequest) => Promise<DriverStepReply>,
  options: LoopOptions = {},
): Layer.Layer<AgentEngine> =>
  engineFromStepDriver(
    {
      generateStep: Effect.fn("agent_engine.promise_step")(function* (req: DriverStepRequest) {
        const services = yield* Effect.context<never>()
        const run = Effect.runPromiseWith(services)
        const tools: ReadonlyArray<PromiseBridgedTool> = req.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parametersJsonSchema,
          execute: (params, execOpts) =>
            run(
              tool.execute(params, execOpts?.toolCallId),
              execOpts?.signal === undefined ? undefined : { signal: execOpts.signal },
            ),
        }))
        const promiseReq: PromiseStepRequest = {
          system: Option.getOrUndefined(req.system),
          records: req.records,
          tailNote: Option.getOrUndefined(req.tailNote),
          tools,
          toolsCallable: req.toolsCallable,
          ...(req.onText === undefined ? {} : { onText: (piece: string) => run(req.onText!(piece)) }),
          ...(req.onReasoning === undefined ? {} : { onReasoning: (piece: string) => run(req.onReasoning!(piece)) }),
        }
        const isEngineError = (u: unknown): u is AgentEngineError => Predicate.isTagged(u, "AgentEngineError")
        return yield* Effect.tryPromise({
          try: () => generateStep(promiseReq),
          catch: (cause) =>
            isEngineError(cause)
              ? cause
              : new AgentEngineError({
                reason: "ModelFailed",
                message: Predicate.hasProperty(cause, "message") && Predicate.isString(cause.message)
                  ? cause.message
                  : "the promise step driver failed",
                cause,
              }),
        })
      }),
    },
    options,
  )

/**
 * Whole-turn harness passed to `foreignTurnEngine(runTurn, options)` (`ADR 0053`) when an external agent framework
 * (Vercel AI SDK `ToolLoopAgent` / `generateText({ stopWhen, prepareStep })`, OpenAI Agents `Runner.run`, Anthropic
 * Claude Agent SDK, or LangGraph `createReactAgent`) owns the entire multi-step turn loop, tool scheduling, and stop
 * conditions itself — as opposed to swapping `Layer<LanguageModel>` under `kernelEngine`.
 *
 * @public
 */
export interface ForeignTurnContext {
  readonly sessionId: SessionId
  readonly systemPrompt: string | undefined
  /** Prior stored session records plus the newly appended user message for this turn. */
  readonly history: ReadonlyArray<StoredEvent>
  readonly message: string
  /** Initial transient `[Host note: …]` (auto-matched `promptParts` + `input.note`), or `undefined` when none applies. */
  readonly initialTailNote: string | undefined
  /** `message` combined with `initialTailNote` when present, ready for single-string foreign agent runners. */
  readonly promptWithTailNote: string
  readonly maxSteps: number
  /** Framed `[Host note: …]` courtesy summary guidance when `options.stepCapNote` is configured, else `undefined`. */
  readonly stepCapNote: string | undefined
  /** Complete registry of bridged tools (base, `loadSkill`, skill tools, `loadPromptPart`) wired through `CurrentTurn`. */
  readonly allTools: ReadonlyArray<PromiseBridgedTool>
  /** Tools currently unlocked at this point in the turn (updates dynamically after `loadSkill`). */
  readonly activeTools: () => Promise<ReadonlyArray<PromiseBridgedTool>>
  /** Names of currently unlocked tools (for example Vercel AI SDK `prepareStep: async () => ({ activeTools: await turn.activeToolNames() })`). */
  readonly activeToolNames: () => Promise<ReadonlyArray<string>>
  /** Live journal snapshot inside this turn (reflecting intermediate tool calls and `recordAssistant` writes). */
  readonly records: () => Promise<ReadonlyArray<StoredEvent>>
  /** Recompute the transient progressive `promptParts` + `input.note` tail note before any step inside a foreign loop. */
  readonly tailNote: () => Promise<string | undefined>
  /** Record an intermediate or final assistant step in the turn's journal buffer. */
  readonly recordAssistant: (
    text: string,
    toolCalls?: ReadonlyArray<ModelToolCall>,
    meta?: AssistantMessageData,
  ) => Promise<StoredEvent>
  readonly onText?: (piece: string) => Promise<void>
  readonly onReasoning?: (piece: string) => Promise<void>
}

/**
 * Whole-turn summary returned by an external agent runtime inside `foreignTurnEngine` (`ADR 0053`).
 *
 * @public
 */
export interface ForeignTurnOutput {
  readonly text: string
  readonly outcome?: AgentOutcome
  readonly steps?: number
  readonly usage?: Usage
}

/**
 * Build a `Layer<AgentEngine>` that delegates the **entire multi-step turn loop and tool orchestration** to an external
 * agent runtime (`ADR 0053` — Vercel AI SDK `ToolLoopAgent`, OpenAI Agents `Runner.run`, Claude Agent SDK, LangGraph
 * `StateGraph`), while preserving Efferent's capability-only `AgentDefinition`, Effect DI services, `CurrentTurn` UI
 * views (`showView`), `approve` grants, `aroundTools` middleware, progressive `skills`, progressive `promptParts`, and
 * multi-turn `AgentPlan` composition.
 *
 * @public
 */
export const foreignTurnEngine = (
  runTurn: (turn: ForeignTurnContext) => Promise<ForeignTurnOutput>,
  options: LoopOptions = {},
): Layer.Layer<AgentEngine> => {
  const loop = checkedLoopOptions(options)
  return Layer.effect(
    AgentEngine,
    Effect.gen(function* () {
      const sessionsState = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<StoredEvent>>>(new Map())
      const counter = yield* Ref.make(0)

      return AgentEngine.of({
        run: Effect.fn("agent_engine.foreign_turn")(function* <Tools extends Record<string, Tool.Any>>(
          agent: AgentDefinition<Tools> & OwnAgentTools<Tools>,
          input: AgentRunInput<Tools>,
        ) {
          const mintedIdx = yield* Ref.updateAndGet(counter, (n) => n + 1)
          const sessionId = input.session ?? SessionId.make(`foreign-session-${mintedIdx}`)
          const priorMap = yield* Ref.get(sessionsState)
          const initial = priorMap.get(sessionId) ?? []

          const bridged = yield* bridgeAgent(agent, {
            ...options,
            initial,
            ...(input.around === undefined ? {} : { around: input.around }),
          })

          const services = yield* Effect.context<never>()
          const run = Effect.runPromiseWith(services)

          yield* bridged.appendUser(input.message)
          const history = yield* bridged.records

          let toolCalls = 0
          let recordedAssistantSteps = 0
          let lastRecordedWasFinalAssistant = false

          const wrapTools = (list: ReadonlyArray<BridgedTool>): ReadonlyArray<PromiseBridgedTool> =>
            list.map((tool): PromiseBridgedTool => ({
              name: tool.name,
              description: tool.description,
              parameters: tool.parametersJsonSchema,
              execute: (params, execOpts) => {
                toolCalls += 1
                lastRecordedWasFinalAssistant = false
                return run(
                  tool.execute(params, execOpts?.toolCallId),
                  execOpts?.signal === undefined ? undefined : { signal: execOpts.signal },
                )
              },
            }))

          const computeTail = Effect.gen(function* () {
            const partsNote = yield* bridged.promptTailNote()
            const dynamicNote = input.note === undefined ? "" : (yield* input.note)
            const combined = [Option.getOrElse(partsNote, () => ""), dynamicNote]
              .filter((s) => s.length > 0)
              .join("\n\n")
            return combined.length === 0 ? undefined : combined
          })

          const initialTailNote = yield* computeTail
          const allTools = wrapTools(yield* bridged.allTools)

          const turnContext: ForeignTurnContext = {
            sessionId,
            systemPrompt: Option.getOrUndefined(bridged.systemPrompt),
            history,
            message: input.message,
            initialTailNote,
            promptWithTailNote:
              initialTailNote === undefined ? input.message : `${input.message}\n\n${initialTailNote}`,
            maxSteps: loop.maxSteps,
            stepCapNote: Option.getOrUndefined(Option.map(loop.stepCapNote, stepCapNoteText)),
            allTools,
            activeTools: async () => wrapTools(await run(bridged.offeredTools)),
            activeToolNames: () => run(bridged.activeToolNames),
            records: () => run(bridged.records),
            tailNote: () => run(computeTail),
            recordAssistant: (text, calls = [], meta = {}) => {
              recordedAssistantSteps += 1
              lastRecordedWasFinalAssistant = calls.length === 0
              return run(bridged.appendAssistant(text, calls, meta))
            },
            ...(input.onText === undefined ? {} : { onText: (piece: string) => run(input.onText!(piece)) }),
            ...(input.onReasoning === undefined ? {} : { onReasoning: (piece: string) => run(input.onReasoning!(piece)) }),
          }

          const isEngineError = (u: unknown): u is AgentEngineError => Predicate.isTagged(u, "AgentEngineError")
          const output = yield* Effect.tryPromise({
            try: () => runTurn(turnContext),
            catch: (cause) =>
              isEngineError(cause)
                ? cause
                : new AgentEngineError({
                  reason: "ExecutionFailed",
                  message: Predicate.hasProperty(cause, "message") && Predicate.isString(cause.message)
                    ? cause.message
                    : "the foreign turn engine failed",
                  cause,
                }),
          })

          if (!lastRecordedWasFinalAssistant) {
            yield* bridged.appendAssistant(
              output.text,
              [],
              output.usage === undefined ? {} : { usage: output.usage },
            )
          }

          const [records, views] = yield* Effect.all([bridged.records, bridged.views], { concurrency: 1 })
          yield* Ref.update(sessionsState, (prev) => {
            const next = new Map(prev)
            next.set(sessionId, records)
            return next
          })

          return {
            outcome: output.outcome ?? "completed",
            text: output.text,
            steps: output.steps ?? Math.max(1, recordedAssistantSteps),
            toolCalls,
            views,
            records,
            session: Option.some(sessionId),
            usage: Option.fromNullishOr(output.usage),
          } satisfies AgentRunResult
        }),
      })
    }),
  )
}
