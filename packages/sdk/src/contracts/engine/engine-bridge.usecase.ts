import { Effect, Option } from "effect"
import { Tool } from "effect/ai"
import type { Toolkit } from "effect/ai"
import { assistantMessage, userMessage } from "@xandreed/core"
import type { StoredDraft, StoredEvent } from "@xandreed/core"
import { viewsOf } from "../render/render.entity.functions.js"
import { memoryTurn, runningTurn } from "../turn/running-turn.entity.functions.js"
import { runCheckedTool, wrapKnownTools } from "../turn/tool-call.entity.functions.js"
import type { ModelToolCall, ToolExecution } from "../turn/tool-call.entity.functions.js"
import { checkedLoopOptions, composeSystemPrompt } from "./engine.entity.functions.js"
import type {
  AgentDefinition,
  AgentServices,
  BridgeAgentOptions,
  BridgedAgent,
  BridgedTool,
  OwnAgentTools,
} from "./engine.entity.js"
import { promptPartsTailNote } from "./prompt-part.entity.functions.js"
import { LOAD_PROMPT_PART } from "./prompt-part.entity.js"

/**
 * Bridge an `AgentDefinition<Tools>` and `LoopOptions` into an engine-neutral `BridgedAgent` (`ADR 0053`): captures the
 * agent's Effect handler and tool-dependency `Context`, composes the loop's cache-stable `systemPrompt` and progressive
 * `promptTailNote`, provides a `RunningTurn` (over an open `Sessions` turn when `options.session` is supplied, or over
 * an isolated `memoryTurn` buffer otherwise), and exposes JSON-Schema tool descriptors (including `loadPromptPart` when
 * `options.promptParts` is configured) whose `execute` method runs `runTool`.
 *
 * @public
 */
export const bridgeAgent = Effect.fn("agent_engine.bridge")(function* <Tools extends Record<string, Tool.Any>>(
  agent: AgentDefinition<Tools> & OwnAgentTools<Tools>,
  options: BridgeAgentOptions<Tools> = {},
): Effect.fn.Return<BridgedAgent, never, AgentServices<Tools>> {
  const loop = checkedLoopOptions(options)
  const context = yield* Effect.context<AgentServices<Tools>>()
  const promptLoaderTool = Option.map(loop.promptParts, (source) => source.loaderTool)

  const sink = options.session !== undefined
    ? {
      turn: runningTurn(options.session),
      records: Effect.orDie(options.session.journal),
      append: (draft: StoredDraft): Effect.Effect<StoredEvent> => Effect.orDie(options.session!.append(draft)),
    }
    : yield* Effect.map(memoryTurn(options.initial === undefined ? {} : { initial: options.initial }), (buf) => ({
      turn: buf.running,
      records: buf.records,
      append: buf.append,
    }))

  const currentToolkit: Effect.Effect<Toolkit.WithHandler<Tools>> =
    Effect.gen(function* () {
      const events = yield* sink.records
      const raw = yield* agent.offered(events).pipe(Effect.provide(context))
      return options.around === undefined ? raw : wrapKnownTools(options.around, raw)
    })

  const runCall = (call: ModelToolCall): Effect.Effect<ToolExecution> =>
    Effect.gen(function* () {
      const kit = yield* currentToolkit
      if (call.name === LOAD_PROMPT_PART && Option.isSome(promptLoaderTool) && !Object.hasOwn(kit.tools, LOAD_PROMPT_PART)) {
        const execution = yield* promptLoaderTool.value.run(call, sink.turn)
        yield* sink.append(execution.draft)
        return execution
      }
      const execution = yield* runCheckedTool(kit, call, sink.turn).pipe(Effect.provide(context))
      yield* sink.append(execution.draft)
      return execution
    })

  let minted = 0
  const toBridgedTools = (toolsMap: Record<string, Tool.Any>): ReadonlyArray<BridgedTool> => {
    const entries: Array<BridgedTool> = []
    for (const tool of Object.values<Tool.Any>(toolsMap)) {
      entries.push({
        name: tool.name,
        description: Tool.getDescription(tool) ?? "",
        parametersJsonSchema: Tool.getJsonSchema(tool),
        execute: (params, callId) => {
          minted += 1
          const id = callId ?? `bridged-${tool.name}-${minted}`
          return runCall({ id, name: tool.name, params })
        },
      })
    }
    if (Option.isSome(promptLoaderTool) && !Object.hasOwn(toolsMap, LOAD_PROMPT_PART)) {
      const loader = promptLoaderTool.value
      entries.push({
        name: loader.name,
        description: loader.description,
        parametersJsonSchema: loader.parametersJsonSchema,
        execute: (params, callId) => {
          minted += 1
          const id = callId ?? `bridged-${loader.name}-${minted}`
          return runCall({ id, name: loader.name, params })
        },
      })
    }
    return entries
  }

  const allTools: Effect.Effect<ReadonlyArray<BridgedTool>> = Effect.sync(() => toBridgedTools(agent.toolkit.tools))
  const offeredTools: Effect.Effect<ReadonlyArray<BridgedTool>> = Effect.map(currentToolkit, (kit) => toBridgedTools(kit.tools))
  const activeToolNames: Effect.Effect<ReadonlyArray<string>> = Effect.map(offeredTools, (list) => list.map((t) => t.name))

  const systemPrompt = composeSystemPrompt({
    system: loop.system,
    skillCatalogue: agent.catalogue,
    promptCatalogue: Option.map(loop.promptParts, (p) => p.catalogue),
  })

  return {
    systemPrompt,
    promptTailNote: (ctx) =>
      Option.match(loop.promptParts, {
        onNone: () => Effect.succeed(Option.none()),
        onSome: (source) => Effect.map(sink.records, (history) => promptPartsTailNote(source.parts, history, ctx)),
      }),
    maxSteps: loop.maxSteps,
    stepCapNote: loop.stepCapNote,
    turn: sink.turn,
    allTools,
    offeredTools,
    activeToolNames,
    runCall,
    appendUser: (text) => sink.append(userMessage(text)),
    appendAssistant: (text, toolCalls = [], meta = {}) =>
      sink.append(assistantMessage(text, { ...meta, toolCalls })),
    records: sink.records,
    views: Effect.map(sink.records, viewsOf),
  } satisfies BridgedAgent
})
