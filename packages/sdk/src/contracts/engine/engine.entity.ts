import { Schema } from "effect"
import type { Effect, Option } from "effect"
import type { Tool, Toolkit } from "effect/ai"
import type { AssistantMessageData, OpenSession, SessionId, StoredEvent, Usage } from "@xandreed/core"
import type { Shown } from "../render/render.entity.functions.js"
import type { RunningTurn } from "../turn/current-turn.port.js"
import type { ToolCallStart, ToolParamsPiece } from "../turn/model-answer.entity.js"
import type { ModelToolCall, OwnTools, ToolExecution, ToolNeeds, ToolWrapper } from "../turn/tool-call.entity.functions.js"

/**
 * Default maximum number of model steps an `AgentDefinition` takes per turn when `maxSteps` is omitted.
 *
 * @public
 */
export const DEFAULT_MAX_STEPS = 8

/**
 * How a turn executed by an `AgentEngine` ended: `completed` when the model answered without requesting tools, or
 * `step-cap` when the turn reached `agent.maxSteps` (after running its optional `stepCapNote` courtesy summary).
 *
 * @public
 */
export const AgentOutcome = Schema.Literals(["completed", "step-cap"])
export type AgentOutcome = typeof AgentOutcome.Type

/**
 * Why an `AgentEngine` failed to complete a turn.
 *
 * @public
 */
export const AgentEngineErrorReason = Schema.Literals([
  "InvalidDefinition",
  "SessionFailed",
  "MemoryFailed",
  "ModelFailed",
  "ExecutionFailed",
])
export type AgentEngineErrorReason = typeof AgentEngineErrorReason.Type

/**
 * Typed failure of an `AgentEngine.run` call (`ADR 0053`). `cause` retains the underlying failure value (for example,
 * an `AiError` carrying a `ModelSpendExceeded` refusal, a `SessionRefused`, or a `MemoryFailure`) without stringifying
 * stack traces.
 *
 * @public
 */
