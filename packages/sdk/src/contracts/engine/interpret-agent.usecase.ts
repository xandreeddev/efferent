import { Clock, Context, Effect, Exit, Match, Option, Predicate, Ref, Result, Schema } from "effect"
import { Tool, Toolkit } from "effect/ai"
import {
  assistantMessage,
  makeScopedModelSpend,
  messageOf,
  ModelSpend,
  toolResult,
  userMessage,
} from "@xandreed/core"
import type { StoredDraft, TurnStop, Usage } from "@xandreed/core"
import { grantsOf } from "../approval/approval.entity.functions.js"
import { MediaAttachedData } from "../media/media.entity.js"
import { estimateContext, estimateTokens, messageText } from "../memory/memory.entity.functions.js"
import { QueueId } from "../queue/queue.entity.js"
import { steerable } from "../queue/queue.entity.functions.js"
import { progressEvent } from "../render/render.entity.js"
import { showView, viewsOf } from "../render/render.entity.functions.js"
import { instructionsIn, loadedOf, reloadNote } from "../skill/skill.entity.functions.js"
import { SentWhole } from "../turn/sent-whole.port.js"
import { spendRefusalOf } from "../turn/spend-refusal.entity.functions.js"
import { refusedArguments, runCheckedTool } from "../turn/tool-call.entity.functions.js"
import type { ModelToolCall, ToolExecution } from "../turn/tool-call.entity.functions.js"
import { composeSystemPrompt, mergeUsage, stepCapNoteText } from "./engine.entity.functions.js"
import { AgentEngineError, AgentEngineErrorReason } from "./engine.entity.js"
import type { AgentOutcome, BridgedTool } from "./engine.entity.js"
import { applyStatePacket, freerPortOps, liftEffectOp, makeFreerStateOps } from "./freer.entity.functions.js"
import type { BoundErasedTool, RunEffectPacket, StateOpPacket } from "./freer.entity.js"
import {
  activePromptPartsNote,
  loadedPromptPartsOf,
  noPromptPartNamed,
  promptPartInstructionsIn,
  promptPartsTailNote,
} from "./prompt-part.entity.functions.js"
import { LOAD_PROMPT_PART } from "./prompt-part.entity.js"
import type { PromptPartId } from "./prompt-part.entity.js"
import { makeToolMiddlewareContext } from "./step-algebra.entity.functions.js"
import { PromptTicketId } from "./step-algebra.entity.js"
import type {
  AgentLifecycleEventName,
  AgentLifecycleEvents,
  AgentSpec,
  AnyAgentSpec,
  DrainedSteer,
  InferInterceptorEntry,
  InferMiddlewareContext,
  MiddlewarePacket,
  PromptInterceptorEntry,
  PromptMiddlewareContext,
  PromptTicket,
  StepInferReply,
  StepInferRequest,
  StepOpInterpreter,
  StepOpPacket,
  StepProgramPacket,
  StepToolOutcome,
  SubturnOutcome,
  ToolInterceptorEntry,
  TurnExit,
  TurnStateSnapshot,
} from "./step-algebra.entity.js"
import type {
  BackendInferOutput,
  InterpretAgentInput,
  InterpretedTurnResult,
  StepBackendTurn,
} from "./step-backend.entity.js"
import { StepBackend } from "./step-backend.port.js"

const STOP_WORDS: Record<TurnStop, string> = {
  cancelled: "the turn was cancelled",
  expired: "the turn's claim expired",
  recovered: "the turn was closed by recovery",
  closing: "the session plugin is closing",
}

const FNV_OFFSET = 2166136261
const FNV_PRIME = 16777619

const fingerprintOf = (parts: ReadonlyArray<string>): string => {
  let hash = FNV_OFFSET
  for (const part of parts) {
    for (let i = 0; i < part.length; i += 1) {
      hash ^= part.charCodeAt(i)
      hash = Math.imul(hash, FNV_PRIME)
    }
    hash ^= 31
    hash = Math.imul(hash, FNV_PRIME)
  }
  return `fp_${(hash >>> 0).toString(16).padStart(8, "0")}`
}

const isStatePacket = <State>(value: unknown): value is StateOpPacket<State> =>
  Predicate.isTagged(value, "StateOp") && Predicate.hasProperty(value, "apply")

const isRunEffectPacket = (value: unknown): value is RunEffectPacket<never> =>
  Predicate.isTagged(value, "RunEffect") && Predicate.hasProperty(value, "run")

const isStepOpPacket = <State>(value: unknown): value is StepOpPacket<State, never> =>
  Predicate.isTagged(value, "StepOp") && Predicate.hasProperty(value, "execute")

const isAgentEngineErrorReason = Schema.is(AgentEngineErrorReason)

const asAgentEngineError = (value: unknown): Option.Option<AgentEngineError> => {
  if (
    Predicate.isTagged(value, "AgentEngineError") &&
    Predicate.hasProperty(value, "reason") &&
    isAgentEngineErrorReason(value.reason) &&
    Predicate.hasProperty(value, "message") &&
    Predicate.isString(value.message)
  ) {
    return Option.some(
      new AgentEngineError({
        reason: value.reason,
        message: value.message,
        ...(Predicate.hasProperty(value, "cause") && value.cause !== undefined ? { cause: value.cause } : {}),
      }),
    )
  }
  return Option.none()
}

