import { Effect } from "effect"
import { Tool } from "effect/ai"
import type { Toolkit } from "effect/ai"
import { assistantMessage, userMessage } from "@xandreed/core"
import type { StoredDraft, StoredEvent } from "@xandreed/core"
import { viewsOf } from "../render/render.entity.functions.js"
import { memoryTurn, runningTurn } from "../turn/running-turn.entity.functions.js"
import { runCheckedTool, wrapKnownTools } from "../turn/tool-call.entity.functions.js"
import type { ModelToolCall } from "../turn/tool-call.entity.functions.js"
import type {
  AgentDefinition,
  AgentServices,
  BridgeAgentOptions,
  BridgedAgent,
  BridgedTool,
  OwnAgentTools,
} from "./engine.entity.js"

/**
 * Bridge an `AgentDefinition<Tools>` into an engine-neutral `BridgedAgent` (`ADR 0053`): captures the agent's Effect
 * handler and tool-dependency `Context`, provides a `RunningTurn` (over an open `Sessions` turn when `options.session`
 * is supplied, or over an isolated `memoryTurn` buffer otherwise), and exposes JSON-Schema tool descriptors whose
 * `execute` method runs `runTool` with full `CurrentTurn`, `aroundTools`, progressive `skills` unlocking, `showView`,
 * `approve`, `IncompleteArguments` recovery, and `tool.call` telemetry.
 *
 * @public
 */
export const bridgeAgent = Effect.fn("agent_engine.bridge")(function* <Tools extends Record<string, Tool.Any>>(
  agent: AgentDefinition<Tools> & OwnAgentTools<Tools>,
  options: BridgeAgentOptions<Tools> = {},
): Effect.fn.Return<BridgedAgent, never, AgentServices<Tools>> {
  const context = yield* Effect.context<AgentServices<Tools>>()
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

  const runCall = (call: ModelToolCall) =>
    Effect.gen(function* () {
      const kit = yield* currentToolkit
      const execution = yield* runCheckedTool(kit, call, sink.turn).pipe(Effect.provide(context))
      yield* sink.append(execution.draft)
      return execution
    })

  const offeredTools: Effect.Effect<ReadonlyArray<BridgedTool>> = Effect.map(currentToolkit, (kit) => {
    const entries: Array<BridgedTool> = []
    let minted = 0
    for (const tool of Object.values<Tool.Any>(kit.tools)) {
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
    return entries
  })

  return {
    systemPrompt: agent.systemPrompt,
    maxSteps: agent.maxSteps,
    stepCapNote: agent.stepCapNote,
    turn: sink.turn,
    offeredTools,
    runCall,
    appendUser: (text) => sink.append(userMessage(text)),
    appendAssistant: (text, toolCalls = [], meta = {}) =>
      sink.append(assistantMessage(text, { ...meta, toolCalls })),
    records: sink.records,
    views: Effect.map(sink.records, viewsOf),
  } satisfies BridgedAgent
})
