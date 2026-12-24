import { Cause, Effect, Exit, Layer, Option, Predicate } from "effect"
import { LanguageModel, Prompt } from "effect/ai"
import type { Tool, Toolkit } from "effect/ai"
import { Sessions, userMessage } from "@xandreed/core"
import type { AssistantMessageData, SessionId, StoredEvent, Usage } from "@xandreed/core"
import { AgentEngine } from "../../contracts/engine/engine.port.js"
import { AgentEngineError } from "../../contracts/engine/engine.entity.js"
import type {
  AgentDefinition,
  AgentOutcome,
  AgentRunInput,
  AgentRunResult,
  BridgedAgent,
  BridgedTool,
  LoopOptions,
  OwnAgentTools,
} from "../../contracts/engine/engine.entity.js"
import { checkedLoopOptions, composeSystemPrompt, mergeUsage, stepCapNoteText } from "../../contracts/engine/engine.entity.functions.js"
import { promptPartsTailNote } from "../../contracts/engine/prompt-part.entity.functions.js"
import { LOAD_PROMPT_PART } from "../../contracts/engine/prompt-part.entity.js"
import { Memory } from "../../contracts/memory/memory.port.js"
import { viewsOf } from "../../contracts/render/render.entity.functions.js"
import { modelAnswer } from "../../contracts/turn/model-answer.entity.functions.js"
import { runningTurn } from "../../contracts/turn/running-turn.entity.functions.js"
import { callCheckedTool, wrapKnownTools } from "../../contracts/turn/tool-call.entity.functions.js"
import type { ModelToolCall, ToolExecution } from "../../contracts/turn/tool-call.entity.functions.js"
import { LoadPromptPart } from "./prompt-parts.adapter.js"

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
 * Stock configurable loop module (`Layer<AgentEngine>`, `ADR 0053`) over the Efferent kernel: holds the fixed,
 * cache-stable base `system` prompt, optional hybrid progressive `promptParts` (auto-matched from `(history, request)`
 * at the prompt tail + on-demand `loadPromptPart` mid-turn), `maxSteps` bound, and optional `stepCapNote` courtesy
 * summary, while running any `AgentDefinition` over `Sessions`, `Memory`, `LanguageModel`, `modelAnswer` and
 * `callTool`.
 *
 * @public
 */
