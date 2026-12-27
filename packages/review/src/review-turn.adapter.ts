import { Array as Arr, Cause, Effect, Exit, Layer, Match, Option, Order, Predicate, Ref, Result, Scope, Stream } from "effect"
import { AiError, LanguageModel, Prompt, Tool, Toolkit } from "effect/ai"
import type { Response } from "effect/ai"
import { JournalStorage, kernel, ModelSpend, ModelSpendExceeded, Sessions, userMessage } from "@xandreed/core"
import type { OpenSession, SessionId, SpendHold } from "@xandreed/core"
import {
  AgentEngineError,
  clipTo,
  defineTool,
  flatMemory,
  freerToolkit,
  interpretAgent,
  Memory,
  modelAnswer,
  recoverTurns,
  retryable,
  runningTurn,
  sessions,
  spendRefusalOf,
  StepBackend,
  withCap,
} from "@xandreed/sdk"
import type {
  BackendExecuteToolsInput,
  BackendInferInput,
  BackendInferOutput,
  DefinedFreerTool,
  FreerToolsMap,
  FreerToolsReq,
  OwnTools,
  StepBackendTurn,
  StepBackendTurnInit,
  ToolNeeds,
} from "@xandreed/sdk"
import { directoryJournal, isSpendRefusal } from "@xandreed/sdk/node"
import type { Checkout } from "./checkout.port.js"
import { CurrentReviewed } from "./current-reviewed.port.js"
import { Findings } from "./findings.port.js"
import { makeFinderFlow, makeVerifierFlow, reviewSdk, reviewTurnGuards } from "./review-sdk.adapter.js"
import {
  freerReviewTools,
  ListFiles,
  ReadDiff,
  ReadLines,
  ReportFinding,
  reviewToolHandlers,
  reviewTools,
  SearchCode,
  Verdict,
} from "./review-tools.adapter.js"
import { LIST_FILES, READ_DIFF, READ_LINES, REPORT_FINDING, SEARCH_CODE, VERDICT } from "./review-tools.entity.js"
import type { Reviewed } from "./review-tools.entity.js"
import { ReviewTurnControl } from "./review-turn-control.port.js"
import type { ReviewClosingState, ReviewStepMeta } from "./review-turn-control.port.js"
import { TurnEnded, TurnJournalFailed } from "./review-turn.entity.js"
import type { CallUsage, TurnLimits, TurnResult } from "./review-turn.entity.js"
import { thoughtsOf, withThoughts } from "./review-turn.entity.functions.js"
import type { Thought } from "./review-turn.entity.functions.js"
import { ReviewTurns } from "./review-turn.port.js"
import type { HostToolsOffered, TurnInput } from "./review-turn.port.js"
import { stageSpend } from "./stage-spend.adapter.js"

/** The owner a turn's session is created under in its journal. */
export const TURN_OWNER = "efferent-review"

/** What a failure says, in its own words when it has them. */
const wordsOf = (error: unknown, otherwise: string): string =>
  Predicate.hasProperty(error, "message") && Predicate.isString(error.message) && error.message.length > 0 ? error.message : otherwise

/** A failure of the turn's journal (opening, recovering, reading or writing it) as the turn's own failure. */
const kept = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, TurnJournalFailed, R> =>
  Effect.mapError(effect, (cause) => new TurnJournalFailed({ message: wordsOf(cause, "the journal failed"), cause }))

const asSessionEngineError = (failed: TurnJournalFailed): AgentEngineError =>
  new AgentEngineError({
    reason: "SessionFailed",
    message: failed.message,
    cause: failed,
  })

const keptInBackend = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, AgentEngineError, R> =>
  Effect.mapError(kept(effect), asSessionEngineError)

