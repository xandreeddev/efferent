import { Effect, Layer, Option, Predicate, Ref, Schema, Scope } from "effect"
import type { Prompt } from "effect/ai"
import { assistantMessage, SessionId, Sessions, userMessage } from "@xandreed/core"
import type { OpenSession, StoredDraft, StoredEvent } from "@xandreed/core"
import { AgentEngineError, AgentEngineErrorReason } from "../../contracts/engine/engine.entity.js"
import type { DriverStepReply, DriverStepRequest } from "../../contracts/engine/engine.entity.js"
import type { DrainedSteer, PromptTicket, StepToolOutcome } from "../../contracts/engine/step-algebra.entity.js"
import type {
  BackendExecuteToolsInput,
  BackendInferInput,
  BackendInferOutput,
  StepBackendTurn,
  StepBackendTurnInit,
} from "../../contracts/engine/step-backend.entity.js"
import { StepBackend } from "../../contracts/engine/step-backend.port.js"
import { attachMedia } from "../../contracts/media/media.entity.functions.js"
import { MediaStore } from "../../contracts/media/media.port.js"
import { resolveMediaMessages } from "../../contracts/media/media.usecase.js"
import { paired, promptMessage } from "../../contracts/memory/memory.entity.functions.js"
import { Memory } from "../../contracts/memory/memory.port.js"
import { takeSteers } from "../../contracts/queue/queue.usecase.js"
import { memoryTurn, runningTurn } from "../../contracts/turn/running-turn.entity.functions.js"
import type { ToolExecution } from "../../contracts/turn/tool-call.entity.functions.js"
import { branchSessionWithOpenTurn, unwrapEngineExit } from "./native-step-backend.adapter.js"

/**
 * One JSON-Schema tool handed to a Promise-based foreign runtime (`promiseForeignStepBackend`), exposing an `async`
 * `execute` function with optional `AbortSignal` propagation.
 *
 * @public
 */
export interface PromiseBridgedTool {
  readonly name: string
  readonly description: string
  readonly parameters: unknown
  readonly execute: (
    params: unknown,
    options?: { readonly toolCallId?: string; readonly signal?: AbortSignal },
  ) => Promise<ToolExecution>
}

const isAgentEngineErrorReason = Schema.is(AgentEngineErrorReason)

const mapForeignStepError = (cause: unknown): AgentEngineError =>
  Predicate.isTagged(cause, "AgentEngineError") &&
  Predicate.hasProperty(cause, "reason") &&
  isAgentEngineErrorReason(cause.reason) &&
  Predicate.hasProperty(cause, "message") &&
  Predicate.isString(cause.message)
    ? new AgentEngineError({
      reason: cause.reason,
      message: cause.message,
      ...(Predicate.hasProperty(cause, "cause") && cause.cause !== undefined ? { cause: cause.cause } : {}),
    })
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

export const contextMessagesWithOptionalMedia = (
  recordsEffect: Effect.Effect<ReadonlyArray<StoredEvent>, AgentEngineError>,
  mediaOpt: Option.Option<Effect.Success<typeof MediaStore>>,
): Effect.Effect<ReadonlyArray<Prompt.MessageEncoded>, AgentEngineError> =>
  Effect.flatMap(recordsEffect, (events) => {
    const base = contextMessagesFromRecords(events)
    return Option.match(mediaOpt, {
      onNone: () => Effect.succeed(base),
      onSome: (store) => Effect.mapError(resolveMediaMessages(events, base, store), mapForeignMemoryError),
    })
  })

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

const mapForeignSessionError = (cause: unknown): AgentEngineError =>
  new AgentEngineError({
    reason: "SessionFailed",
    message:
      Predicate.hasProperty(cause, "message") && Predicate.isString(cause.message) && cause.message.length > 0
        ? cause.message
        : "foreign session write failed",
    cause,
  })

const mapForeignMemoryError = (cause: unknown): AgentEngineError =>
  new AgentEngineError({
    reason: "MemoryFailed",
    message:
      Predicate.hasProperty(cause, "message") && Predicate.isString(cause.message) && cause.message.length > 0
        ? cause.message
        : "foreign memory context projection failed",
    cause,
  })

/**
 * Adapter C (`ADR 0053`): pluggable foreign-runtime `StepBackend` (`Layer<StepBackend>`).
 * When `Sessions` (and optionally `Memory`) are provided to or present around the turn, writes directly to the shared
 * `Sessions` journal so hosts can swap `nativeStepBackend` and `foreignStepBackend` mid-conversation without losing
 * state; when no `Sessions` store is present, maintains an isolated in-memory `memoryTurn` store per session id.
 *
 * @public
 */