const mapRunPacketError = (scope: "interceptor" | "loop", label: string) => (cause: unknown): AgentEngineError =>
  Option.getOrElse(
    asAgentEngineError(cause),
    () =>
      new AgentEngineError({
        reason: "ExecutionFailed",
        message: `${scope} operation ${label} failed`,
        cause,
      }),
  )

const runMiddlewareGenerator = Effect.fnUntraced(function* <State, Out>(
  generator: Generator<MiddlewarePacket<State, never>, Out, unknown>,
  stateRef: Ref.Ref<State>,
  turn: StepBackendTurn,
): Effect.fn.Return<Out, AgentEngineError> {
  for (;;) {
    const step = generator.next()
    if (step.done === true) {
      return step.value
    }
    const packet = step.value
    if (isStatePacket<State>(packet)) {
      yield* applyStatePacket(stateRef, packet)
    } else if (isRunEffectPacket(packet)) {
      yield* raceTurnClosed(
        turn,
        Effect.mapError(packet.run(Option.some(turn.runningTurn)), mapRunPacketError("interceptor", packet.label)),
      )
    }
  }
})

const composePromptChain = <State>(
  interceptors: ReadonlyArray<PromptInterceptorEntry<State, never>>,
  base: Effect.Effect<PromptTicket, AgentEngineError>,
  stateRef: Ref.Ref<State>,
  turn: StepBackendTurn,
): Effect.Effect<PromptTicket, AgentEngineError> => {
  const ctx: PromptMiddlewareContext<State> = {
    ...freerPortOps,
    state: makeFreerStateOps<State>(),
  }
  return Effect.flatMap(base, (seed) => {
    if (interceptors.length === 0) return Effect.succeed(seed)
    let current = (incoming: PromptTicket): Effect.Effect<PromptTicket, AgentEngineError> =>
      Effect.succeed(incoming)
    for (const entry of interceptors) {
      const nextStep = current
      current = (incoming) =>
        runMiddlewareGenerator(
          entry.run(incoming, (override) => liftEffectOp("aroundPrompt.next", nextStep(override ?? incoming)), ctx),
          stateRef,
          turn,
        )
    }
    return current(seed)
  })
}

const composeInferChain = <State>(
  interceptors: ReadonlyArray<InferInterceptorEntry<State, never>>,
  req: StepInferRequest,
  base: (effectiveReq: StepInferRequest) => Effect.Effect<StepInferReply, AgentEngineError>,
  stateRef: Ref.Ref<State>,
  turn: StepBackendTurn,
): Effect.Effect<StepInferReply, AgentEngineError> => {
  if (interceptors.length === 0) return base(req)
  const ctx: InferMiddlewareContext<State> = {
    ...freerPortOps,
    state: makeFreerStateOps<State>(),
  }
  let current: (effective: StepInferRequest) => Effect.Effect<StepInferReply, AgentEngineError> = base
  for (const entry of interceptors) {
    const nextStep = current
    current = (incoming) =>
      runMiddlewareGenerator(
        entry.run(incoming, (override) => liftEffectOp("aroundInfer.next", nextStep(override ?? incoming)), ctx),
        stateRef,
        turn,
      )
  }
  return current(req)
}

const composeToolChain = <State>(
  interceptors: ReadonlyArray<ToolInterceptorEntry<State, never>>,
  call: { readonly id: string; readonly name: string; readonly params: unknown },
  base: (effectiveCall: { readonly id: string; readonly name: string; readonly params: unknown }) => Effect.Effect<StepToolOutcome, AgentEngineError>,
  stateRef: Ref.Ref<State>,
  turn: StepBackendTurn,
  toolAnnotations?: Context.Context<never>,
): Effect.Effect<StepToolOutcome, AgentEngineError> => {
  const matching = interceptors.filter((entry) =>
    Option.match(entry.targetNames, {
      onNone: () => true,
      onSome: (names) => names.includes(call.name),
    }))
  if (matching.length === 0) return base(call)

  const ctx = makeToolMiddlewareContext<State>(call.id, call.name, toolAnnotations)
  let current = base
  for (const entry of matching) {
    const nextStep = current
    current = (incoming) =>
      runMiddlewareGenerator(
        entry.run(incoming, (override) => liftEffectOp("aroundTool.next", nextStep(override ?? incoming)), ctx),
        stateRef,
        turn,
      )
  }
  return current(call)
}

const raceTurnClosed = <A>(
  turn: StepBackendTurn,
  effect: Effect.Effect<A, AgentEngineError>,
): Effect.Effect<A, AgentEngineError> =>
  Option.match(turn.closed, {
    onNone: () => effect,
    onSome: (closed) =>
      Effect.raceFirst(
        effect,
        Effect.flatMap(closed, (stop) =>
          Effect.fail(
            new AgentEngineError({
              reason: "SessionFailed",
              message: STOP_WORDS[stop],
            }),
          )),
      ),
  })

const FOREIGN_STEP_USD_PER_1K_TOKENS = 0.003