export const kernelEngine = (
  options: LoopOptions = {},
): Layer.Layer<AgentEngine, never, Sessions | Memory | LanguageModel.LanguageModel> => {
  const loop = checkedLoopOptions(options)
  return Layer.effect(AgentEngine, Effect.gen(function* () {
    const allSessions = yield* Sessions
    const memory = yield* Memory
    const model = yield* LanguageModel.LanguageModel
    const promptLoaderTool = Option.map(loop.promptParts, (source) => source.loaderTool)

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

        const effectiveSystem = composeSystemPrompt({
          system: loop.system,
          skillCatalogue: agent.catalogue,
          promptCatalogue: Option.map(loop.promptParts, (p) => p.catalogue),
        })

        let text = ""
        let toolCalls = 0
        let usage = Option.none<Usage>()

        const buildStepPrompt = (events: ReadonlyArray<StoredEvent>, extraTailNote?: string) => Effect.gen(function* () {
          const context = yield* Effect.mapError(memory.context(session), memoryFailed)
          const partsNote = Option.match(loop.promptParts, {
            onNone: () => "",
            onSome: (source) => Option.getOrElse(promptPartsTailNote(source.parts, events, context), () => ""),
          })
          const dynamicNote = input.note === undefined ? "" : (yield* input.note)
          const combinedTail = [partsNote, dynamicNote, ...(extraTailNote === undefined ? [] : [extraTailNote])]
            .filter((part) => part.length > 0)
            .join("\n\n")
          return Prompt.make([
            ...Option.match(effectiveSystem, {
              onNone: () => [],
              onSome: (content) => [{ role: "system" as const, content }],
            }),
            ...context,
            ...(combinedTail.length === 0 ? [] : [{ role: "user" as const, content: combinedTail }]),
          ])
        })

        const stepSchemaToolkit = <T extends Record<string, Tool.Any>>(
          offered: Toolkit.WithHandler<T>,
        ): Toolkit.WithHandler<T> => {
          if (Option.isNone(promptLoaderTool) || Object.hasOwn(offered.tools, LOAD_PROMPT_PART)) {
            return offered
          }
          const tools: T = { ...offered.tools }
          Reflect.set(tools, LOAD_PROMPT_PART, LoadPromptPart)
          return { ...offered, tools }
        }

        for (let step = 1; step <= loop.maxSteps; step += 1) {
          const events = yield* Effect.mapError(session.journal, sessionFailed)
          const offered = yield* agent.offered(events)
          const executable = input.around === undefined ? offered : wrapKnownTools(input.around, offered)
          const addsPromptLoader = Option.isSome(promptLoaderTool) && !Object.hasOwn(offered.tools, LOAD_PROMPT_PART)
          const prompt = yield* buildStepPrompt(events)
          const stream = model.streamText({
            prompt,
            toolkit: stepSchemaToolkit(offered),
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
            if (addsPromptLoader && call.name === LOAD_PROMPT_PART && Option.isSome(promptLoaderTool)) {
              const exec = yield* promptLoaderTool.value.run(call, runningTurn(session))
              yield* Effect.mapError(session.append(exec.draft), sessionFailed)
            } else {
              yield* Effect.mapError(callCheckedTool(executable, call, session), sessionFailed)
            }
          }
        }

        // Optional courtesy summary at the step cap with `toolChoice: "none"` and the same offered tools so the prompt
        // cache prefix holds.
        let stepsTaken = loop.maxSteps
        if (Option.isSome(loop.stepCapNote)) {
          const events = yield* Effect.mapError(session.journal, sessionFailed)
          const offered = yield* agent.offered(events)
          const prompt = yield* buildStepPrompt(events, stepCapNoteText(loop.stepCapNote.value))
          const closingExit = yield* Effect.exit(
            modelAnswer(
              model.streamText({
                prompt,
                toolkit: stepSchemaToolkit(offered),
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
            onNone: () => ({ "efferent.agent.max_steps": loop.maxSteps }),
            onSome: (name) => ({ "efferent.agent.name": name, "efferent.agent.max_steps": loop.maxSteps }),
          }),
        }),
      ),
    })
  }))
}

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
 * SDK, OpenAI Agents SDK, Anthropic Claude SDK, LangGraph) can drive an unmodified Efferent `AgentDefinition` with
 * hybrid progressive `promptParts` and inspect the resulting `AgentRunResult`.
 *
 * @public
 */
export interface PromiseAgentBridge {
  readonly systemPrompt: string | undefined
  readonly tailNote: (context?: ReadonlyArray<Prompt.MessageEncoded>) => Promise<string | undefined>
  readonly maxSteps: number
  readonly stepCapNote: Option.Option<string>
  readonly allTools: () => Promise<ReadonlyArray<PromiseBridgedTool>>
  readonly tools: () => Promise<ReadonlyArray<PromiseBridgedTool>>
  readonly activeToolNames: () => Promise<ReadonlyArray<string>>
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
    readonly session?: Option.Option<SessionId>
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
  const mapTools = (list: ReadonlyArray<BridgedTool>): ReadonlyArray<PromiseBridgedTool> =>
    list.map((tool): PromiseBridgedTool => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parametersJsonSchema,
      execute: (params, options) =>
        run(tool.execute(params, options?.toolCallId), options?.signal === undefined ? undefined : { signal: options.signal }),
    }))
  return {
    systemPrompt: Option.getOrUndefined(bridged.systemPrompt),
    tailNote: async (context) => Option.getOrUndefined(await run(bridged.promptTailNote(context))),
    maxSteps: bridged.maxSteps,
    stepCapNote: bridged.stepCapNote,
    allTools: async () => mapTools(await run(bridged.allTools)),
    tools: async () => mapTools(await run(bridged.offeredTools)),
    activeToolNames: () => run(bridged.activeToolNames),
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
