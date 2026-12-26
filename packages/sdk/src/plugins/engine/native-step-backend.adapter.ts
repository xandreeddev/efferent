import { Cause, Effect, Exit, Layer, Match, Option, Predicate, Scope, Stream } from "effect"
import type { ExecutionPlan } from "effect"
import { LanguageModel, Prompt } from "effect/ai"
import type { AiError, Response, Tool } from "effect/ai"
import { assistantMessage, messageOf, Sessions, toolResult, userMessage } from "@xandreed/core"
import type { OpenSession, SessionId, StoredDraft, StoredEvent } from "@xandreed/core"
import { AgentEngineError } from "../../contracts/engine/engine.entity.js"
import type { BoundErasedTool } from "../../contracts/engine/freer.entity.js"
import { LOAD_PROMPT_PART } from "../../contracts/engine/prompt-part.entity.js"
import type {
  DrainedSteer,
  PromptTicket,
  StepToolOutcome,
} from "../../contracts/engine/step-algebra.entity.js"
import type {
  BackendExecuteToolsInput,
  BackendInferInput,
  BackendInferOutput,
  StepBackendTurn,
  StepBackendTurnInit,
} from "../../contracts/engine/step-backend.entity.js"
import { StepBackend } from "../../contracts/engine/step-backend.port.js"
import { attachMedia } from "../../contracts/media/media.entity.functions.js"
import { Memory } from "../../contracts/memory/memory.port.js"
import { takeSteers } from "../../contracts/queue/queue.usecase.js"
import type { ModelAnswerFailed } from "../../contracts/turn/model-answer.entity.js"
import { modelAnswer } from "../../contracts/turn/model-answer.entity.functions.js"
import { planned } from "../../contracts/turn/planned.entity.functions.js"
import { runningTurn } from "../../contracts/turn/running-turn.entity.functions.js"
import { LoadPromptPart } from "./prompt-parts.adapter.js"

const wordsOf = (error: unknown, fallback: string): string =>
  Predicate.hasProperty(error, "message") && Predicate.isString(error.message) && error.message.length > 0
    ? error.message
    : Predicate.hasProperty(error, "description") && Predicate.isString(error.description) && error.description.length > 0
      ? error.description
      : fallback

const mapSessionFailed = (cause: unknown): AgentEngineError =>
  new AgentEngineError({
    reason: "SessionFailed",
    message: wordsOf(cause, "the session could not be opened or written"),
    cause,
  })

const mapMemoryFailed = (cause: unknown): AgentEngineError =>
  new AgentEngineError({
    reason: "MemoryFailed",
    message: wordsOf(cause, "memory failed to project the turn's context"),
    cause,
  })

const mapModelFailed = (cause: unknown): AgentEngineError =>
  new AgentEngineError({
    reason: "ModelFailed",
    message: wordsOf(cause, "the model call failed"),
    cause,
  })

export const unwrapEngineExit = <A>(exit: Exit.Exit<A, unknown>): Exit.Exit<A, unknown> => {
  if (Exit.isSuccess(exit)) return exit
  const errOpt = Cause.findErrorOption(exit.cause)
  if (
    Option.isSome(errOpt) &&
    Predicate.isTagged(errOpt.value, "AgentEngineError") &&
    Predicate.hasProperty(errOpt.value, "cause") &&
    errOpt.value.cause !== undefined
  ) {
    return Exit.fail(errOpt.value.cause)
  }
  return exit
}