const withExternalLedgerCharge = (
  turn: StepBackendTurn,
  prompt: PromptTicket,
  runInfer: Effect.Effect<BackendInferOutput, AgentEngineError>,
): Effect.Effect<BackendInferOutput, AgentEngineError> => {
  if (turn.providerChargesSpend) return runInfer
  return Effect.flatMap(Effect.serviceOption(ModelSpend), (ledgerOpt) =>
    Option.match(ledgerOpt, {
      onNone: () => runInfer,
      onSome: (ledger): Effect.Effect<BackendInferOutput, AgentEngineError> => {
        const sysTokens = Option.match(prompt.system, { onNone: () => 0, onSome: estimateTokens })
        const msgTokens = estimateContext(prompt.messages)
        const tailTokens = prompt.tailNotes.reduce((sum, n) => sum + estimateTokens(n), 0)
        const estimatedInput = Math.max(1, sysTokens + msgTokens + tailTokens)
        const worstCaseUsd = Math.max(0.001, ((estimatedInput + 512) / 1000) * FOREIGN_STEP_USD_PER_1K_TOKENS)

        return Effect.acquireUseRelease(
          Effect.mapError(
            ledger.reserve({ amount: worstCaseUsd, caps: {} }),
            (err) =>
              new AgentEngineError({
                reason: "ModelFailed",
                message: err.message,
                cause: err,
              }),
          ),
          () => runInfer,
          (hold, exit) =>
            Exit.match(exit, {
              onFailure: () =>
                ledger.release(hold).pipe(
                  Effect.ignore({ log: "Warn", message: "failed to release foreign step spend hold" }),
                ),
              onSuccess: (reply) => {
                const settledUsd = Option.match(reply.usage, {
                  onNone: () => Math.min(worstCaseUsd, (estimatedInput / 1000) * FOREIGN_STEP_USD_PER_1K_TOKENS),
                  onSome: (u) => {
                    const totalTok = u.inputTokens + u.outputTokens
                    return Math.max(0.0001, (totalTok / 1000) * FOREIGN_STEP_USD_PER_1K_TOKENS)
                  },
                })
                return ledger.settle(hold, settledUsd).pipe(
                  Effect.ignore({ log: "Warn", message: "failed to settle foreign step spend hold" }),
                )
              },
            }),
        )
      },
    }))
}

const isToolSentWhole = (tools: Record<string, Tool.Any>, name: string): boolean => {
  const tool = Object.hasOwn(tools, name) ? tools[name] : undefined
  return tool !== undefined && Context.getOrElse(tool.annotations, SentWhole, () => false)
}

/**
 * Tier 2 Effect 4.0.7 Middle Runtime (`interpretAgent`, `ADR 0053`): natural transformation folding any disconnected
 * Tier 1 `AgentSpec` (`defineTool`, `.init`, `.on`, `.aroundPrompt`, `.aroundInfer`, `.aroundTool`, and `.loop`) over
 * the active Tier 3 `StepBackend` `Layer`.
 *
 * @public
 */
export const interpretAgent = Effect.fn("agent.interpret")(function* <
  Tools extends Record<string, Tool.Any>,
  State,
  Req,
>(
  spec: AgentSpec<Tools, State, Req>,
  input: InterpretAgentInput,
): Effect.fn.Return<InterpretedTurnResult<State>, AgentEngineError, StepBackend | Req> {
  return yield* interpretAnySpec(spec, input) as Effect.Effect<
    InterpretedTurnResult<State>,
    AgentEngineError,
    StepBackend | Req
  >
})

