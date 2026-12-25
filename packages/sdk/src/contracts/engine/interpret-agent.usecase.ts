import { Clock, Context, Effect, Match, Option, Predicate, Ref, Result } from "effect"
import { Tool, Toolkit } from "effect/ai"
import {
  makeScopedModelSpend,
  messageOf,
  ModelSpend,
  toolResult,
  userMessage,
} from "@xandreed/core"
import type { StoredDraft, TurnStop, Usage } from "@xandreed/core"
import { grantsOf } from "../approval/approval.entity.functions.js"
import { estimateContext, estimateTokens, hostNote, messageText } from "../memory/memory.entity.functions.js"
import { QueueId } from "../queue/queue.entity.js"
import { steerable } from "../queue/queue.entity.functions.js"
import { progressEvent } from "../render/render.entity.js"
import { showView, viewsOf } from "../render/render.entity.functions.js"
import { instructionsIn, loadedOf, reloadNote } from "../skill/skill.entity.functions.js"
import { SentWhole } from "../turn/sent-whole.port.js"
import { spendRefusalOf } from "../turn/spend-refusal.entity.functions.js"
import { refusedArguments, runCheckedTool } from "../turn/tool-call.entity.functions.js"
import type { ModelToolCall, ToolExecution } from "../turn/tool-call.entity.functions.js"
import { composeSystemPrompt, mergeUsage } from "./engine.entity.functions.js"
import { AgentEngineError } from "./engine.entity.js"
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
      const res = yield* Effect.result(packet.run(Option.some(turn.runningTurn)))
      if (Result.isFailure(res)) {
        if (Predicate.isTagged(res.failure, "AgentEngineError")) {
          return yield* Effect.fail(res.failure as AgentEngineError)
        }
        return yield* Effect.fail(
          new AgentEngineError({
            reason: "ExecutionFailed",
            message: `interceptor operation ${packet.label} failed`,
            cause: res.failure,
          }),
        )
      }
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
    let current: Effect.Effect<PromptTicket, AgentEngineError> = Effect.succeed(seed)
    for (const entry of interceptors) {
      const nextEffect = current
      current = runMiddlewareGenerator(
        entry.run(seed, () => liftEffectOp("aroundPrompt.next", nextEffect), ctx),
        stateRef,
        turn,
      )
    }
    return current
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
  let current: Effect.Effect<StepInferReply, AgentEngineError> = base(req)
  for (const entry of interceptors) {
    const nextEffect = current
    current = runMiddlewareGenerator(
      entry.run(req, () => liftEffectOp("aroundInfer.next", nextEffect), ctx),
      stateRef,
      turn,
    )
  }
  return current
}

