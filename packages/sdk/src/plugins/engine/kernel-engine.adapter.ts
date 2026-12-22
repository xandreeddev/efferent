import { Cause, Effect, Exit, Layer, Option, Predicate } from "effect"
import { LanguageModel, Prompt } from "effect/ai"
import type { Tool } from "effect/ai"
import { Sessions, userMessage } from "@xandreed/core"
import type { AssistantMessageData, StoredEvent, Usage } from "@xandreed/core"
import { AgentEngine } from "../../contracts/engine/engine.port.js"
import { AgentEngineError } from "../../contracts/engine/engine.entity.js"
import type {
  AgentDefinition,
  AgentOutcome,
  AgentRunInput,
  AgentRunResult,
  BridgedAgent,
  OwnAgentTools,
} from "../../contracts/engine/engine.entity.js"
import { mergeUsage, stepCapNoteText } from "../../contracts/engine/engine.entity.functions.js"
import { Memory } from "../../contracts/memory/memory.port.js"
import { viewsOf } from "../../contracts/render/render.entity.functions.js"
import { modelAnswer } from "../../contracts/turn/model-answer.entity.functions.js"
import { callCheckedTool, wrapKnownTools } from "../../contracts/turn/tool-call.entity.functions.js"
import type { ModelToolCall, ToolExecution } from "../../contracts/turn/tool-call.entity.functions.js"

const wordsOf = (error: unknown, fallback: string): string =>
  Predicate.hasProperty(error, "message") && Predicate.isString(error.message) && error.message.length > 0
    ? error.message
    : Predicate.hasProperty(error, "description") && Predicate.isString(error.description) && error.description.length > 0
      ? error.description
      : fallback

const sessionFailed = (cause: unknown) =>
  new AgentEngineError({ reason: "SessionFailed", message: wordsOf(cause, "the session could not be opened or written"), cause })

const memoryFailed = (cause: unknown) =>
  new AgentEngineError({ reason: "MemoryFailed", message: wordsOf(cause, "memory failed to build the request context"), cause })

const modelFailed = (cause: unknown) =>
  new AgentEngineError({ reason: "ModelFailed", message: wordsOf(cause, "the model call failed"), cause })

/**
 * Stock `AgentEngine` plugin over the Efferent kernel (`ADR 0053`): executes any `AgentDefinition` over `Sessions`,
 * `Memory`, `LanguageModel`, `modelAnswer` and `callTool`, preserving progressive `skills`, `CurrentTurn` (`showView`,
 * `approve`, `ReadResult`), `aroundTools`, prompt-cache prefixes, and optional `stepCapNote` courtesy summaries.
 *
 * @public
 */
export const kernelEngine: Layer.Layer<AgentEngine, never, Sessions | Memory | LanguageModel.LanguageModel> =
  Layer.effect(AgentEngine, Effect.gen(function* () {
    const allSessions = yield* Sessions
    const memory = yield* Memory
    const model = yield* LanguageModel.LanguageModel

    return AgentEngine.of({
      run: <Tools extends Record<string, Tool.Any>>(
        agent: AgentDefinition<Tools> & OwnAgentTools<Tools>,
        input: AgentRunInput<Tools>,
      ) => Effect.scoped(Effect.gen(function* () {
        const sessionId = input.session !== undefined
          ? input.session
          : yield* Effect.mapError(allSessions.create({ owner: input.owner ?? "agent" }), sessionFailed)
        const session = yield* Effect.mapError(allSessions.open(sessionId), sessionFailed)
        yield* Effect.mapError(session.append(userMessage(input.message)), sessionFailed)

        let text = ""
        let toolCalls = 0
        let usage = Option.none<Usage>()

        const buildStepPrompt = (extraTailNote?: string) => Effect.gen(function* () {
          const context = yield* Effect.mapError(memory.context(session), memoryFailed)
          const dynamicNote = input.note === undefined ? "" : (yield* input.note)
          const combinedTail = [dynamicNote, ...(extraTailNote === undefined ? [] : [extraTailNote])]
            .filter((part) => part.length > 0)
            .join("\n\n")
          return Prompt.make([
            { role: "system", content: agent.systemPrompt },
            ...context,
            ...(combinedTail.length === 0 ? [] : [{ role: "user" as const, content: combinedTail }]),
          ])
        })

        for (let step = 1; step <= agent.maxSteps; step += 1) {
          const events = yield* Effect.mapError(session.journal, sessionFailed)
          const offered = yield* agent.offered(events)
          const executable = input.around === undefined ? offered : wrapKnownTools(input.around, offered)
          const prompt = yield* buildStepPrompt()
          const stream = model.streamText({
            prompt,
            toolkit: offered,
            disableToolCallResolution: true,
            toolCallValidation: "deferred",
          })
          const answer = yield* modelAnswer(stream, session, {
            ...(input.onText === undefined ? {} : { onText: input.onText }),
            ...(input.onReasoning === undefined ? {} : { onReasoning: input.onReasoning }),
            ...(input.onToolStart === undefined ? {} : { onToolStart: input.onToolStart }),
            ...(input.onToolParams === undefined ? {} : { onToolParams: input.onToolParams }),
          }).pipe(Effect.mapError((err) => Predicate.isTagged(err, "SessionRefused") || Predicate.isTagged(err, "JournalStorageError") || Predicate.isTagged(err, "ListenerFailed") ? sessionFailed(err) : modelFailed(err)))

          usage = mergeUsage(usage, answer.usage)
          if (answer.text.trim().length > 0 || step === 1) {
            text = answer.text
          }
          if (answer.toolCalls.length === 0) {
            const finalEvents = yield* Effect.mapError(session.journal, sessionFailed)
            return {
              outcome: "completed",
              text: answer.text,
              steps: step,
              toolCalls,
              views: viewsOf(finalEvents),
              records: finalEvents,
              session: Option.some(sessionId),
              usage,
            } satisfies AgentRunResult
          }

          for (const call of answer.toolCalls) {
            toolCalls += 1
            yield* Effect.mapError(callCheckedTool(executable, call, session), sessionFailed)
          }
        }

        // Optional courtesy summary at the step cap with `toolChoice: "none"` and the same offered tools so the prompt
        // cache prefix holds.
        let stepsTaken = agent.maxSteps
        if (Option.isSome(agent.stepCapNote)) {
          const events = yield* Effect.mapError(session.journal, sessionFailed)
          const offered = yield* agent.offered(events)
          const prompt = yield* buildStepPrompt(stepCapNoteText(agent.stepCapNote.value))
          const closingExit = yield* Effect.exit(
            modelAnswer(
              model.streamText({
                prompt,
                toolkit: offered,
                toolChoice: "none",
                disableToolCallResolution: true,
                toolCallValidation: "deferred",
              }),
              session,
              {
                ...(input.onText === undefined ? {} : { onText: input.onText }),
                ...(input.onReasoning === undefined ? {} : { onReasoning: input.onReasoning }),
              },
            ),
          )
          if (Exit.isSuccess(closingExit)) {
            stepsTaken += 1
            usage = mergeUsage(usage, closingExit.value.usage)
            if (closingExit.value.text.trim().length > 0) {
              text = closingExit.value.text
            }
          } else if (Cause.hasInterruptsOnly(closingExit.cause)) {
            return yield* Effect.interrupt
          } else {
            yield* Effect.logWarning("an agent's courtesy reply at its step cap failed", closingExit.cause)
          }
        }

        const finalEvents = yield* Effect.mapError(session.journal, sessionFailed)
        return {
          outcome: "step-cap",
          text,
          steps: stepsTaken,
          toolCalls,
          views: viewsOf(finalEvents),
          records: finalEvents,
          session: Option.some(sessionId),
          usage,
        } satisfies AgentRunResult
      })).pipe(
        Effect.withSpan("agent_engine.run", {
          attributes: Option.match(agent.name, {
            onNone: () => ({ "efferent.agent.max_steps": agent.maxSteps }),
            onSome: (name) => ({ "efferent.agent.name": name, "efferent.agent.max_steps": agent.maxSteps }),
          }),
        }),
      ),
    })
  }))