export class AgentEngineError extends Schema.TaggedError<AgentEngineError>()("AgentEngineError", {
  reason: AgentEngineErrorReason,
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/**
 * Structural skill-set source accepted by `defineAgent({ skills })`: any `SkillSet` built by `skills(base, ...list)`
 * satisfies this shape without coupling the engine contract to a plugin folder.
 *
 * @public
 */
export interface AgentSkillSource<Tools extends Record<string, Tool.Any>> {
  readonly catalogue: string
  readonly offered: (journal: ReadonlyArray<StoredEvent>) => Toolkit.Toolkit<Tools>
}

/**
 * Every Effect service required to execute an `AgentDefinition<Tools>`: its tool handlers, every service its tools
 * declare in `dependencies` (excluding `CurrentTurn`, which the engine or tool bridge supplies), and any schema
 * parameter-encoding services.
 *
 * @public
 */
export type AgentServices<Tools extends Record<string, Tool.Any>> =
  | Effect.Services<Toolkit.Toolkit<Tools>>
  | ToolNeeds<Tools>
  | Tool.ParametersEncodingServices<Tools[keyof Tools]>

/**
 * Compile-time guard refusing an `AgentDefinition` whose tools were widened to `Tool.Any`.
 *
 * @public
 */
export type OwnAgentTools<Tools extends Record<string, Tool.Any>> = OwnTools<Tools>

/**
 * Engine-independent agent definition (`ADR 0053`): holds the agent's instructions, typed tools or progressive skills,
 * and step policy as a pure value with zero dependency on which `AgentEngine` executes the loop.
 *
 * @public
 */
export interface AgentDefinition<Tools extends Record<string, Tool.Any> = Record<string, never>> {
  readonly name: Option.Option<string>
  /** Base instructions before any skill catalogue is appended. */
  readonly instructions: string
  /** Complete system prompt (`instructions` plus the skill catalogue when built with `skills`). */
  readonly systemPrompt: string
  /** Step-level toolkit selector (`skills.offered(records)` when progressive skills are used, else all tools). */
  readonly offered: (records: ReadonlyArray<StoredEvent>) => Toolkit.Toolkit<Tools>
  /** Maximum tool-calling steps per turn (>= 1). */
  readonly maxSteps: number
  /**
   * Optional closing guidance sent on one final tool-free (`toolChoice: "none"`) request when `maxSteps` is reached, so
   * the user receives a concise summary of what ran and what remains.
   */
  readonly stepCapNote: Option.Option<string>
}

/**
 * Options for `defineAgent` (`ADR 0053`): supply `tools` (a `Toolkit`), `skills` (a `SkillSet` from `skills(...)`), or
 * neither (for a tool-free conversational agent).
 *
 * @public
 */
export interface DefineAgentWithTools<Tools extends Record<string, Tool.Any>> {
  readonly name?: string
  readonly instructions: string
  readonly tools: Toolkit.Toolkit<Tools> & OwnTools<Tools>
  readonly skills?: undefined
  readonly maxSteps?: number
  readonly stepCapNote?: string
}

/** @public */
export interface DefineAgentWithSkills<Tools extends Record<string, Tool.Any>> {
  readonly name?: string
  readonly instructions: string
  readonly skills: AgentSkillSource<Tools> & OwnTools<Tools>
  readonly tools?: undefined
  readonly maxSteps?: number
  readonly stepCapNote?: string
}

/** @public */
export interface DefineAgentWithoutTools {
  readonly name?: string
  readonly instructions: string
  readonly tools?: undefined
  readonly skills?: undefined
  readonly maxSteps?: number
  readonly stepCapNote?: string
}

/**
 * Input to `AgentEngine.run(agent, input)`: the user's message, optional conversation `session` (or `owner` when
 * creating one), optional per-step dynamic tail `note`, optional `aroundTools` wrapper, and streaming callbacks.
 *
 * @public
 */
export interface AgentRunInput<Tools extends Record<string, Tool.Any> = Record<string, Tool.Any>> {
  readonly message: string
  readonly session?: SessionId
  readonly owner?: string
  /** Optional transient host note evaluated before each step and appended after memory context without being stored. */
  readonly note?: Effect.Effect<string>
  /** Optional cross-cutting tool wrapper (`aroundTools`) applied around every known tool call in this run. */
  readonly around?: ToolWrapper<Tools>
  readonly onText?: (piece: string) => Effect.Effect<void>
  readonly onReasoning?: (piece: string) => Effect.Effect<void>
  readonly onToolStart?: (call: ToolCallStart) => Effect.Effect<void>
  readonly onToolParams?: (piece: ToolParamsPiece) => Effect.Effect<void>
}

/**
 * Engine-neutral result of running one turn of an `AgentDefinition` (`ADR 0053`), comparable across `kernelEngine`,
 * custom host loops, and foreign-framework engines in `@xandreed/evals`.
 *
 * @public
 */
export interface AgentRunResult {
  readonly outcome: AgentOutcome
  readonly text: string
  readonly steps: number
  readonly toolCalls: number
  readonly views: ReadonlyArray<Shown>
  readonly records: ReadonlyArray<StoredEvent>
  readonly session: Option.Option<SessionId>
  readonly usage: Option.Option<Usage>
}

/**
 * One tool of a `BridgedAgent` exported as JSON Schema plus an Effect execution callback (`R = never, E = never`),
 * ready to hand to a custom loop or foreign agent framework without losing `CurrentTurn`, `aroundTools`, `SentWhole`,
 * argument-truncation recovery, or `tool.call` telemetry.
 *
 * @public
 */
export interface BridgedTool {
  readonly name: string
  readonly description: string
  readonly parametersJsonSchema: unknown
  readonly execute: (params: unknown, callId?: string) => Effect.Effect<ToolExecution>
}

/**
 * Options when bridging an `AgentDefinition` to an external engine (`bridgeAgent`). Pass `session` to record into an
 * open Efferent `Sessions` turn, or omit it to use an isolated in-memory `RunningTurn` buffer (`memoryTurn`).
 *
 * @public
 */
export interface BridgeAgentOptions<Tools extends Record<string, Tool.Any>> {
  readonly session?: OpenSession
  readonly initial?: ReadonlyArray<StoredEvent>
  readonly around?: ToolWrapper<Tools>
}

/**
 * Portable harness over an `AgentDefinition` (`bridgeAgent`, `ADR 0053`): exposes the complete system prompt, step
 * policy, active JSON-Schema tools (re-evaluated dynamically as `loadSkill` unlocks skills), `CurrentTurn` buffer, and
 * folded UI `views`.
 *
 * @public
 */
export interface BridgedAgent {
  readonly systemPrompt: string
  readonly maxSteps: number
  readonly stepCapNote: Option.Option<string>
  readonly turn: RunningTurn
  readonly offeredTools: Effect.Effect<ReadonlyArray<BridgedTool>>
  readonly runCall: (call: ModelToolCall) => Effect.Effect<ToolExecution>
  readonly appendUser: (text: string) => Effect.Effect<StoredEvent>
  readonly appendAssistant: (
    text: string,
    toolCalls?: ReadonlyArray<ModelToolCall>,
    meta?: AssistantMessageData,
  ) => Effect.Effect<StoredEvent>
  readonly records: Effect.Effect<ReadonlyArray<StoredEvent>>
  readonly views: Effect.Effect<ReadonlyArray<Shown>>
}