const unwrapEngineExit = <A>(exit: Exit.Exit<A, unknown>): Exit.Exit<A, unknown> => {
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

const findTurnJournalFailed = (error: unknown): Option.Option<TurnJournalFailed> => {
  if (Predicate.isTagged(error, "TurnJournalFailed") && Predicate.hasProperty(error, "message") && Predicate.isString(error.message)) {
    return Option.some(
      new TurnJournalFailed({
        message: error.message,
        ...(Predicate.hasProperty(error, "cause") && error.cause !== undefined ? { cause: error.cause } : {}),
      }),
    )
  }
  if (Predicate.isTagged(error, "AgentEngineError")) {
    const nested = Predicate.hasProperty(error, "cause") ? findTurnJournalFailed(error.cause) : Option.none()
    if (Option.isSome(nested)) return nested
    if (
      Predicate.hasProperty(error, "reason") &&
      (error.reason === "SessionFailed" || error.reason === "MemoryFailed") &&
      Predicate.hasProperty(error, "message") &&
      Predicate.isString(error.message)
    ) {
      return Option.some(
        new TurnJournalFailed({
          message: error.message,
          ...(Predicate.hasProperty(error, "cause") && error.cause !== undefined ? { cause: error.cause } : {}),
        }),
      )
    }
  }
  return Option.none()
}

/** Whether a failed answer is the model's (a refused, cut or failed call), not the journal's. */
const isModels = (error: unknown): boolean => AiError.isAiError(error) || Predicate.isTagged(error, "ModelAnswerFailed")

/** Whether a failed call is worth making again: the model's failure whose reason says so (`retryable`), also as a stream's error part's cause. */
const worthAnotherTry = (error: unknown): boolean =>
  retryable(error) || (Predicate.isTagged(error, "ModelAnswerFailed") && Predicate.hasProperty(error, "cause") && retryable(error.cause))

/** Whether a failure is the model's own (`AiError`) and says that one of its tool calls' parameters is not JSON. */
const badParams = (error: unknown): boolean => AiError.isAiError(error) && Predicate.isTagged(error.reason, "ToolParameterValidationError")

/**
 * Whether an answer failed because a tool call's parameters were not JSON, also as a stream's error part's cause: the
 * Anthropic provider fails the whole answer then, before any of its calls is known, so no failed result can tell the
 * model.
 */
const malformedCall = (error: unknown): boolean =>
  badParams(error) || (Predicate.isTagged(error, "ModelAnswerFailed") && Predicate.hasProperty(error, "cause") && badParams(error.cause))

/**
 * Tools a host adds to the review's six: its toolkit, offered after them in every request of every turn and check, and
 * its handlers over what the turn reviews, as `reviewToolHandlers` are. The two are typed together, so handlers that
 * lack one of the toolkit's tools do not compile. The toolkit is also typed as what it yields, each tool with its own
 * type (`OwnTools`), so a call of a host's tool runs through `callTool` with what its tools declare checked: a toolkit
 * made with `Toolkit.make` or `Toolkit.merge` is both. Its descriptions and parameters are the host's text the model
 * reads, and none of its tools may take a name of the six (`NoStockNames`).
 */
export interface HostTools<Tools extends Record<string, Tool.Any>, R = never> {
  readonly toolkit: Toolkit.Toolkit<Tools> & OwnTools<Tools> & Effect.Effect<Toolkit.WithHandler<Tools> & OwnTools<Tools>, never, Tool.HandlersFor<Tools>>
  readonly handlers: (reviewed: Reviewed) => Layer.Layer<Tool.HandlersFor<Tools>, never, Checkout | Findings | R>
}

/**
 * Lift portable `defineTool(...)` Freer tools into `HostTools` for `kernelTurns({ model, hostTools: freerHostTools(...) })`.
 * Automatically provides `CurrentReviewed` for each turn's `Reviewed` context while lifting any extra Effect services
 * yielded by the tools into `kernelTurns`'s `R` channel (and checked against the review's six stock tools by `kernelTurns`
 * via `NoStockNames`).
 */
export function freerHostTools<
  const List extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>,
>(
  ...tools: List
): HostTools<FreerToolsMap<List>, Exclude<FreerToolsReq<List>, Checkout | Findings | CurrentReviewed>>
export function freerHostTools(
  ...tools: ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>
): {
  readonly toolkit: any
  readonly handlers: (reviewed: Reviewed) => Layer.Layer<any, never, any>
} {
  const bundle = freerToolkit(...tools)
  return {
    toolkit: bundle.toolkit,
    handlers: (reviewed) => bundle.handlers.pipe(Layer.provide(Layer.succeed(CurrentReviewed, reviewed))),
  }
}

/**
 * A host's tools that take no name of the six: `Toolkit.merge` lets a later tool replace an earlier one of its name. A
 * toolkit keyed by any string (tools made from names known only at run time) may hold one, and is refused too.
 */
export type NoStockNames<Tools> = [Extract<keyof typeof reviewTools.tools, keyof Tools>] extends [never]
  ? unknown
  : "a host's tool cannot take the name of one of the review's six tools"

/**
 * What a host's tools need of the program beyond their handlers: what they declare (`ToolNeeds`) and what the offered
 * tools' parameters need to be sent. `never` for tools of plain schemas that declare nothing, as the six are.
 */
export type HostToolNeeds<Tools extends Record<string, Tool.Any>> =
  | ToolNeeds<Tools>
  | Tool.ParametersEncodingServices<Tools[keyof Tools]>

/**
 * What a host's tools add to every request (`HostToolsOffered`): their names in order, and their declarations' bytes
 * as the reviewer's wire (`openAiCompatibleModel`) sends each, `{"type":"function","function":{name, description,
 * parameters}}` and the comma before it.
 */
const offeredOf = <Tools extends Record<string, Tool.Any>, R = never>(host: HostTools<Tools, R>): HostToolsOffered => {
  const tools: ReadonlyArray<Tool.Any> = Object.values(host.toolkit.tools)
  const declared = tools.map((tool) => JSON.stringify({ type: "function", function: { name: tool.name, description: Tool.getDescription(tool) ?? "", parameters: Tool.getJsonSchema(tool) } }))
  return { names: tools.map((tool) => tool.name), declarationBytes: declared.reduce((sum, text) => sum + new TextEncoder().encode(text).length + 1, 0) }
}

/** The tools of a host that adds none, as `Toolkit.empty` holds them. */
type NoTools = Toolkit.Tools<typeof Toolkit.empty>

/** No tools of a host's: the six alone, as a review offers them. */
const NO_HOST_TOOLS: HostTools<NoTools> = { toolkit: Toolkit.empty, handlers: () => Layer.empty }

/**
 * What a turn runs on, each a part a host may swap: the model (a layer charging the `ModelSpend` it is given: each turn
 * builds it over a ledger of its own inside its stage's), the memory that builds each step's context (`flatMemory` by
 * default), the tools' handlers over what the turn reviews (`reviewToolHandlers` by default), the host's own tools
 * offered after the six (`HostTools`; none by default), and the journal kept at an input's `journalAt` (a
 * `directoryJournal` in that folder by default), whose failure to open is a `TurnJournalFailed`.
 */
export interface KernelTurnsOptions<Tools extends Record<string, Tool.Any> = NoTools, R = never> {
  readonly model: Layer.Layer<LanguageModel.LanguageModel, never, ModelSpend>
  /** The checks' model, when it differs from the finder turns' (another reasoning effort): `model` by default. */
  readonly verifyModel?: Layer.Layer<LanguageModel.LanguageModel, never, ModelSpend>
  readonly memory?: Layer.Layer<Memory>
  readonly tools?: typeof reviewToolHandlers
  readonly hostTools?: HostTools<Tools, R>
  readonly journal?: (at: string) => Layer.Layer<JournalStorage, TurnJournalFailed>
  /**
   * Whether each answer's thinking that came with the provider's metadata (a signature) is sent back, as it came, at
   * the start of that answer in every later request of the turn (`withThoughts`): on by default. The journal does not
   * keep it, so it lives as long as the turn. A model that sends no such thinking (the OpenAI-compatible wire sends
   * none) makes every request what it is without it.
   */
  readonly replayThinking?: boolean
  /**
   * The most input tokens a request of the turn may reach, for a model billed at a higher price past a size (a
   * provider may bill a long request at several times the price): before each call of an answer, the next request is
   * estimated as the answer's own request and output plus what the calls before it stored (`CHARS_PER_TOKEN`), and
   * once that reaches this limit every further call but the reporting one is answered `CONTEXT_FULL` without running.
   * None by default: every call runs.
   */
  readonly readTokens?: number
}

/** The stock journal: a `directoryJournal` in the folder `at`, a refusal to open it a `TurnJournalFailed`. */
const folderJournal = (at: string): Layer.Layer<JournalStorage, TurnJournalFailed> =>
  directoryJournal({ directory: at }).pipe(
    Layer.catchTag("JournalOpenFailed", (cause) => Layer.effect(JournalStorage, Effect.fail(new TurnJournalFailed({ message: wordsOf(cause, "the journal could not be opened"), cause })))),
  )

const runCustomHandler = <Name extends keyof typeof reviewTools.tools>(
  name: Name,
  params: Tool.ParametersEncoded<(typeof reviewTools.tools)[Name]>,
  toolCallId: string,
) =>
  Effect.gen(function* () {
    const kit = yield* reviewTools
    const stream = yield* kit.handle(name, params, toolCallId)
    const last = yield* Stream.runLast(stream)
    return yield* Option.match(last, {
      onNone: () => Effect.succeed(""),
      onSome: (part) => (part.isFailure ? Effect.fail(String(part.result)) : Effect.succeed(String(part.result))),
    })
  })

/** Adapt a custom `KernelTurnsOptions.tools` layer into the six `DefinedFreerTool`s so it composes with any generic `HostTools`. */
const customFreerReviewTools = [
  defineTool(READ_LINES, {
    description: Tool.getDescription(ReadLines) ?? "",
    parameters: ReadLines.parametersSchema,
    success: ReadLines.successSchema,
    failure: ReadLines.failureSchema,
    risk: "read",
    execute: function* (params, ctx) {
      return yield* ctx.effect(runCustomHandler(READ_LINES, params, ctx.toolCallId), "review_tools.custom.read_lines")
    },
  }),
  defineTool(SEARCH_CODE, {
    description: Tool.getDescription(SearchCode) ?? "",
    parameters: SearchCode.parametersSchema,
    success: SearchCode.successSchema,
    failure: SearchCode.failureSchema,
    risk: "read",
    execute: function* (params, ctx) {
      return yield* ctx.effect(runCustomHandler(SEARCH_CODE, params, ctx.toolCallId), "review_tools.custom.search_code")
    },
  }),
  defineTool(LIST_FILES, {
    description: Tool.getDescription(ListFiles) ?? "",
    parameters: ListFiles.parametersSchema,
    success: ListFiles.successSchema,
    failure: ListFiles.failureSchema,
    risk: "read",
    execute: function* (params, ctx) {
      return yield* ctx.effect(runCustomHandler(LIST_FILES, params, ctx.toolCallId), "review_tools.custom.list_files")
    },
  }),
  defineTool(READ_DIFF, {
    description: Tool.getDescription(ReadDiff) ?? "",
    parameters: ReadDiff.parametersSchema,
    success: ReadDiff.successSchema,
    failure: ReadDiff.failureSchema,
    risk: "read",
    execute: function* (params, ctx) {
      return yield* ctx.effect(runCustomHandler(READ_DIFF, params, ctx.toolCallId), "review_tools.custom.read_diff")
    },
  }),
  defineTool(REPORT_FINDING, {
    description: Tool.getDescription(ReportFinding) ?? "",
    parameters: ReportFinding.parametersSchema,
    success: ReportFinding.successSchema,
    failure: ReportFinding.failureSchema,
    risk: "write",
    execute: function* (params, ctx) {
      return yield* ctx.effect(runCustomHandler(REPORT_FINDING, params, ctx.toolCallId), "review_tools.custom.report_finding")
    },
  }),
  defineTool(VERDICT, {
    description: Tool.getDescription(Verdict) ?? "",
    parameters: Verdict.parametersSchema,
    success: Verdict.successSchema,
    failure: Verdict.failureSchema,
    risk: "write",
    execute: function* (params, ctx) {
      return yield* ctx.effect(runCustomHandler(VERDICT, params, ctx.toolCallId), "review_tools.custom.verdict")
    },
  }),
] as const

/** Options for constructing a per-turn `reviewStepBackend` `StepBackend` layer. */
export interface ReviewStepBackendOptions {
  readonly turnInput: TurnInput
  readonly replayThinking: boolean
  readonly settled: Effect.Effect<number>
  readonly calls: Array<CallUsage>
  readonly sessionRef: Ref.Ref<Option.Option<SessionId>>
  readonly openSessionRef: Ref.Ref<Option.Option<OpenSession>>
  readonly reservedRef: Ref.Ref<Option.Option<SpendHold>>
  readonly stepMetaRef: Ref.Ref<ReviewStepMeta>
  readonly signalFirstAnswer: (answered: boolean) => Effect.Effect<void>
}

/**
 * Dedicated Tier 3 `StepBackend` for `@xandreed/review`'s wire: recovers open journal turns, holds `options.reserve`
 * from the stage ledger, prepends the byte-stable multi-message `prompt.prefix` (and replays signed thinking when
 * `replayThinking` is on), retries transient first-call failures and malformed tool-parameter streams once, and records
 * per-call token and settled-cost metrics.
 */
export const reviewStepBackend = (
  options: ReviewStepBackendOptions,
): Layer.Layer<StepBackend, never, Sessions | Memory | LanguageModel.LanguageModel> =>
  Layer.effect(
    StepBackend,
    Effect.gen(function* () {
      const env = yield* Effect.context<Sessions | Memory | LanguageModel.LanguageModel>()
      const { turnInput, replayThinking, settled, calls, sessionRef, openSessionRef, reservedRef, stepMetaRef, signalFirstAnswer } = options
      const spentSince = (before: number) =>
        Effect.map(settled, (now) => Math.max(0, Math.round((now - before) * 1e12) / 1e12))

      return StepBackend.of({
        openTurn: Effect.fn("step_backend.review.open")(function* (
          init: StepBackendTurnInit,
        ): Effect.fn.Return<StepBackendTurn, AgentEngineError, Scope.Scope> {
          const { allSessions, memory } = yield* Effect.gen(function* () {
            yield* keptInBackend(recoverTurns)
            return {
              allSessions: yield* Sessions,
              memory: yield* Memory,
            }
          }).pipe(Effect.provide(env))

          const id = Option.isSome(init.session)
            ? init.session.value
            : yield* keptInBackend(allSessions.create({ owner: init.owner }))
          yield* Ref.set(sessionRef, Option.some(id))

          const sessionScope = yield* Scope.make()
          yield* Effect.addFinalizer((exit) => Scope.close(sessionScope, unwrapEngineExit(exit)))
          const session = yield* Effect.provideService(
            keptInBackend(allSessions.open(id)),
            Scope.Scope,
            sessionScope,
          )
          yield* Ref.set(openSessionRef, Option.some(session))

          const firstDraft =
            init.initialDraft !== undefined
              ? Option.getOrElse(init.initialDraft, () => userMessage(init.message))
              : userMessage(init.message)
          yield* keptInBackend(session.append(firstDraft))
          for (const extra of init.extraMessages ?? []) {
            yield* keptInBackend(session.append(userMessage(extra)))
          }

          if (turnInput.options.reserve > 0) {
            yield* Effect.uninterruptible(
              Effect.flatMap(turnInput.spend.keepBack(turnInput.options.reserve), (held) => Ref.set(reservedRef, held)),
            )
          }

          const thoughts = new Map<string, ReadonlyArray<Thought>>()

          const contextMessages = Effect.gen(function* () {
            const context = yield* keptInBackend(memory.context(session))
            return replayThinking ? withThoughts(context, thoughts) : context
          })

          const inferStep = Effect.fn("step_backend.review.infer")(function* (
            inferInput: BackendInferInput,
          ): Effect.fn.Return<BackendInferOutput, AgentEngineError> {
            const step = inferInput.stepSeq
            const prompt = Prompt.make([...turnInput.prompt.prefix, ...inferInput.prompt.messages])
            let finish = ""
            let seen: Array<Response.AnyPart> = []
            const stream = Stream.provideContext(
              Stream.suspend(() => {
                finish = ""
                seen = []
                return LanguageModel.streamText({
                  prompt,
                  toolkit: inferInput.toolkit,
                  disableToolCallResolution: true,
                  toolCallValidation: "deferred",
                })
              }).pipe(
                Stream.tap((part) =>
                  Effect.sync(() => {
                    if (part.type === "finish") finish = part.reason
                    if (part.type === "reasoning-start" || part.type === "reasoning-delta") seen.push(part)
                  }),
                ),
              ),
              env,
            )

            const runAttempt = modelAnswer(stream, session, {
              onText: inferInput.onText,
              onReasoning: inferInput.onReasoning,
              onToolStart: inferInput.onToolStart,
              onToolParams: inferInput.onToolParams,
            })

            const before = yield* settled
            const tried = yield* Effect.result(runAttempt)
            const blip =
              Result.isFailure(tried) &&
              step === 1 &&
              (turnInput.onFirstAnswer !== undefined || turnInput.retryFirstCall === true) &&
              worthAnotherTry(tried.failure)
            const malformed = Result.isFailure(tried) && malformedCall(tried.failure)
            const again = blip || malformed
            if (Result.isFailure(tried) && again) {
              calls.push({ step, tokens: Option.none(), cost: yield* spentSince(before) })
              yield* Effect.logWarning(
                malformed
                  ? "a review turn's call answered with a tool call that was not JSON and is asked once more"
                  : "a review turn's first call failed and is asked once more",
                wordsOf(tried.failure, "the model call failed"),
              )
            }
            const retriedAt = yield* settled
            const answered = again ? yield* Effect.result(runAttempt) : tried
            const cost = yield* spentSince(again ? retriedAt : before)
            yield* signalFirstAnswer(Result.isSuccess(answered))

            if (Result.isFailure(answered)) {
              calls.push({ step, tokens: Option.none(), cost })
              const error = answered.failure
              if (!isModels(error)) {
                return yield* Effect.fail(
                  asSessionEngineError(new TurnJournalFailed({ message: wordsOf(error, "the journal failed"), cause: error })),
                )
              }
              const spendRefusal = spendRefusalOf(error)
              if (Option.isSome(spendRefusal)) {
                const message = wordsOf(error, "the spend cap refused the call")
                return yield* Effect.fail(
                  new AgentEngineError({
                    reason: "ModelFailed",
                    message,
                    cause: new ModelSpendExceeded({ ...spendRefusal.value, message }),
                  }),
                )
              }
              return yield* Effect.fail(
                new AgentEngineError({
                  reason: "ModelFailed",
                  message: wordsOf(error, "the model call failed"),
                  cause: error,
                }),
              )
            }

            const answer = answered.success
            const first = answer.toolCalls[0]
            const thought = thoughtsOf(seen)
            if (replayThinking && first !== undefined && thought.length > 0) {
              thoughts.set(first.id, thought)
            }
            yield* Ref.set(stepMetaRef, { step, cut: finish === "length" })
            calls.push({
              step,
              tokens: Option.map(answer.usage, (usage) => ({
                input: usage.inputTokens,
                cached: usage.cachedInputTokens ?? 0,
                output: usage.outputTokens,
              })),
              cost,
            })
            return {
              text: answer.text,
              calls: answer.toolCalls,
              usage: answer.usage,
            }
          })

          const executeToolsStep = Effect.fn("step_backend.review.execute_tools")(function* ({
            calls: pendingCalls,
            concurrency,
            executeOne,
          }: BackendExecuteToolsInput): Effect.fn.Return<ReadonlyArray<import("@xandreed/sdk").StepToolOutcome>, AgentEngineError> {
            if (concurrency <= 1) {
              return yield* Effect.forEach(
                pendingCalls,
                (call) =>
                  Effect.flatMap(executeOne(call), ({ outcome, draft }) =>
                    Effect.as(keptInBackend(session.append(draft)), outcome),
                  ),
                { concurrency: 1 },
              )
            }
            const executed = yield* Effect.forEach(pendingCalls, executeOne, { concurrency })
            yield* Effect.forEach(
              executed,
              ({ draft }) => keptInBackend(session.append(draft)),
              { concurrency: 1, discard: true },
            )
            return executed.map((item) => item.outcome)
          })

          return {
            sessionId: Option.some(id),
            runningTurn: runningTurn(session),
            closed: Option.some(session.closed),
            providerChargesSpend: true,
            records: keptInBackend(session.journal),
            append: (draft) => keptInBackend(session.append(draft)),
            contextMessages,
            inferStep,
            executeToolsStep,
            drainSteersStep: () => Effect.succeed([]),
            prepareSubturnSession: () => Effect.succeed(Option.none()),
          }
        }),
      })
    }),
  )

/**
 * One turn, a finder's or a check's, folded over `@xandreed/sdk`'s `reviewSdk`, `reviewTurnGuards`, staged `flow()`
 * statecharts (`makeFinderFlow` / `makeVerifierFlow`), `interpretAgent`, and `reviewStepBackend`.
 */
const runTurn = <Tools extends Record<string, Tool.Any>, R = never>(parts: Required<KernelTurnsOptions<Tools, R>>) => Effect.fn("review.turn")(function* (input: TurnInput) {
  const own = yield* stageSpend(input.spend, Option.none())
  const settled = Effect.map(Effect.orDie(own.totals), (totals) => totals.settled)
  const findings = yield* Findings
  const stage = input.reviewed.stage
  const checking = Match.valueTags(stage, { Find: () => false, Verify: () => true })
  const judged = Match.valueTags(stage, {
    Find: () => Effect.succeed(false),
    Verify: ({ check }) => Effect.map(findings.verdictOf(input.reviewed.run, check), Option.isSome),
  })
  const calls: Array<CallUsage> = []
  const opened = new Set<string>()
  const sessionRef = yield* Ref.make<Option.Option<SessionId>>(Option.none())
  const openSessionRef = yield* Ref.make<Option.Option<OpenSession>>(Option.none())
  const reserved = yield* Ref.make<Option.Option<SpendHold>>(Option.none())
  const stepMetaRef = yield* Ref.make<ReviewStepMeta>({ step: 0, cut: false })
  const closingSummaryRef = yield* Ref.make("")
  const closingStateRef = yield* Ref.make<Option.Option<ReviewClosingState>>(Option.none())
  let signalled = false

  const releaseReserve = Effect.flatten(
    Ref.modify(reserved, (current): readonly [Effect.Effect<void>, Option.Option<SpendHold>] => [
      Option.match(current, {
        onNone: () => Effect.void,
        onSome: (hold) =>
          input.spend.release(hold).pipe(
            Effect.tapError((error) => Effect.logWarning("a review turn's reserve could not be released", error)),
            Effect.ignore,
          ),
      }),
      Option.none(),
    ]),
  )

  const signal = (answered: boolean) => Effect.suspend(() => {
    if (signalled || input.onFirstAnswer === undefined) return Effect.void
    signalled = true
    return input.onFirstAnswer(answered)
  })

  const control = ReviewTurnControl.of({
    stepMeta: Ref.get(stepMetaRef),
    closingSummary: Ref.get(closingSummaryRef),
    setClosingSummary: (summary) => Ref.set(closingSummaryRef, summary),
    closingState: Ref.get(closingStateRef),
    recordOpened: (path) => Effect.sync(() => {
      opened.add(path)
    }),
    beginClosing: Effect.fnUntraced(function* (next, note) {
      if (next._tag === "SpendRefused" && Option.isNone(yield* Ref.get(reserved))) {
        return false
      }
      yield* releaseReserve
      const openOpt = yield* Ref.get(openSessionRef)
      if (Option.isSome(openOpt)) {
        yield* kept(openOpt.value.append(userMessage(note)))
      }
      yield* Ref.set(closingSummaryRef, "")
      yield* Ref.set(closingStateRef, Option.some(next))
      return true
    }),
  })

  const resolveEngineFailure = (error: AgentEngineError): Effect.Effect<TurnEnded, TurnJournalFailed> =>
    Effect.gen(function* () {
      const journalFailure = findTurnJournalFailed(error)
      if (Option.isSome(journalFailure)) {
        return yield* Effect.fail(journalFailure.value)
      }
      const closingOpt = yield* Ref.get(closingStateRef)
      if (Option.isSome(closingOpt)) {
        if (yield* judged) {
          return { _tag: "Judged" } satisfies TurnEnded
        }
        const savedSummary = yield* Ref.get(closingSummaryRef)
        return yield* Match.valueTags(closingOpt.value, {
          Harvest: ({ summary }) =>
            Effect.as(
              Effect.logWarning("a review turn's harvest call failed", error.message),
              { _tag: "Answered", summary } satisfies TurnEnded,
            ),
          VerifyWords: ({ summary }) =>
            Effect.succeed<TurnEnded>({ _tag: "Answered", summary }),
          StepCap: ({ steps }) =>
            Effect.succeed<TurnEnded>({ _tag: "StepCap", steps, summary: savedSummary, why: error.message }),
          SpendRefused: ({ refusalMessage }) =>
            Effect.succeed<TurnEnded>({
              _tag: "SpendRefused",
              message: `${refusalMessage}; its closing call failed: ${error.message}`,
            }),
        })
      }
      return isSpendRefusal(error)
        ? ({ _tag: "SpendRefused", message: error.message } satisfies TurnEnded)
        : ({ _tag: "ModelFailed", message: error.message } satisfies TurnEnded)
    })

  const guards = reviewTurnGuards({
    stageTag: stage._tag,
    ...(Number.isFinite(parts.readTokens) ? { readTokens: parts.readTokens } : {}),
  })
  const turnFlow = Match.valueTags(stage, {
    Find: () => makeFinderFlow({ maxSteps: input.options.maxSteps }),
    Verify: () => makeVerifierFlow({ maxSteps: input.options.maxSteps }),
  })
  const agentName = Match.valueTags(stage, {
    Find: () => "review-finder",
    Verify: () => "review-verifier",
  })

  const useStockTools = parts.tools === reviewToolHandlers
  const baseTools = useStockTools ? freerReviewTools : customFreerReviewTools
  const spec = reviewSdk
    .agent(agentName)
    .init({ tools: baseTools, toolkit: parts.hostTools.toolkit })
    .replaceDefaults()
    .output(TurnEnded)
    .pipe(withCap(guards))
    .use(turnFlow)

  const turnProgram = Effect.gen(function* () {
    const interpreted = yield* Effect.result(
      interpretAgent(spec, { message: input.prompt.tail, owner: TURN_OWNER }),
    )
    if (Result.isFailure(interpreted)) {
      return yield* resolveEngineFailure(interpreted.failure)
    }
    return yield* Effect.mapError(
      spec.decodeOutput(interpreted.success.text),
      (cause) => new TurnJournalFailed({ message: wordsOf(cause, "the turn output did not decode"), cause }),
    )
  }).pipe(Effect.ensuring(releaseReserve))

  const model = (checking ? parts.verifyModel : parts.model).pipe(Layer.provide(Layer.succeed(ModelSpend, own)))
  const backendDeps = Layer.mergeAll(parts.memory, model).pipe(
    Layer.provideMerge(sessions()),
    Layer.provideMerge(parts.journal(input.journalAt)),
    Layer.provideMerge(kernel()),
  )
  const backendLayer = reviewStepBackend({
    turnInput: input,
    replayThinking: parts.replayThinking,
    settled,
    calls,
    sessionRef,
    openSessionRef,
    reservedRef: reserved,
    stepMetaRef,
    signalFirstAnswer: signal,
  }).pipe(Layer.provide(backendDeps))

  const customStockHandlersLayer = useStockTools
    ? reviewToolHandlers(input.reviewed)
    : parts.tools(input.reviewed)

  const turnEnv = Layer.mergeAll(
    backendLayer,
    customStockHandlersLayer,
    parts.hostTools.handlers(input.reviewed),
    Layer.succeed(CurrentReviewed, input.reviewed),
    Layer.succeed(ReviewTurnControl, control),
  )

  const ended = yield* turnProgram.pipe(
    Effect.provide(turnEnv),
    Effect.catchTag("TurnJournalFailed", (failed) =>
      Effect.logWarning("a review turn's journal failed", failed).pipe(
        Effect.as<TurnEnded>({ _tag: "JournalFailed", message: clipTo(failed.message, 300) }),
      ),
    ),
  )
  yield* signal(false)
  const session = yield* Ref.get(sessionRef)
  const result: TurnResult = {
    stage,
    session,
    ended,
    calls,
    opened: Arr.sort(Array.from(opened), Order.String),
  }
  return result
})

/** The turns over their parts: what the tools need, the host's included (`HostToolNeeds`), is the layer's to be given. */
const turnsOver = <Tools extends Record<string, Tool.Any>, R = never>(parts: Required<KernelTurnsOptions<Tools, R>>): Layer.Layer<ReviewTurns, never, Checkout | Findings | HostToolNeeds<Tools> | R> => {
  const run = runTurn(parts)
  const hostTools = offeredOf(parts.hostTools)
  const limits: TurnLimits = {
    replayThinking: parts.replayThinking,
    readTokens: Number.isFinite(parts.readTokens) ? Option.some(parts.readTokens) : Option.none(),
  }
  return Layer.effect(ReviewTurns, Effect.gen(function* () {
    const needs = yield* Effect.context<Checkout | Findings | HostToolNeeds<Tools> | R>()
    return ReviewTurns.of({ run: (input) => run(input).pipe(Effect.provide(needs)), hostTools, limits })
  }))
}

/**
 * The finder turns and the checks over the kernel (`runTurn`), each part swappable (`KernelTurnsOptions`): the model is
 * the host's layer, built for each turn over a ledger of its own inside the stage's `spend`; the tools read the host's
 * `Checkout` and record in its `Findings`. A host's tools (`hostTools`) are offered after the six and their calls run
 * in every step; what they need beyond their handlers (`HostToolNeeds`, `never` for plain tools) the layer needs too.
 * With none, every request is the six's alone, as before there were host tools.
 */
export const kernelTurns = <Tools extends Record<string, Tool.Any> = NoTools, R = never>(options: KernelTurnsOptions<Tools, R> & NoStockNames<Tools>): Layer.Layer<ReviewTurns, never, Checkout | Findings | HostToolNeeds<Tools> | R> => {
  const parts = {
    model: options.model,
    verifyModel: options.verifyModel ?? options.model,
    memory: options.memory ?? flatMemory,
    replayThinking: options.replayThinking ?? true,
    readTokens: options.readTokens ?? Number.POSITIVE_INFINITY,
    tools: options.tools ?? reviewToolHandlers,
    journal: options.journal ?? folderJournal,
  }
  return options.hostTools === undefined ? turnsOver({ ...parts, hostTools: NO_HOST_TOOLS }) : turnsOver({ ...parts, hostTools: options.hostTools })
}
