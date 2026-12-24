import { Effect, Layer, Option, Predicate, Result } from "effect"
import type { Scope } from "effect"
import { LanguageModel, Prompt } from "effect/ai"
import type { Tool } from "effect/ai"
import { Sessions, userMessage } from "@xandreed/core"
import type { StoredDraft, StoredEvent } from "@xandreed/core"
import { AgentEngine } from "../../contracts/engine/engine.port.js"
import { AgentEngineError } from "../../contracts/engine/engine.entity.js"
import type {
  AgentDefinition,
  AgentRunInput,
  AgentRunResult,
  AgentServices,
  LoopOptions,
  OwnAgentTools,
} from "../../contracts/engine/engine.entity.js"
import { eraseToolkitWithHandler } from "../../contracts/engine/freer.entity.functions.js"
import type { BoundErasedTool } from "../../contracts/engine/freer.entity.js"
import { LOAD_PROMPT_PART } from "../../contracts/engine/prompt-part.entity.js"
import { interpretAgent } from "../../contracts/engine/interpret-agent.usecase.js"
import { makeStepDsl, lowerTopology, reactLoop } from "../../contracts/engine/step-algebra.entity.functions.js"
import type {
  AnyAgentSpec,
  DrainedSteer,
  InstantiatedSpecSession,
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
import { modelAnswer } from "../../contracts/turn/model-answer.entity.functions.js"
import { runningTurn } from "../../contracts/turn/running-turn.entity.functions.js"
import { wrapKnownTools } from "../../contracts/turn/tool-call.entity.functions.js"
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

const buildEffectivePrompt = (ticket: PromptTicket): Prompt.RawInput => [
  ...(Option.isSome(ticket.system) ? [{ role: "system" as const, content: ticket.system.value }] : []),
  ...ticket.messages,
  ...(ticket.tailNotes.length > 0
    ? [{ role: "user" as const, content: ticket.tailNotes.join("\n\n") }]
    : []),
]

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
> = Layer.effect(
  StepBackend,
  Effect.gen(function* () {
    const allSessions = yield* Sessions
    const memory = yield* Memory
    const model = yield* LanguageModel.LanguageModel

    return StepBackend.of({
      openTurn: Effect.fn("step_backend.native.open")(function* (
        init: StepBackendTurnInit,
      ): Effect.fn.Return<StepBackendTurn, AgentEngineError, Scope.Scope> {
        const sessionId = Option.isSome(init.session)
          ? init.session.value
          : yield* Effect.mapError(allSessions.create({ owner: init.owner }), mapSessionFailed)
        const open = yield* Effect.mapError(allSessions.open(sessionId), mapSessionFailed)
        const storedUser = yield* Effect.mapError(open.append(userMessage(init.message)), mapSessionFailed)
        if (init.attachments.length > 0) {
          yield* Effect.mapError(
            open.append(attachMedia(init.attachments, { forSeq: storedUser.seq })),
            mapSessionFailed,
          )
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
          const stream =
            input.toolChoice === "none"
              ? model.streamText({
                prompt,
                toolkit: effectiveToolkit,
                toolChoice: "none",
                disableToolCallResolution: true,
                toolCallValidation: "deferred",
              })
              : model.streamText({
                prompt,
                toolkit: effectiveToolkit,
                disableToolCallResolution: true,
                toolCallValidation: "deferred",
              })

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
          const forkedId = yield* Effect.mapError(allSessions.fork(sessionId), mapSessionFailed)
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
 * Derive a full `Layer<AgentEngine, never, StepBackend>` from any Tier 3 `StepBackend`, allowing existing `AgentPlan`
 * and `AgentDefinition` consumers to swap `nativeStepBackend`, `durableReplayStepBackend`, `foreignStepBackend`, or
 * `simulatorStepBackend` seamlessly.
 *
 * @public
 */
export const engineFromStepBackend = (
  options: LoopOptions = {},
): Layer.Layer<AgentEngine, never, StepBackend> =>
  Layer.effect(
    AgentEngine,
    Effect.map(StepBackend, (backend) =>
      AgentEngine.of({
        run: Effect.fn("agent_engine.from_step_backend")(function* <Tools extends Record<string, Tool.Any>>(
          definition: AgentDefinition<Tools> & OwnAgentTools<Tools>,
          input: AgentRunInput<Tools>,
        ): Effect.fn.Return<AgentRunResult, AgentEngineError, AgentServices<Tools>> {
          const ambient = yield* Effect.context<AgentServices<Tools>>()
          const dynamicNote = input.note === undefined ? Option.none<string>() : Option.some(yield* input.note)
          const topology = reactLoop({
            ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
            ...(options.stepCapNote === undefined ? {} : { stepCapNote: options.stepCapNote }),
          })
          const stepDsl = makeStepDsl<void>()

          const bridgedSpec: AnyAgentSpec<AgentServices<Tools>> = {
            _tag: "AgentSpec",
            name: Option.getOrElse(definition.name, () => "bridged-agent"),
            system: Option.fromNullishOr(options.system).pipe(
              Option.map((s) => s.trim()),
              Option.filter((s) => s.length > 0),
            ),
            promptParts: Option.fromNullishOr(options.promptParts),
            skillCatalogue: definition.catalogue,
            baseToolNames: Object.keys(definition.toolkit.tools),
            usesSkills: Option.isSome(definition.catalogue),
            observers: [],
            interceptorLabels: { prompt: [], infer: [], tool: [] },
            topology,
            instantiate: () =>
              Effect.succeed<InstantiatedSpecSession<void>>({
                initialState: undefined,
                offeredTools: (records: ReadonlyArray<StoredEvent>) =>
                  Effect.map(
                    Effect.provide(definition.offered(records), ambient),
                    (kit) => {
                      const wrapped = input.around === undefined ? kit : wrapKnownTools(input.around, kit)
                      return {
                        toolkit: eraseToolkitWithHandler(wrapped, ambient),
                        names: Object.keys(wrapped.tools),
                      }
                    },
                  ),
                promptInterceptors: Option.match(dynamicNote, {
                  onNone: () => [],
                  onSome: (noteText) => [
                    {
                      label: Option.some("input-note"),
                      run: function* (_seed, next) {
                        const built = yield* next()
                        return noteText.trim().length === 0
                          ? built
                          : { ...built, tailNotes: [...built.tailNotes, noteText] }
                      },
                    },
                  ],
                }),
                inferInterceptors: [],
                toolInterceptors: [],
                runTopology: () => lowerTopology(topology, stepDsl),
              }),
          }

          const result = yield* interpretAgent(
            {
              ...bridgedSpec,
              on: () => Result.getOrThrowWith(Result.fail("unused"), (e: string) => new Error(e)),
            },
            {
              message: input.message,
              ...(input.session === undefined ? {} : { session: input.session }),
              ...(input.owner === undefined ? {} : { owner: input.owner }),
              ...(input.onText === undefined ? {} : { onText: input.onText }),
              ...(input.onReasoning === undefined ? {} : { onReasoning: input.onReasoning }),
              ...(input.onToolStart === undefined ? {} : { onToolStart: input.onToolStart }),
              ...(input.onToolParams === undefined ? {} : { onToolParams: input.onToolParams }),
            },
          ).pipe(Effect.provideService(StepBackend, backend))

          return {
            outcome: result.outcome,
            text: result.text,
            steps: result.steps,
            toolCalls: result.toolCalls,
            views: result.views,
            records: result.records,
            session: result.session,
            usage: result.usage,
          } satisfies AgentRunResult
        }),
      })),
  )
