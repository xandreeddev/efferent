import { Effect, Layer, Option, Predicate, Ref } from "effect"
import type { Scope } from "effect"
import type { Prompt } from "effect/ai"
import { assistantMessage, SessionId, userMessage } from "@xandreed/core"
import type { StoredDraft, StoredEvent } from "@xandreed/core"
import type { DriverStepReply, DriverStepRequest } from "../../contracts/engine/agent-plan.entity.js"
import { AgentEngineError } from "../../contracts/engine/engine.entity.js"
import type { PromptTicket, StepToolOutcome } from "../../contracts/engine/step-algebra.entity.js"
import type {
  BackendExecuteToolsInput,
  BackendInferInput,
  BackendInferOutput,
  StepBackendTurn,
  StepBackendTurnInit,
} from "../../contracts/engine/step-backend.entity.js"
import { StepBackend } from "../../contracts/engine/step-backend.port.js"
import { attachMedia } from "../../contracts/media/media.entity.functions.js"
import { paired, promptMessage } from "../../contracts/memory/memory.entity.functions.js"
import { memoryTurn } from "../../contracts/turn/running-turn.entity.functions.js"
import type { PromiseBridgedTool } from "./kernel-engine.adapter.js"

const mapForeignStepError = (cause: unknown): AgentEngineError =>
  Predicate.isTagged(cause, "AgentEngineError")
    ? (cause as AgentEngineError)
    : new AgentEngineError({
      reason: "ModelFailed",
      message:
        Predicate.hasProperty(cause, "message") && Predicate.isString(cause.message) && cause.message.length > 0
          ? cause.message
          : "foreign runtime step failed",
      cause,
    })

/**
 * Project stored conversation events into paired Effect AI `Prompt.MessageEncoded` messages for lightweight/foreign
 * backends that run without a `Sessions` + `Memory` database stack.
 */
export const contextMessagesFromRecords = (
  records: ReadonlyArray<StoredEvent>,
): ReadonlyArray<Prompt.MessageEncoded> =>
  paired(records.flatMap((event) => (event.message === undefined ? [] : [event.message]))).map(promptMessage)

/**
 * Request handed to a Promise-based foreign step runtime (`promiseForeignStepBackend`), including an `AbortSignal`
 * automatically aborted when Effect interrupts or times out the turn fiber.
 *
 * @public
 */
export interface PromiseForeignStepRequest {
  readonly system: string | undefined
  readonly messages: ReadonlyArray<Prompt.MessageEncoded>
  readonly records: ReadonlyArray<StoredEvent>
  readonly tailNote: string | undefined
  readonly tools: ReadonlyArray<PromiseBridgedTool>
  readonly toolsCallable: boolean
  readonly signal: AbortSignal
  readonly onText: (delta: string) => Promise<void>
  readonly onReasoning: (delta: string) => Promise<void>
}

/**
 * Effect-native foreign step driver accepted by `foreignStepBackend`.
 *
 * @public
 */
export interface ForeignStepBackendDriver {
  readonly generateStep: (
    request: DriverStepRequest & { readonly prompt: PromptTicket },
  ) => Effect.Effect<DriverStepReply, AgentEngineError>
}

/**
 * Adapter C (`ADR 0053`): pluggable foreign-runtime `StepBackend` (`Layer<StepBackend>`).
 *
 * @public
 */