export const branchSessionWithOpenTurn = Effect.fnUntraced(function* (
  allSessions: Sessions["Service"],
  open: OpenSession,
  owner: string,
  mapErr: (cause: unknown) => AgentEngineError,
): Effect.fn.Return<SessionId, AgentEngineError> {
  const currentEvents = yield* Effect.mapError(open.journal, mapErr)
  const openTurnDrafts: ReadonlyArray<StoredDraft> = currentEvents
    .filter((event: StoredEvent) => event.turn === open.turn)
    .flatMap((event: StoredEvent): ReadonlyArray<StoredDraft> =>
      Option.match(messageOf(event), {
        onNone: () => [],
        onSome: (msg) => [
          Match.valueTags(msg, {
            User: (m) => userMessage(m.text),
            Assistant: (m) =>
              assistantMessage(m.text, {
                toolCalls: m.toolCalls.map((tc) => ({ id: tc.id, name: tc.name, params: tc.input })),
              }),
            ToolResult: (m) =>
              toolResult(
                { id: m.id, name: m.name },
                m.result,
                m.isFailure,
                m.whole === true ? { whole: true } : {},
              ),
          }),
        ],
      }))

  const branchId: SessionId = yield* allSessions.fork(open.id).pipe(
    Effect.catchTag(
      "SessionRefused",
      (refused): Effect.Effect<SessionId, AgentEngineError> =>
        refused.reason === "NoClosedTurn"
          ? allSessions.create({ owner, parent: open.id }).pipe(Effect.mapError(mapErr))
          : Effect.fail(mapErr(refused)),
    ),
    Effect.mapError((err) => (Predicate.isTagged(err, "AgentEngineError") ? err : mapErr(err))),
  )

  if (openTurnDrafts.length > 0) {
    yield* Effect.scoped(
      Effect.flatMap(allSessions.open(branchId), (seeded) =>
        Effect.forEach(openTurnDrafts, (draft) => seeded.append(draft), { concurrency: 1, discard: true })),
    ).pipe(Effect.mapError(mapErr))
  }

  return branchId
})

const buildEffectivePrompt = (ticket: PromptTicket): Prompt.RawInput => [
  ...(Option.isSome(ticket.system) ? [{ role: "system" as const, content: ticket.system.value }] : []),
  ...ticket.messages,
  ...(ticket.tailNotes.length > 0
    ? [{ role: "user" as const, content: ticket.tailNotes.join("\n\n") }]
    : []),
]

type StreamSelector<StreamR> = (request: {
  readonly prompt: Prompt.Prompt
  readonly toolkit: BackendInferInput["toolkit"]
  readonly toolChoice: "auto" | "none"
}) => Stream.Stream<Response.StreamPart<Record<string, Tool.Any>>, unknown, StreamR>

