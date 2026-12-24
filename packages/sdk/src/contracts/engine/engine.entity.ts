import { Schema } from "effect"
import type { Effect, Option } from "effect"
import type { Prompt, Tool, Toolkit } from "effect/ai"
import type { AssistantMessageData, OpenSession, SessionId, StoredEvent, Usage } from "@xandreed/core"
import type { Shown } from "../render/render.entity.functions.js"
import type { RunningTurn } from "../turn/current-turn.port.js"
import type { ToolCallStart, ToolParamsPiece } from "../turn/model-answer.entity.js"
import type { ModelToolCall, OwnTools, ToolExecution, ToolNeeds, ToolWrapper } from "../turn/tool-call.entity.functions.js"
import type { PromptPartSource } from "./prompt-part.entity.js"

/**
 * Default maximum number of model steps a loop module takes per turn when `maxSteps` is omitted.
 *
 * @public
 */
export const DEFAULT_MAX_STEPS = 8

/**
 * How a turn executed by an `AgentEngine` ended: `completed` when the model answered without requesting tools, or
 * `step-cap` when the turn reached the loop's `maxSteps` (after running its optional `stepCapNote` courtesy summary).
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
  "ReplayDiverged",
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
  readonly toolkit?: Toolkit.Toolkit<Tools>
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
 * Pure capability definition of an agent (`ADR 0053`): holds only its optional `name`, any progressive skill
 * `catalogue`, and its step-level toolkit selector `offered(records)` — with zero prompt text and zero loop policy
 * (`system`, `promptParts`, `maxSteps`, and `stepCapNote` belong to the loop module `kernelEngine(...)` /
 * `bridgeAgent(...)`).
 *
 * @public
 */
export interface AgentDefinition<Tools extends Record<string, Tool.Any> = Record<string, never>> {
  readonly name: Option.Option<string>
  /** Complete toolkit (base tools, `loadSkill`, and every skill's tools) for static registration in foreign turn runtimes. */
  readonly toolkit: Toolkit.Toolkit<Tools>
  /** Skill catalogue appended to the loop's base system prompt when built with progressive `skills`, else `Option.none()`. */
  readonly catalogue: Option.Option<string>
  /** Step-level toolkit selector (`skills.offered(records)` when progressive skills are used, else all tools). */
  readonly offered: (records: ReadonlyArray<StoredEvent>) => Toolkit.Toolkit<Tools>
}

/**
 * Options for `defineAgent` (`ADR 0053`): supply `tools` (a `Toolkit`), `skills` (a `SkillSet` from `skills(...)`), or
 * neither (for a tool-free conversational agent). Prompts and loop policies configure on the loop module
 * (`kernelEngine(options)`).
 *
 * @public
 */
export interface DefineAgentWithTools<Tools extends Record<string, Tool.Any>> {
  readonly name?: string
  readonly tools: Toolkit.Toolkit<Tools> & OwnTools<Tools>
  readonly skills?: undefined
}

/** @public */
export interface DefineAgentWithSkills<Tools extends Record<string, Tool.Any>> {
  readonly name?: string
  readonly skills: AgentSkillSource<Tools> & OwnTools<Tools>
  readonly tools?: undefined
}

/** @public */
export interface DefineAgentWithoutTools {
  readonly name?: string
  readonly tools?: undefined
  readonly skills?: undefined
}

/**
 * Configuration of a loop module (`kernelEngine(options)`, `bridgeAgent(agent, options)`, `ADR 0053`): sets the fixed,
 * cache-stable base `system` prompt, optional hybrid progressive `promptParts` (auto-matched from `(history, request)`
 * at the prompt tail + on-demand `loadPromptPart`), `maxSteps` bound, and optional `stepCapNote` courtesy summary.
 *
 * @public
 */
export interface LoopOptions {
  /** Fixed base system prompt sent first in every request (byte-stable across turns so prompt-cache prefixes hit). */
  readonly system?: string
  /** Progressive prompt sections (`promptParts(...)`): auto-loads matching parts from `(history, request)` and offers `loadPromptPart` mid-turn. */
  readonly promptParts?: PromptPartSource
  /** Maximum tool-calling steps per turn (>= 1, default `DEFAULT_MAX_STEPS` = 8). */
  readonly maxSteps?: number
  /** Optional closing guidance sent on one final tool-free (`toolChoice: "none"`) request when `maxSteps` is reached. */
  readonly stepCapNote?: string
}

/**
 * Validated loop module policy produced by `checkedLoopOptions`.
 *
 * @public
 */
export interface CheckedLoopOptions {
  readonly system: Option.Option<string>
  readonly promptParts: Option.Option<PromptPartSource>
  readonly maxSteps: number
  readonly stepCapNote: Option.Option<string>
}

/**
 * Input to `AgentEngine.run(agent, input)`: just the turn's request (`message`, optional `session` or `owner`, optional
 * transient `note`, `aroundTools` wrapper, and streaming callbacks). Base prompts and loop bounds live on the loop
 * module.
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
 * Options when bridging an `AgentDefinition` to an external engine (`bridgeAgent`): includes `LoopOptions` (`system`,
 * `promptParts`, `maxSteps`, `stepCapNote`) plus optional `session` (or `initial` records for `memoryTurn`) and
 * `around`.
 *
 * @public
 */
export interface BridgeAgentOptions<Tools extends Record<string, Tool.Any>> extends LoopOptions {
  readonly session?: OpenSession
  readonly initial?: ReadonlyArray<StoredEvent>
  readonly around?: ToolWrapper<Tools>
}

/**
 * Portable harness over an `AgentDefinition` (`bridgeAgent`, `ADR 0053`): exposes the cache-stable base `systemPrompt`,
 * per-step progressive `promptTailNote`, step policy, active JSON-Schema tools (including `loadSkill` and
 * `loadPromptPart`, re-evaluated dynamically each step), `CurrentTurn` buffer, and folded UI `views`.
 *
 * @public
 */
export interface BridgedAgent {
  readonly systemPrompt: Option.Option<string>
  readonly promptTailNote: (context?: ReadonlyArray<Prompt.MessageEncoded>) => Effect.Effect<Option.Option<string>>
  readonly maxSteps: number
  readonly stepCapNote: Option.Option<string>
  readonly turn: RunningTurn
  /** Complete set of bridged tools (base, `loadSkill`, skill tools, and `loadPromptPart`) wired through `runCall`. */
  readonly allTools: Effect.Effect<ReadonlyArray<BridgedTool>>
  /** Tools currently unlocked at this step of the journal. */
  readonly offeredTools: Effect.Effect<ReadonlyArray<BridgedTool>>
  /** Names of the tools currently unlocked at this step of the journal. */
  readonly activeToolNames: Effect.Effect<ReadonlyArray<string>>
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