const interpretAnySpec = Effect.fnUntraced(function* <Req>(
  spec: AnyAgentSpec<Req>,
  input: InterpretAgentInput,
): Effect.fn.Return<InterpretedTurnResult<unknown>, AgentEngineError, StepBackend | Req> {
  const backend = yield* StepBackend
  const ambient = yield* Effect.context<Req>()
  const owner = input.owner ?? "agent"
  const attachments = input.attachments ?? []
  if (input.message === undefined && input.draft === undefined) {
    return yield* Effect.fail(
      new AgentEngineError({
        reason: "InvalidDefinition",
        message: "interpretAgent requires either message or draft",
      }),
    )
  }
  if (attachments.length > 0) {
    yield* Schema.decodeUnknownEffect(MediaAttachedData)({ attachments }).pipe(
      Effect.mapError(
        (cause) =>
          new AgentEngineError({
            reason: "InvalidDefinition",
            message: `invalid media attachments: ${cause.message}`,
            cause,
          }),
      ),
    )
  }
  const primaryMessage =
    input.message ??
    (input.draft !== undefined ? Option.match(messageOf(input.draft), { onNone: () => "", onSome: messageText }) : "")

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const turn = yield* backend.openTurn({
        session: Option.fromNullishOr(input.session),
        openSession: Option.fromNullishOr(input.openSession),
        owner,
        message: primaryMessage,
        extraMessages: input.messages ?? [],
        initialDraft: Option.fromNullishOr(input.draft),
        attachments,
      })

      if (Option.isSome(turn.sessionId)) {
        yield* Effect.annotateCurrentSpan({
          "efferent.session.id": turn.sessionId.value,
          "gen_ai.conversation.id": turn.sessionId.value,
        })
      }

      const initialRecords = yield* turn.records
      const instance = yield* Effect.provide(
        spec.instantiate({
          sessionId: turn.sessionId,
          owner,
          request: primaryMessage,
          history: initialRecords,
          attachments,
        }),
        ambient,
      )

      const stateRef = yield* Ref.make<unknown>(instance.initialState)
      const tailLoadedPartsRef = yield* Ref.make<ReadonlyArray<PromptPartId>>([])
      const transientNotesRef = yield* Ref.make<ReadonlyArray<string>>([])

      let stepCounter = 0
      let subturnCounter = 0
      let toolCallsCounter = 0
      let accumulatedUsage = Option.none<Usage>()
      const inlineExecutedIds = new Set<string>()

      const emitLifecycle = <K extends AgentLifecycleEventName>(
        event: K,
        payload: AgentLifecycleEvents[K],
      ): Effect.Effect<void> =>
        Effect.forEach(
          spec.observers.filter((obs) => obs.event === event),
          (obs) =>
            Effect.provide(Effect.suspend(() => obs.handle(event, payload)), ambient).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("agent.observer.failed", cause)),
            ),
          { concurrency: 1, discard: true },
        )

      yield* emitLifecycle("TurnStarted", {
        sessionId: turn.sessionId,
        owner,
        request: primaryMessage,
      })

      const promptLoaderTool = Option.map(spec.promptParts, (src) => src.loaderTool)

      const buildBridgedTools = (
        kit: Toolkit.WithHandler<Record<string, BoundErasedTool>>,
        executeSingle: (call: ModelToolCall) => Effect.Effect<ToolExecution>,
      ): ReadonlyArray<BridgedTool> => {
        let minted = 0
        const list: Array<BridgedTool> = []
        for (const tool of Object.values<Tool.Any>(kit.tools)) {
          list.push({
            name: tool.name,
            description: Tool.getDescription(tool) ?? "",
            parametersJsonSchema: Tool.getJsonSchema(tool),
            execute: (params, callId) => {
              minted += 1
              return executeSingle({
                id: callId ?? `call-${tool.name}-${minted}`,
                name: tool.name,
                params,
              })
            },
          })
        }
        if (Option.isSome(promptLoaderTool) && !Object.hasOwn(kit.tools, LOAD_PROMPT_PART)) {
          const loader = promptLoaderTool.value
          list.push({
            name: loader.name,
            description: loader.description,
            parametersJsonSchema: loader.parametersJsonSchema,
            execute: (params, callId) => {
              minted += 1
              return executeSingle({
                id: callId ?? `call-${loader.name}-${minted}`,
                name: loader.name,
                params,
              })
            },
          })
        }
        return list
      }

      const executeSingleCall = (
        kit: Toolkit.WithHandler<Record<string, BoundErasedTool>>,
        currentStep: number,
        call: ModelToolCall,
      ): Effect.Effect<{ readonly outcome: StepToolOutcome; readonly draft: StoredDraft }, AgentEngineError> =>
        Effect.gen(function* () {
          const startedMs = yield* Clock.currentTimeMillis
          yield* emitLifecycle("ToolStarted", {
            step: currentStep,
            callId: call.id,
            toolName: call.name,
          })

          const argRefusal = refusedArguments(call.name, call.params)
          if (Option.isSome(argRefusal)) {
            const whole = isToolSentWhole(kit.tools, call.name)
            const draft = toolResult({ id: call.id, name: call.name }, argRefusal.value, true, { whole })
            const endedMs = yield* Clock.currentTimeMillis
            yield* emitLifecycle("ToolFinished", {
              step: currentStep,
              callId: call.id,
              toolName: call.name,
              outcome: "Failed",
              durationMs: Math.max(0, endedMs - startedMs),
            })
            return {
              outcome: {
                _tag: "Failed" as const,
                callId: call.id,
                name: call.name,
                error: argRefusal.value,
                whole,
              },
              draft,
            }
          }

          if (
            call.name === LOAD_PROMPT_PART &&
            Option.isSome(promptLoaderTool) &&
            !Object.hasOwn(kit.tools, LOAD_PROMPT_PART)
          ) {
            const execution = yield* promptLoaderTool.value.run(call, turn.runningTurn)
            const outcome: StepToolOutcome = execution.isFailure
              ? {
                _tag: "Failed",
                callId: call.id,
                name: call.name,
                error: execution.result,
                whole: execution.whole,
              }
              : {
                _tag: "Executed",
                callId: call.id,
                name: call.name,
                output: execution.result,
                whole: execution.whole,
              }
            const endedMs = yield* Clock.currentTimeMillis
            yield* emitLifecycle("ToolFinished", {
              step: currentStep,
              callId: call.id,
              toolName: call.name,
              outcome: execution.isFailure ? "Failed" : "Executed",
              durationMs: Math.max(0, endedMs - startedMs),
            })
            return { outcome, draft: execution.draft }
          }

          const whole = isToolSentWhole(kit.tools, call.name)

          if (!Object.hasOwn(kit.tools, call.name)) {
            const execution = yield* runCheckedTool(kit, call, turn.runningTurn)
            const outcome: StepToolOutcome = execution.isFailure
              ? {
                _tag: "Failed",
                callId: call.id,
                name: call.name,
                error: execution.result,
                whole: execution.whole,
              }
              : {
                _tag: "Executed",
                callId: call.id,
                name: call.name,
                output: execution.result,
                whole: execution.whole,
              }
            const endedMs = yield* Clock.currentTimeMillis
            yield* emitLifecycle("ToolFinished", {
              step: currentStep,
              callId: call.id,
              toolName: call.name,
              outcome: outcome._tag,
              durationMs: Math.max(0, endedMs - startedMs),
            })
            return { outcome, draft: execution.draft }
          }

          const knownTool = kit.tools[call.name]!
          const decodedParamsRes = yield* Effect.result(
            Effect.provide(Schema.decodeUnknownEffect(knownTool.parametersSchema)(call.params), ambient),
          )
          if (Result.isFailure(decodedParamsRes)) {
            const execution = yield* runCheckedTool(kit, call, turn.runningTurn)
            const outcome: StepToolOutcome = execution.isFailure
              ? {
                _tag: "Failed",
                callId: call.id,
                name: call.name,
                error: execution.result,
                whole: execution.whole,
              }
              : {
                _tag: "Executed",
                callId: call.id,
                name: call.name,
                output: execution.result,
                whole: execution.whole,
              }
            const endedMs = yield* Clock.currentTimeMillis
            yield* emitLifecycle("ToolFinished", {
              step: currentStep,
              callId: call.id,
              toolName: call.name,
              outcome: outcome._tag,
              durationMs: Math.max(0, endedMs - startedMs),
            })
            return { outcome, draft: execution.draft }
          }

          const decodedParams = decodedParamsRes.success
          const baseExec = (effectiveCall: {
            readonly id: string
            readonly name: string
            readonly params: unknown
          }): Effect.Effect<StepToolOutcome, AgentEngineError> =>
            Effect.gen(function* () {
              const wireParams =
                effectiveCall.params === decodedParams
                  ? call.params
                  : Result.getOrElse(
                    yield* Effect.result(
                      Effect.provide(
                        Schema.encodeUnknownEffect(knownTool.parametersSchema)(effectiveCall.params),
                        ambient,
                      ),
                    ),
                    () => effectiveCall.params,
                  )
              const execution = yield* runCheckedTool(
                kit,
                { id: effectiveCall.id, name: effectiveCall.name, params: wireParams },
                turn.runningTurn,
              )
              return execution.isFailure
                ? {
                  _tag: "Failed",
                  callId: effectiveCall.id,
                  name: effectiveCall.name,
                  error: execution.result,
                  whole: execution.whole,
                }
                : {
                  _tag: "Executed",
                  callId: effectiveCall.id,
                  name: effectiveCall.name,
                  output: execution.result,
                  whole: execution.whole,
                }
            })

          const outcome = yield* composeToolChain(
            instance.toolInterceptors,
            { id: call.id, name: call.name, params: decodedParams },
            baseExec,
            stateRef,
            turn,
            knownTool.annotations,
          )

          const draft: StoredDraft = Match.valueTags(outcome, {
            Executed: (o) => toolResult({ id: call.id, name: call.name }, o.output, false, { whole: o.whole }),
            Failed: (o) => toolResult({ id: call.id, name: call.name }, o.error, true, { whole: o.whole }),
            Refused: (o) => toolResult({ id: call.id, name: call.name }, o.message, true, { whole }),
          })

          const endedMs = yield* Clock.currentTimeMillis
          yield* emitLifecycle("ToolFinished", {
            step: currentStep,
            callId: call.id,
            toolName: call.name,
            outcome: outcome._tag,
            durationMs: Math.max(0, endedMs - startedMs),
          })

          return { outcome, draft }
        })

      let ticketCounter = 0

      const stepInterpreter: StepOpInterpreter<unknown> = {
        assemblePrompt: Effect.fnUntraced(function* (assembleIn) {
          ticketCounter += 1
          const records = yield* turn.records
          const messages = yield* turn.contextMessages
          const offered = yield* instance.offeredTools(records)
          const offeredNames = Option.isSome(promptLoaderTool) && !offered.names.includes(LOAD_PROMPT_PART)
            ? [...offered.names, LOAD_PROMPT_PART]
            : offered.names

          const fixedSystem = composeSystemPrompt({
            system: spec.system,
            skillCatalogue: spec.skillCatalogue,
            promptCatalogue: Option.map(spec.promptParts, (p) => p.catalogue),
          })

          const tailNotes: Array<string> = []

          if (spec.usesSkills) {
            const heldSkills = instructionsIn(messages)
            const loadedSkills = loadedOf(records)
            const knownLoaded = spec.skillIds.length > 0
              ? loadedSkills.filter((id) => spec.skillIds.includes(id))
              : loadedSkills
            const gone = knownLoaded.filter((id) => !heldSkills.includes(id))
            if (gone.length > 0) {
              const note = reloadNote(gone)
              const alreadyInMessages = messages.some(
                (msg) => msg.role === "user" && typeof msg.content === "string" && msg.content === note,
              )
              if (!alreadyInMessages) {
                tailNotes.push(note)
              }
            }
          }

          if (Option.isSome(spec.promptParts)) {
            const autoOrReload = promptPartsTailNote(spec.promptParts.value.parts, records, messages)
            if (Option.isSome(autoOrReload)) {
              tailNotes.push(autoOrReload.value)
            }
            const explicitTailIds = yield* Ref.get(tailLoadedPartsRef)
            if (explicitTailIds.length > 0) {
              const alreadyInCtx = new Set(promptPartInstructionsIn(messages))
              const extraParts = spec.promptParts.value.parts.filter(
                (p) => explicitTailIds.includes(p.id) && !alreadyInCtx.has(p.id),
              )
              if (extraParts.length > 0) {
                tailNotes.push(activePromptPartsNote(extraParts))
              }
            }
          }

          const transientNotes = yield* Ref.get(transientNotesRef)
          for (const note of transientNotes) {
            tailNotes.push(note)
          }
          if (assembleIn.extraTailNote !== undefined && assembleIn.extraTailNote.trim().length > 0) {
            tailNotes.push(stepCapNoteText(assembleIn.extraTailNote.trim()))
          }

          const seed: PromptTicket = {
            ticketId: PromptTicketId.make(`${spec.name}-ticket-${ticketCounter}`),
            step: stepCounter + 1,
            system: fixedSystem,
            messages,
            tailNotes,
            offeredToolNames: offeredNames,
          }

          const finalTicket = yield* composePromptChain(
            instance.promptInterceptors,
            Effect.succeed(seed),
            stateRef,
            turn,
          )

          yield* emitLifecycle("PromptAssembled", {
            step: finalTicket.step,
            system: finalTicket.system,
            tailNotes: finalTicket.tailNotes,
            offeredTools: finalTicket.offeredToolNames,
          })

          return finalTicket
        }),

        infer: Effect.fnUntraced(function* (inferReq) {
          if (spec.topology._tag === "CustomLoopTopology" && stepCounter >= spec.topology.maxSteps) {
            return yield* Effect.fail(
              new AgentEngineError({
                reason: "ExecutionFailed",
                message: `customLoop exceeded declared maxSteps (${spec.topology.maxSteps})`,
              }),
            )
          }
          stepCounter += 1
          const thisStep = stepCounter
          let backendCommitted = false

          const runRawInfer = (effective: StepInferRequest): Effect.Effect<StepInferReply, AgentEngineError> =>
            Effect.gen(function* () {
              const records = yield* turn.records
              const offered = yield* instance.offeredTools(records)
              const toolChoice = effective.toolChoice ?? "auto"
              const allowedTools = new Set(effective.prompt.offeredToolNames)
              const filteredTools: Record<string, BoundErasedTool> = {}
              for (const [toolName, toolDef] of Object.entries(offered.toolkit.tools)) {
                if (allowedTools.size === 0 && offered.names.length === 0 ? false : allowedTools.has(toolName)) {
                  filteredTools[toolName] = toolDef
                }
              }
              if (
                Option.isSome(promptLoaderTool) &&
                promptLoaderTool.value.tool !== undefined &&
                allowedTools.has(LOAD_PROMPT_PART) &&
                !Object.hasOwn(filteredTools, LOAD_PROMPT_PART)
              ) {
                filteredTools[LOAD_PROMPT_PART] = promptLoaderTool.value.tool as BoundErasedTool
              }
              const schemaToolkit: Toolkit.WithHandler<Record<string, BoundErasedTool>> = {
                ...offered.toolkit,
                tools: filteredTools,
              }

              const bridgedTools = toolChoice === "none"
                ? []
                : buildBridgedTools(
                  { ...offered.toolkit, tools: filteredTools },
                  (call) =>
                    Effect.orDie(
                      Effect.flatMap(executeSingleCall(offered.toolkit, thisStep, call), ({ outcome, draft }) =>
                        Effect.gen(function* () {
                          inlineExecutedIds.add(call.id)
                          toolCallsCounter += 1
                          yield* turn.append(assistantMessage("", { toolCalls: [call] }))
                          yield* turn.append(draft)
                          return {
                            call,
                            result: Match.valueTags(outcome, {
                              Executed: (o) => o.output,
                              Failed: (o) => o.error,
                              Refused: (o) => o.message,
                            }),
                            isFailure: outcome._tag !== "Executed",
                            whole: outcome._tag === "Refused" ? isToolSentWhole(offered.toolkit.tools, call.name) : outcome.whole,
                            draft,
                          }
                        })),
                    ),
                ).filter((t) => allowedTools.has(t.name))

              const opFingerprint = fingerprintOf([
                `infer:${thisStep}`,
                Option.getOrElse(effective.prompt.system, () => ""),
                effective.prompt.offeredToolNames.join(","),
                toolChoice,
                ...effective.prompt.messages.map(
                  (m) => `${m.role}:${typeof m.content === "string" ? m.content : JSON.stringify(m.content) ?? ""}`,
                ),
                effective.prompt.tailNotes.join("\n---\n"),
              ])

              const rawCall = withExternalLedgerCharge(
                turn,
                effective.prompt,
                turn.inferStep({
                  stepSeq: thisStep,
                  opFingerprint,
                  prompt: effective.prompt,
                  toolkit: schemaToolkit,
                  bridgedTools,
                  toolChoice,
                  onText: (delta) =>
                    Effect.all(
                      [
                        emitLifecycle("TextDelta", { step: thisStep, delta }),
                        input.onText === undefined ? Effect.void : input.onText(delta),
                      ],
                      { concurrency: 1, discard: true },
                    ),
                  onReasoning: (delta) =>
                    Effect.all(
                      [
                        emitLifecycle("ReasoningDelta", { step: thisStep, delta }),
                        input.onReasoning === undefined ? Effect.void : input.onReasoning(delta),
                      ],
                      { concurrency: 1, discard: true },
                    ),
                  onToolStart: (started) =>
                    input.onToolStart === undefined ? Effect.void : input.onToolStart(started),
                  onToolParams: (piece) =>
                    input.onToolParams === undefined ? Effect.void : input.onToolParams(piece),
                }),
              )

              const raced = raceTurnClosed(turn, rawCall)
              const res = yield* Effect.result(raced)
              if (Result.isFailure(res)) {
                const spendRefusal = spendRefusalOf(res.failure)
                if (effective.onRefusal === "return" && Option.isSome(spendRefusal)) {
                  return {
                    text: "",
                    calls: [],
                    usage: Option.none(),
                    spendRefused: spendRefusal,
                  } satisfies StepInferReply
                }
                return yield* Effect.fail(res.failure)
              }

              backendCommitted = true
              const reply = res.success
              const remainingCalls = reply.calls.filter((c) => !inlineExecutedIds.has(c.id))
              accumulatedUsage = mergeUsage(accumulatedUsage, reply.usage)
              return {
                text: reply.text,
                calls: remainingCalls,
                usage: reply.usage,
                spendRefused: Option.none(),
              } satisfies StepInferReply
            })

          const finalReply = yield* composeInferChain(
            instance.inferInterceptors,
            inferReq,
            runRawInfer,
            stateRef,
            turn,
          )
          if (!backendCommitted && Option.isNone(finalReply.spendRefused)) {
            yield* turn.append(
              assistantMessage(finalReply.text, {
                toolCalls: finalReply.calls,
                ...(Option.isSome(finalReply.usage) ? { usage: finalReply.usage.value } : {}),
              }),
            )
            accumulatedUsage = mergeUsage(accumulatedUsage, finalReply.usage)
          }
          return finalReply
        }),

        executeTools: Effect.fnUntraced(function* (calls, options) {
          const pendingCalls = calls.filter((c) => !inlineExecutedIds.has(c.id))
          if (pendingCalls.length === 0) return []
          const concurrency = Math.max(1, options.concurrency ?? 1)
          const records = yield* turn.records
          const offered = yield* instance.offeredTools(records)
          const opFingerprint = fingerprintOf([
            `tools:${stepCounter}`,
            ...pendingCalls.map((c) => `${c.id}:${c.name}:${JSON.stringify(c.params) ?? ""}`),
          ])

          const outcomes = yield* raceTurnClosed(
            turn,
            turn.executeToolsStep({
              stepSeq: stepCounter,
              opFingerprint,
              calls: pendingCalls,
              concurrency,
              executeOne: (call) => executeSingleCall(offered.toolkit, stepCounter, call),
            }),
          )
          toolCallsCounter += pendingCalls.length
          return outcomes
        }),

        drainSteers: Effect.fnUntraced(function* () {
          const records = yield* turn.records
          const queued = steerable(records) ? yield* turn.drainSteersStep() : []
          if (input.drainSteers === undefined) {
            return queued
          }
          const hostSteers = yield* Effect.mapError(
            input.drainSteers,
            (cause) =>
              new AgentEngineError({
                reason: "ExecutionFailed",
                message: "host drainSteers failed",
                cause,
              }),
          )
          if (hostSteers.length === 0) {
            return queued
          }
          const appended: Array<DrainedSteer> = [...queued]
          let hostIdx = 0
          for (const text of hostSteers) {
            hostIdx += 1
            const stored = yield* turn.append(userMessage(text))
            appended.push({
              queueId: QueueId.make(`host-steer-${stepCounter}-${hostIdx}`),
              text,
              seq: stored.seq,
            })
          }
          return appended
        }),

        emitView: (packet) =>
          packet.kind === "view"
            ? turn.runningTurn.append(showView(packet.id, packet.view)).pipe(Effect.asVoid)
            : turn.runningTurn
              .publish(
                progressEvent,
                packet.total === undefined
                  ? { id: packet.id, done: packet.done }
                  : { id: packet.id, done: packet.done, total: packet.total },
              )
              .pipe(Effect.ignoreCause({ log: "Warn", message: "a step's progress event could not be published" })),

        loadPromptPart: Effect.fnUntraced(function* ({ part, persistence = "turn-tail" }) {
          if (Option.isNone(spec.promptParts)) return false
          const found = spec.promptParts.value.parts.find((p) => p.id === part)
          const callId = `load-part-${stepCounter}-${ticketCounter}-${part}`
          if (found === undefined) {
            if (persistence === "journal") {
              yield* turn.append(
                assistantMessage("", {
                  toolCalls: [{ id: callId, name: LOAD_PROMPT_PART, params: { part } }],
                }),
              )
              yield* turn.append(
                toolResult(
                  { id: callId, name: LOAD_PROMPT_PART },
                  noPromptPartNamed(part, spec.promptParts.value.parts),
                  true,
                  { whole: true },
                ),
              )
            }
            return false
          }
          if (persistence === "turn-tail") {
            yield* Ref.update(tailLoadedPartsRef, (ids) => (ids.includes(found.id) ? ids : [...ids, found.id]))
            return true
          }
          yield* turn.append(
            assistantMessage("", {
              toolCalls: [{ id: callId, name: LOAD_PROMPT_PART, params: { part: found.id } }],
            }),
          )
          yield* turn.append(
            toolResult(
              { id: callId, name: LOAD_PROMPT_PART },
              { part: found.id, instructions: found.instructions },
              false,
              { whole: true },
            ),
          )
          return true
        }),

        subturn: Effect.fnUntraced(function* <SubReq>(subReq: {
          readonly mode: "child" | "branch"
          readonly spec: AnyAgentSpec<SubReq>
          readonly message: string
          readonly budgetUsd?: number
        }): Effect.fn.Return<SubturnOutcome, AgentEngineError, SubReq> {
          if (spec.topology._tag === "CustomLoopTopology" && subturnCounter >= spec.topology.maxSubturns) {
            return yield* Effect.fail(
              new AgentEngineError({
                reason: "ExecutionFailed",
                message: `customLoop exceeded declared maxSubturns (${spec.topology.maxSubturns})`,
              }),
            )
          }
          subturnCounter += 1

          const subSessionOpt = yield* turn.prepareSubturnSession({
            mode: subReq.mode,
            owner,
          })
          const subInput: InterpretAgentInput = {
            message: subReq.message,
            owner,
            ...(Option.isSome(subSessionOpt) ? { session: subSessionOpt.value } : {}),
          }

          const baseSubEffect = Effect.provideService(interpretAnySpec(subReq.spec, subInput), StepBackend, backend)
          let budgetedEffect: Effect.Effect<InterpretedTurnResult<unknown>, AgentEngineError, SubReq> = baseSubEffect
          if (subReq.budgetUsd !== undefined) {
            const ledgerOpt = yield* Effect.serviceOption(ModelSpend)
            if (Option.isSome(ledgerOpt)) {
              const childLedger = yield* makeScopedModelSpend(ledgerOpt.value, { total: subReq.budgetUsd })
              budgetedEffect = Effect.provideService(baseSubEffect, ModelSpend, childLedger)
            }
          }

          const subRes = yield* Effect.result(
            Option.match(turn.closed, {
              onNone: () => budgetedEffect,
              onSome: (closed) =>
                Effect.raceFirst(
                  budgetedEffect,
                  Effect.flatMap(closed, (stop) =>
                    Effect.fail(
                      new AgentEngineError({
                        reason: "SessionFailed",
                        message: STOP_WORDS[stop],
                      }),
                    )),
                ),
            }),
          )
          if (Result.isFailure(subRes)) {
            if (Option.isSome(spendRefusalOf(subRes.failure))) {
              return {
                outcome: "budget-exhausted",
                text: "",
                steps: 0,
                toolCalls: 0,
                session: subSessionOpt,
                views: [],
                usage: Option.none(),
              } satisfies SubturnOutcome
            }
            return yield* Effect.fail(subRes.failure)
          }

          const ok = subRes.success
          accumulatedUsage = mergeUsage(accumulatedUsage, ok.usage)
          return {
            outcome: ok.outcome,
            text: ok.text,
            steps: ok.steps,
            toolCalls: ok.toolCalls,
            session: ok.session,
            views: ok.views,
            usage: ok.usage,
          } satisfies SubturnOutcome
        }),

        readState: Effect.fnUntraced(function* (): Effect.fn.Return<TurnStateSnapshot<unknown>, AgentEngineError> {
          const currentState = yield* Ref.get(stateRef)
          const records = yield* turn.records
          const tailParts = yield* Ref.get(tailLoadedPartsRef)
          const offered = yield* instance.offeredTools(records)
          const ledgerOpt = yield* Effect.serviceOption(ModelSpend)
          const settledUsd: Option.Option<number> = yield* Option.match(ledgerOpt, {
            onNone: () => Effect.succeed(Option.none<number>()),
            onSome: (ledger) =>
              Effect.match(ledger.totals, {
                onFailure: () => Option.none<number>(),
                onSuccess: (totals) => Option.some(totals.settled),
              }),
          })

          return {
            state: currentState,
            stepCount: stepCounter,
            toolCallCount: toolCallsCounter,
            activeTools: offered.names,
            loadedSkills: loadedOf(records),
            loadedPromptParts: Array.from(new Set([...loadedPromptPartsOf(records), ...tailParts])),
            grants: Array.from(grantsOf(records)),
            settledUsd,
          }
        }),

        recordNote: (packet) =>
          packet.kind === "host-note"
            ? Ref.update(transientNotesRef, (notes) => [...notes, stepCapNoteText(packet.text)])
            : turn.append(packet.draft).pipe(Effect.asVoid),

        finish: (outcome, text) =>
          Effect.succeed({
            _tag: "TurnExit" as const,
            outcome,
            text,
          }),
      }

      const programIterator = instance.runTopology()
      let exitValue: TurnExit = { _tag: "TurnExit", outcome: "completed", text: "" }

      for (;;) {
        const next = programIterator.next()
        if (next.done === true) {
          exitValue = next.value
          break
        }
        const packet: StepProgramPacket<unknown, never> = next.value
        if (isStatePacket(packet)) {
          yield* applyStatePacket(stateRef, packet)
        } else if (isRunEffectPacket(packet)) {
          const provided = Effect.provide(packet.run(Option.some(turn.runningTurn)), ambient)
          yield* raceTurnClosed(turn, Effect.mapError(provided, mapRunPacketError("loop", packet.label)))
        } else if (isStepOpPacket<unknown>(packet)) {
          yield* packet.execute(stepInterpreter)
        }
      }

      const finalRecords = yield* turn.records
      const finalState = yield* Ref.get(stateRef)
      const finalOutcome: AgentOutcome = exitValue.outcome

      yield* Effect.annotateCurrentSpan({ "efferent.outcome": finalOutcome })

      yield* emitLifecycle("TurnEnded", {
        sessionId: turn.sessionId,
        outcome: finalOutcome,
        text: exitValue.text,
        steps: stepCounter,
        toolCalls: toolCallsCounter,
        records: finalRecords,
      })

      return {
        outcome: finalOutcome,
        text: exitValue.text,
        steps: stepCounter,
        toolCalls: toolCallsCounter,
        views: viewsOf(finalRecords),
        records: finalRecords,
        session: turn.sessionId,
        usage: accumulatedUsage,
        state: finalState,
      } satisfies InterpretedTurnResult<unknown>
    }),
  )
})