export const foreignStepBackend = (
  driver: ForeignStepBackendDriver,
): Layer.Layer<StepBackend> =>
  Layer.effect(
    StepBackend,
    Effect.gen(function* () {
      const sessionsRef = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<StoredEvent>>>(new Map())
      const counterRef = yield* Ref.make(0)

      return StepBackend.of({
        openTurn: Effect.fn("step_backend.foreign.open")(function* (
          init: StepBackendTurnInit,
        ): Effect.fn.Return<StepBackendTurn, AgentEngineError, Scope.Scope> {
          const minted = yield* Ref.updateAndGet(counterRef, (n) => n + 1)
          const sessionId = Option.getOrElse(init.session, () => SessionId.make(`foreign-session-${minted}`))
          const priorMap = yield* Ref.get(sessionsRef)
          const initial = priorMap.get(sessionId) ?? []
          const buf = yield* memoryTurn({ initial })

          const syncRecords = <A>(eff: Effect.Effect<A>): Effect.Effect<A> =>
            Effect.tap(eff, () =>
              Effect.flatMap(buf.records, (latest) =>
                Ref.update(sessionsRef, (m) => {
                  const next = new Map(m)
                  next.set(sessionId, latest)
                  return next
                })))

          const storedUser = yield* syncRecords(buf.append(userMessage(init.message)))
          if (init.attachments.length > 0) {
            yield* syncRecords(buf.append(attachMedia(init.attachments, { forSeq: storedUser.seq })))
          }

          const inferStep = Effect.fn("step_backend.foreign.infer")(function* (
            input: BackendInferInput,
          ): Effect.fn.Return<BackendInferOutput, AgentEngineError> {
            const records = yield* buf.records
            const combinedTail = input.prompt.tailNotes.length > 0
              ? Option.some(input.prompt.tailNotes.join("\n\n"))
              : Option.none<string>()

            const reply = yield* driver.generateStep({
              prompt: input.prompt,
              system: input.prompt.system,
              records,
              tailNote: combinedTail,
              tools: input.bridgedTools,
              toolsCallable: input.toolChoice !== "none",
              onText: input.onText,
              onReasoning: input.onReasoning,
              onToolStart: input.onToolStart,
              onToolParams: input.onToolParams,
            })

            const calls = reply.toolCalls ?? []
            const usage = Option.fromNullishOr(reply.usage)
            yield* syncRecords(
              buf.append(
                assistantMessage(reply.text, {
                  toolCalls: calls,
                  ...(Option.isSome(usage) ? { usage: usage.value } : {}),
                }),
              ),
            )

            return {
              text: reply.text,
              calls,
              usage,
            }
          })

          const executeToolsStep = Effect.fn("step_backend.foreign.execute_tools")(function* ({
            calls,
            concurrency,
            executeOne,
          }: BackendExecuteToolsInput): Effect.fn.Return<ReadonlyArray<StepToolOutcome>, AgentEngineError> {
            const executed = yield* Effect.forEach(calls, executeOne, { concurrency })
            yield* Effect.forEach(
              executed,
              (entry) => syncRecords(buf.append(entry.draft)),
              { concurrency: 1, discard: true },
            )
            return executed.map((entry) => entry.outcome)
          })

          const prepareSubturnSession = Effect.fn("step_backend.foreign.subturn_session")(function* ({
            mode,
          }: {
            readonly mode: "child" | "branch"
            readonly owner: string
          }): Effect.fn.Return<Option.Option<SessionId>, AgentEngineError> {
            const subIdx = yield* Ref.updateAndGet(counterRef, (n) => n + 1)
            const subId = SessionId.make(`foreign-sub-${subIdx}`)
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
              append: (draft: StoredDraft) => syncRecords(buf.running.append(draft)),
            },
            closed: Option.none(),
            providerChargesSpend: false,
            records: buf.records,
            append: (draft: StoredDraft) => syncRecords(buf.append(draft)),
            contextMessages: Effect.map(buf.records, contextMessagesFromRecords),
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
 * Promise-ergonomic Adapter C (`promiseForeignStepBackend`): wires an `async (req) => ...` function (such as LangGraph,
 * Vercel AI SDK, OpenAI SDK, or an MCP client) onto Tier 2's Effect Middle Runtime with automatic `AbortSignal`
 * cancellation and `PromiseBridgedTool` conversion.
 *
 * @public
 */
export const promiseForeignStepBackend = (
  generateStep: (request: PromiseForeignStepRequest) => Promise<DriverStepReply>,
): Layer.Layer<StepBackend> =>
  foreignStepBackend({
    generateStep: Effect.fn("step_backend.foreign.promise_step")(function* (req) {
      const services = yield* Effect.context<never>()
      const runPromise = Effect.runPromiseWith(services)

      const promiseTools: ReadonlyArray<PromiseBridgedTool> = req.tools.map(
        (tool): PromiseBridgedTool => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parametersJsonSchema,
          execute: (params, options) =>
            runPromise(
              tool.execute(params, options?.toolCallId),
              options?.signal === undefined ? undefined : { signal: options.signal },
            ),
        }),
      )

      return yield* Effect.tryPromise({
        try: (signal) =>
          generateStep({
            system: Option.getOrUndefined(req.system),
            messages: req.prompt.messages,
            records: req.records,
            tailNote: Option.getOrUndefined(req.tailNote),
            tools: promiseTools,
            toolsCallable: req.toolsCallable,
            signal,
            onText: (delta) => runPromise(req.onText === undefined ? Effect.void : req.onText(delta)),
            onReasoning: (delta) => runPromise(req.onReasoning === undefined ? Effect.void : req.onReasoning(delta)),
          }),
        catch: mapForeignStepError,
      })
    }),
  })