/**
 * One tool exported to a Promise-based foreign agent framework (`promiseToolsOf`): JSON Schema `parameters` plus an
 * async `execute` function that preserves Effect context, `CurrentTurn`, `aroundTools`, and `AbortSignal` cancellation.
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

/**
 * Promise-based adapter around a `BridgedAgent` (`ADR 0053`) so external JavaScript/TypeScript frameworks (Vercel AI
 * SDK, OpenAI Agents SDK, Anthropic Claude SDK, LangGraph) can drive an unmodified Efferent `AgentDefinition` and
 * inspect the resulting `AgentRunResult`.
 *
 * @public
 */
export interface PromiseAgentBridge {
  readonly systemPrompt: string
  readonly maxSteps: number
  readonly stepCapNote: Option.Option<string>
  readonly tools: () => Promise<ReadonlyArray<PromiseBridgedTool>>
  readonly appendUser: (text: string) => Promise<StoredEvent>
  readonly appendAssistant: (
    text: string,
    toolCalls?: ReadonlyArray<ModelToolCall>,
    meta?: AssistantMessageData,
  ) => Promise<StoredEvent>
  readonly finish: (summary: {
    readonly outcome: AgentOutcome
    readonly text: string
    readonly steps: number
    readonly toolCalls: number
    readonly session?: Option.Option<import("@xandreed/core").SessionId>
    readonly usage?: Option.Option<Usage>
  }) => Promise<AgentRunResult>
}

/**
 * Capture the active Effect services (tracer, clock, fiber refs) around `bridged` and expose a Promise-based tool and
 * turn bridge for external agent engines (`ADR 0053`).
 *
 * @public
 */
export const promiseToolsOf = Effect.fnUntraced(function* (
  bridged: BridgedAgent,
): Effect.fn.Return<PromiseAgentBridge> {
  const services = yield* Effect.context<never>()
  const run = Effect.runPromiseWith(services)
  return {
    systemPrompt: bridged.systemPrompt,
    maxSteps: bridged.maxSteps,
    stepCapNote: bridged.stepCapNote,
    tools: async () => {
      const current = await run(bridged.offeredTools)
      return current.map((tool): PromiseBridgedTool => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parametersJsonSchema,
        execute: (params, options) =>
          run(tool.execute(params, options?.toolCallId), options?.signal === undefined ? undefined : { signal: options.signal }),
      }))
    },
    appendUser: (text) => run(bridged.appendUser(text)),
    appendAssistant: (text, calls, meta) => run(bridged.appendAssistant(text, calls, meta)),
    finish: async (summary) => {
      const { records, views } = await run(Effect.all({ records: bridged.records, views: bridged.views }, { concurrency: 1 }))
      return {
        outcome: summary.outcome,
        text: summary.text,
        steps: summary.steps,
        toolCalls: summary.toolCalls,
        views,
        records,
        session: summary.session ?? Option.none(),
        usage: summary.usage ?? Option.none(),
      }
    },
  }
})