export const foreignStepBackend = (
  driver: ForeignStepBackendDriver,
): Layer.Layer<StepBackend> =>
  Layer.effect(
    StepBackend,
    Effect.gen(function* () {
      const layerSessions = yield* Effect.serviceOption(Sessions)
      const layerMemory = yield* Effect.serviceOption(Memory)
      const layerMedia = yield* Effect.serviceOption(MediaStore)
      const sessionsRef = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<StoredEvent>>>(new Map())
      const counterRef = yield* Ref.make(0)

      return StepBackend.of({
        openTurn: Effect.fn("step_backend.foreign.open")(function* (
          init: StepBackendTurnInit,
        ): Effect.fn.Return<StepBackendTurn, AgentEngineError, Scope.Scope> {
          const callSessions = yield* Effect.serviceOption(Sessions)
          const callMemory = yield* Effect.serviceOption(Memory)
          const callMedia = yield* Effect.serviceOption(MediaStore)
          const activeSessions = Option.orElse(callSessions, () => layerSessions)
          const activeMemory = Option.orElse(callMemory, () => layerMemory)
          const activeMedia = Option.orElse(callMedia, () => layerMedia)

          if (Option.isSome(activeSessions)) {
            const allSessions = activeSessions.value
            const preOpened = init.openSession ?? Option.none<OpenSession>()
            const open: OpenSession = Option.isSome(preOpened)
              ? preOpened.value
              : yield* Effect.gen(function* () {
                const id = Option.isSome(init.session)
                  ? init.session.value
                  : yield* Effect.mapError(allSessions.create({ owner: init.owner }), mapForeignSessionError)
                const sessionScope = yield* Scope.make()
                yield* Effect.addFinalizer((exit) => Scope.close(sessionScope, unwrapEngineExit(exit)))
                return yield* Effect.provideService(
                  Effect.mapError(allSessions.open(id), mapForeignSessionError),
                  Scope.Scope,
                  sessionScope,
                )
              })
            const sessionId = open.id

            const firstDraft =
              init.initialDraft !== undefined
                ? Option.getOrElse(init.initialDraft, () => userMessage(init.message))
                : userMessage(init.message)
            const storedUser = yield* Effect.mapError(open.append(firstDraft), mapForeignSessionError)
            if (init.attachments.length > 0) {
              yield* Effect.mapError(
                open.append(attachMedia(init.attachments, { forSeq: storedUser.seq })),
                mapForeignSessionError,
              )
            }
            for (const extra of init.extraMessages ?? []) {
              yield* Effect.mapError(open.append(userMessage(extra)), mapForeignSessionError)
            }

            const readRecords = Effect.mapError(open.journal, mapForeignSessionError)
            const appendRecord = (draft: StoredDraft) => Effect.mapError(open.append(draft), mapForeignSessionError)

            const inferStep = Effect.fn("step_backend.foreign.infer")(function* (
              input: BackendInferInput,
            ): Effect.fn.Return<BackendInferOutput, AgentEngineError> {
              const records = yield* readRecords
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
              yield* appendRecord(
                assistantMessage(reply.text, {
                  toolCalls: calls,
                  ...(Option.isSome(usage) ? { usage: usage.value } : {}),
                }),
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
                (entry) => appendRecord(entry.draft),
                { concurrency: 1, discard: true },
              )
              return executed.map((entry) => entry.outcome)
            })

            const drainSteersStep = Effect.fn("step_backend.foreign.drain_steers")(function* (): Effect.fn.Return<
              ReadonlyArray<DrainedSteer>,
              AgentEngineError
            > {
              const waiting = yield* Effect.mapError(takeSteers(open), mapForeignSessionError)
              return waiting.map(
                (item): DrainedSteer => ({
                  queueId: item.id,
                  text: item.input.text,
                  seq: item.seq,
                }),
              )
            })

            const prepareSubturnSession = Effect.fn("step_backend.foreign.subturn_session")(function* ({
              mode,
              owner,
            }: {
              readonly mode: "child" | "branch"
              readonly owner: string
            }): Effect.fn.Return<Option.Option<SessionId>, AgentEngineError> {
              if (mode === "child") {
                const childId = yield* Effect.mapError(
                  allSessions.create({ owner, parent: sessionId }),
                  mapForeignSessionError,
                )
                return Option.some(childId)
              }
              const forkedId = yield* branchSessionWithOpenTurn(allSessions, open, owner, mapForeignSessionError)
              return Option.some(forkedId)
            })

            return {
              sessionId: Option.some(sessionId),
              runningTurn: runningTurn(open),
              closed: Option.some(open.closed),
              providerChargesSpend: false,
              records: readRecords,
              append: appendRecord,
              contextMessages: Option.match(activeMemory, {
                onNone: () => contextMessagesWithOptionalMedia(readRecords, activeMedia),
                onSome: (mem) => Effect.mapError(mem.context(open), mapForeignMemoryError),
              }),
              inferStep,
              executeToolsStep,
              drainSteersStep,
              prepareSubturnSession,
            }
          }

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

          const firstDraft =
            init.initialDraft !== undefined
              ? Option.getOrElse(init.initialDraft, () => userMessage(init.message))
              : userMessage(init.message)
          const storedUser = yield* syncRecords(buf.append(firstDraft))
          if (init.attachments.length > 0) {
            yield* syncRecords(buf.append(attachMedia(init.attachments, { forSeq: storedUser.seq })))
          }
          for (const extra of init.extraMessages ?? []) {
            yield* syncRecords(buf.append(userMessage(extra)))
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

      return yield* Effect.tryPromise({
        try: (signal) => {
          const promiseTools: ReadonlyArray<PromiseBridgedTool> = req.tools.map(
            (tool): PromiseBridgedTool => ({
              name: tool.name,
              description: tool.description,
              parameters: tool.parametersJsonSchema,
              execute: (params, options) =>
                runPromise(tool.execute(params, options?.toolCallId), {
                  signal: options?.signal === undefined ? signal : AbortSignal.any([signal, options.signal]),
                }),
            }),
          )

          return generateStep({
            system: Option.getOrUndefined(req.system),
            messages: req.prompt.messages,
            records: req.records,
            tailNote: Option.getOrUndefined(req.tailNote),
            tools: promiseTools,
            toolsCallable: req.toolsCallable,
            signal,
            onText: (delta) => runPromise(req.onText === undefined ? Effect.void : req.onText(delta), { signal }),
            onReasoning: (delta) =>
              runPromise(req.onReasoning === undefined ? Effect.void : req.onReasoning(delta), { signal }),
          })
        },
        catch: mapForeignStepError,
      })
    }),
  })