const makeNativeStepBackend = <StreamR>(
  selectStream: StreamSelector<StreamR>,
): Layer.Layer<StepBackend, never, Sessions | Memory | StreamR> =>
  Layer.effect(
    StepBackend,
    Effect.gen(function* () {
      const env = yield* Effect.context<Sessions | Memory | StreamR>()

      return StepBackend.of({
        openTurn: Effect.fn("step_backend.native.open")(function* (
          init: StepBackendTurnInit,
        ): Effect.fn.Return<StepBackendTurn, AgentEngineError, Scope.Scope> {
          const { allSessions, memory } = yield* Effect.gen(function* () {
            return {
              allSessions: yield* Sessions,
              memory: yield* Memory,
            }
          }).pipe(Effect.provide(env))
          const preOpened = init.openSession ?? Option.none()
          const open = Option.isSome(preOpened)
            ? preOpened.value
            : yield* Effect.gen(function* () {
              const id = Option.isSome(init.session)
                ? init.session.value
                : yield* Effect.mapError(allSessions.create({ owner: init.owner }), mapSessionFailed)
              const sessionScope = yield* Scope.make()
              yield* Effect.addFinalizer((exit) => Scope.close(sessionScope, unwrapEngineExit(exit)))
              return yield* Effect.provideService(
                Effect.mapError(allSessions.open(id), mapSessionFailed),
                Scope.Scope,
                sessionScope,
              )
            })
          const sessionId = open.id

          const firstDraft =
            init.initialDraft !== undefined
              ? Option.getOrElse(init.initialDraft, () => userMessage(init.message))
              : userMessage(init.message)
          const storedUser = yield* Effect.mapError(open.append(firstDraft), mapSessionFailed)
          if (init.attachments.length > 0) {
            yield* Effect.mapError(
              open.append(attachMedia(init.attachments, { forSeq: storedUser.seq })),
              mapSessionFailed,
            )
          }
          for (const extra of init.extraMessages ?? []) {
            yield* Effect.mapError(open.append(userMessage(extra)), mapSessionFailed)
          }

          const inferStep = Effect.fn("step_backend.native.infer")(function* (
            input: BackendInferInput,
          ): Effect.fn.Return<BackendInferOutput, AgentEngineError> {
            const prompt = Prompt.make(buildEffectivePrompt(input.prompt))
            const effectiveToolkit: typeof input.toolkit =
              input.prompt.offeredToolNames.includes(LOAD_PROMPT_PART) &&
              !Object.hasOwn(input.toolkit.tools, LOAD_PROMPT_PART)
                ? {
                  ...input.toolkit,
                  tools: {
                    ...input.toolkit.tools,
                    [LOAD_PROMPT_PART]: LoadPromptPart as BoundErasedTool,
                  },
                }
                : input.toolkit

            const stream = Stream.provideContext(
              selectStream({
                prompt,
                toolkit: effectiveToolkit,
                toolChoice: input.toolChoice,
              }),
              env,
            )

            const answered = yield* modelAnswer(stream, open, {
              onText: input.onText,
              onReasoning: input.onReasoning,
              onToolStart: input.onToolStart,
              onToolParams: input.onToolParams,
            }).pipe(
              Effect.mapError((err) =>
                Predicate.isTagged(err, "SessionRefused") ||
                Predicate.isTagged(err, "JournalStorageError") ||
                Predicate.isTagged(err, "ListenerFailed")
                  ? mapSessionFailed(err)
                  : mapModelFailed(err)),
            )

            return {
              text: answered.text,
              calls: answered.toolCalls,
              usage: answered.usage,
            }
          })

          const executeToolsStep = Effect.fn("step_backend.native.execute_tools")(function* ({
            calls,
            concurrency,
            executeOne,
          }: BackendExecuteToolsInput): Effect.fn.Return<ReadonlyArray<StepToolOutcome>, AgentEngineError> {
            const executed = yield* Effect.forEach(calls, executeOne, { concurrency })
            yield* Effect.forEach(
              executed,
              ({ draft }) => Effect.mapError(open.append(draft), mapSessionFailed),
              { concurrency: 1, discard: true },
            )
            return executed.map((item) => item.outcome)
          })

          const drainSteersStep = Effect.fn("step_backend.native.drain_steers")(function* (): Effect.fn.Return<
            ReadonlyArray<DrainedSteer>,
            AgentEngineError
          > {
            const waiting = yield* Effect.mapError(takeSteers(open), mapSessionFailed)
            return waiting.map(
              (item): DrainedSteer => ({
                queueId: item.id,
                text: item.input.text,
                seq: item.seq,
              }),
            )
          })

          const prepareSubturnSession = Effect.fn("step_backend.native.subturn_session")(function* ({
            mode,
            owner,
          }: {
            readonly mode: "child" | "branch"
            readonly owner: string
          }): Effect.fn.Return<Option.Option<typeof sessionId>, AgentEngineError> {
            if (mode === "child") {
              const childId = yield* Effect.mapError(
                allSessions.create({ owner, parent: sessionId }),
                mapSessionFailed,
              )
              return Option.some(childId)
            }
            const forkedId = yield* branchSessionWithOpenTurn(allSessions, open, owner, mapSessionFailed)
            return Option.some(forkedId)
          })

          return {
            sessionId: Option.some(sessionId),
            runningTurn: runningTurn(open),
            closed: Option.some(open.closed),
            providerChargesSpend: true,
            records: Effect.mapError(open.journal, mapSessionFailed),
            append: (draft: StoredDraft) => Effect.mapError(open.append(draft), mapSessionFailed),
            contextMessages: Effect.mapError(memory.context(open), mapMemoryFailed),
            inferStep,
            executeToolsStep,
            drainSteersStep,
            prepareSubturnSession,
          }
        }),
      })
    }),
  )