const composeToolChain = <State>(
  interceptors: ReadonlyArray<ToolInterceptorEntry<State, never>>,
  call: { readonly id: string; readonly name: string; readonly params: unknown },
  base: Effect.Effect<StepToolOutcome, AgentEngineError>,
  stateRef: Ref.Ref<State>,
  turn: StepBackendTurn,
): Effect.Effect<StepToolOutcome, AgentEngineError> => {
  const matching = interceptors.filter((entry) =>
    Option.match(entry.targetNames, {
      onNone: () => true,
      onSome: (names) => names.includes(call.name),
    }))
  if (matching.length === 0) return base

  const ctx = makeToolMiddlewareContext<State>(call.id, call.name)
  let current = base
  for (const entry of matching) {
    const nextEffect = current
    current = runMiddlewareGenerator(
      entry.run(call, () => liftEffectOp("aroundTool.next", nextEffect), ctx),
      stateRef,
      turn,
    )
  }
  return current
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
      onSome: (ledger): Effect.Effect<BackendInferOutput, AgentEngineError> =>
        Effect.gen(function* () {
          const sysTokens = Option.match(prompt.system, { onNone: () => 0, onSome: estimateTokens })
          const msgTokens = estimateContext(prompt.messages)
          const tailTokens = prompt.tailNotes.reduce((sum, n) => sum + estimateTokens(n), 0)
          const estimatedInput = Math.max(1, sysTokens + msgTokens + tailTokens)
          const worstCaseUsd = Math.max(0.001, ((estimatedInput + 512) / 1000) * FOREIGN_STEP_USD_PER_1K_TOKENS)

          const holdRes = yield* Effect.result(ledger.reserve({ amount: worstCaseUsd, caps: {} }))
          if (Result.isFailure(holdRes)) {
            return yield* Effect.fail(
              new AgentEngineError({
                reason: "ModelFailed",
                message: holdRes.failure.message,
                cause: holdRes.failure,
              }),
            )
          }
          const hold = holdRes.success
          const outExit = yield* Effect.result(runInfer)
          if (Result.isFailure(outExit)) {
            yield* ledger.release(hold).pipe(
              Effect.ignore({ log: "Warn", message: "failed to release foreign step spend hold" }),
            )
            return yield* Effect.fail(outExit.failure)
          }
          const reply = outExit.success
          const settledUsd = Option.match(reply.usage, {
            onNone: () => Math.min(worstCaseUsd, (estimatedInput / 1000) * FOREIGN_STEP_USD_PER_1K_TOKENS),
            onSome: (u) => {
              const totalTok = u.inputTokens + u.outputTokens
              return Math.max(0.0001, (totalTok / 1000) * FOREIGN_STEP_USD_PER_1K_TOKENS)
            },
          })
          yield* ledger.settle(hold, settledUsd).pipe(
            Effect.ignore({ log: "Warn", message: "failed to settle foreign step spend hold" }),
          )
          return reply
        }),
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
      let toolCallsCounter = 0
      let accumulatedUsage = Option.none<Usage>()

      const emitLifecycle = <K extends AgentLifecycleEventName>(
        event: K,
        payload: AgentLifecycleEvents[K],
      ): Effect.Effect<void> =>
        Effect.forEach(
          spec.observers.filter((obs) => obs.event === event),
          (obs) =>
            Effect.provide(obs.handle(event, payload), ambient).pipe(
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

          const baseExec: Effect.Effect<StepToolOutcome, AgentEngineError> = Effect.map(
            runCheckedTool(kit, call, turn.runningTurn),
            (execution): StepToolOutcome =>
              execution.isFailure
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
                },
          )

          const outcome = yield* composeToolChain(
            instance.toolInterceptors,
            { id: call.id, name: call.name, params: call.params },
            baseExec,
            stateRef,
            turn,
          )

          const draft: StoredDraft = Match.valueTags(outcome, {
            Executed: (o) => toolResult({ id: call.id, name: call.name }, o.output, false, { whole: o.whole }),
            Failed: (o) => toolResult({ id: call.id, name: call.name }, o.error, true, { whole: o.whole }),
            Refused: (o) => toolResult({ id: call.id, name: call.name }, o.message, true, { whole: false }),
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
            tailNotes.push(hostNote(assembleIn.extraTailNote.trim()))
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
          stepCounter += 1
          const thisStep = stepCounter

          const runRawInfer = (effective: StepInferRequest): Effect.Effect<StepInferReply, AgentEngineError> =>
            Effect.gen(function* () {
              const records = yield* turn.records
              const offered = yield* instance.offeredTools(records)
              const toolChoice = effective.toolChoice ?? "auto"
              const schemaToolkit: Toolkit.WithHandler<Record<string, BoundErasedTool>> =
                Option.isSome(promptLoaderTool) &&
                promptLoaderTool.value.tool !== undefined &&
                !Object.hasOwn(offered.toolkit.tools, LOAD_PROMPT_PART)
                  ? {
                    ...offered.toolkit,
                    tools: {
                      ...offered.toolkit.tools,
                      [LOAD_PROMPT_PART]: promptLoaderTool.value.tool as BoundErasedTool,
                    },
                  }
                  : offered.toolkit

              const bridgedTools = toolChoice === "none"
                ? []
                : buildBridgedTools(offered.toolkit, (call) =>
                  Effect.orDie(
                    Effect.flatMap(executeSingleCall(offered.toolkit, thisStep, call), ({ outcome, draft }) =>
                      Effect.map(turn.append(draft), () => ({
                        call,
                        result: Match.valueTags(outcome, {
                          Executed: (o) => o.output,
                          Failed: (o) => o.error,
                          Refused: (o) => o.message,
                        }),
                        isFailure: outcome._tag !== "Executed",
                        whole: outcome._tag === "Refused" ? false : outcome.whole,
                        draft,
                      }))),
                  ))

              const opFingerprint = fingerprintOf([
                `infer:${thisStep}`,
                Option.getOrElse(effective.prompt.system, () => ""),
                effective.prompt.offeredToolNames.join(","),
                toolChoice,
                String(effective.prompt.messages.length),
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

              const reply = res.success
              accumulatedUsage = mergeUsage(accumulatedUsage, reply.usage)
              return {
                text: reply.text,
                calls: reply.calls,
                usage: reply.usage,
                spendRefused: Option.none(),
              } satisfies StepInferReply
            })

          return yield* composeInferChain(
            instance.inferInterceptors,
            inferReq,
            runRawInfer,
            stateRef,
            turn,
          )
        }),

        executeTools: Effect.fnUntraced(function* (calls, options) {
          if (calls.length === 0) return []
          const concurrency = Math.max(1, options.concurrency ?? 1)
          const records = yield* turn.records
          const offered = yield* instance.offeredTools(records)
          const opFingerprint = fingerprintOf([
            `tools:${stepCounter}`,
            ...calls.map((c) => `${c.id}:${c.name}:${JSON.stringify(c.params) ?? ""}`),
          ])

          const outcomes = yield* raceTurnClosed(
            turn,
            turn.executeToolsStep({
              stepSeq: stepCounter,
              opFingerprint,
              calls,
              concurrency,
              executeOne: (call) => executeSingleCall(offered.toolkit, stepCounter, call),
            }),
          )
          toolCallsCounter += calls.length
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
          if (found === undefined) {
            if (persistence === "journal") {
              yield* turn.append(
                toolResult(
                  { id: `load-part-${part}`, name: LOAD_PROMPT_PART },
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
            toolResult(
              { id: `load-part-${found.id}`, name: LOAD_PROMPT_PART },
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

          const subRes = yield* Effect.result(budgetedEffect)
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
            loadedPromptParts: loadedPromptPartsOf(records),
            grants: Array.from(grantsOf(records)),
            settledUsd,
          }
        }),

        recordNote: (packet) =>
          packet.kind === "host-note"
            ? Ref.update(transientNotesRef, (notes) => [...notes, hostNote(packet.text)])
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
          const ran = yield* Effect.result(provided)
          if (Result.isFailure(ran)) {
            if (Predicate.isTagged(ran.failure, "AgentEngineError")) {
              return yield* Effect.fail(ran.failure as AgentEngineError)
            }
            return yield* Effect.fail(
              new AgentEngineError({
                reason: "ExecutionFailed",
                message: `loop operation ${packet.label} failed`,
                cause: ran.failure,
              }),
            )
          }
        } else if (isStepOpPacket<unknown>(packet)) {
          yield* packet.execute(stepInterpreter)
        }
      }

      const finalRecords = yield* turn.records
      const finalState = yield* Ref.get(stateRef)
      const finalOutcome: AgentOutcome = exitValue.outcome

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