/**
 * Adapter A (`ADR 0053`): stock Efferent native `StepBackend` over fenced `Sessions` journals (Postgres, SQLite,
 * directory, in-process, or web-storage), KV-cache-preserving `Memory`, and Effect AI `LanguageModel` streams.
 *
 * @public
 */
export const nativeStepBackend: Layer.Layer<
  StepBackend,
  never,
  Sessions | Memory | LanguageModel.LanguageModel
> = makeNativeStepBackend(({ prompt, toolkit, toolChoice }) =>
  toolChoice === "none"
    ? LanguageModel.streamText({
      prompt,
      toolkit,
      toolChoice: "none",
      disableToolCallResolution: true,
      toolCallValidation: "deferred",
    })
    : LanguageModel.streamText({
      prompt,
      toolkit,
      disableToolCallResolution: true,
      toolCallValidation: "deferred",
    }),
)

/**
 * Variant of Adapter A (`streamStepBackend(transform)`) that transforms every `Infer` call's `LanguageModel.streamText`
 * stream before `modelAnswer` reads it (for example `(stream) => stream.pipe(planned(plan))` or
 * `(stream) => stream.pipe(Stream.withExecutionPlan(plan))`), lifting any unsatisfied stream requirements into the
 * layer's `R` channel.
 *
 * @public
 */
export const streamStepBackend = <StreamE, StreamR>(
  transform: <Tools extends Record<string, Tool.Any>>(
    stream: Stream.Stream<Response.StreamPart<Tools>, AiError.AiError, LanguageModel.LanguageModel>,
  ) => Stream.Stream<Response.StreamPart<Tools>, StreamE, StreamR>,
): Layer.Layer<StepBackend, never, Sessions | Memory | StreamR> =>
  makeNativeStepBackend(({ prompt, toolkit, toolChoice }) => {
    const base =
      toolChoice === "none"
        ? LanguageModel.streamText({
          prompt,
          toolkit,
          toolChoice: "none",
          disableToolCallResolution: true,
          toolCallValidation: "deferred",
        })
        : LanguageModel.streamText({
          prompt,
          toolkit,
          disableToolCallResolution: true,
          toolCallValidation: "deferred",
        })
    return transform(base)
  })

type PlanAcceptingAiError<Input> = [AiError.AiError] extends [Input]
  ? unknown
  : "ExecutionPlan input must accept AiError.AiError"

/**
 * Variant of Adapter A (`plannedStepBackend(plan)`) that runs every `Infer` call's stream through Effect's
 * `ExecutionPlan` via `planned(plan)` (`ADR 0015`, `ADR 0053`): retries or falls back across providers before the first
 * content token arrives, converts mid-stream cuts to `AnswerCut`, and lifts any unsatisfied plan requirements into the
 * layer's `R` channel.
 *
 * @public
 */
export const plannedStepBackend = <Input, Provides, PlanE, PlanR>(
  plan: ExecutionPlan.ExecutionPlan<{
    provides: Provides
    input: Input | ModelAnswerFailed
    error: PlanE
    requirements: PlanR
  }> &
    PlanAcceptingAiError<Input>,
): Layer.Layer<
  StepBackend,
  never,
  Sessions | Memory | Exclude<LanguageModel.LanguageModel, Provides> | PlanR
> =>
  streamStepBackend((stream) =>
    planned(
      plan as ExecutionPlan.ExecutionPlan<{
        provides: Provides
        input: AiError.AiError | ModelAnswerFailed
        error: PlanE
        requirements: PlanR
      }>,
    )(stream))
