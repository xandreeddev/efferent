import { Schema } from "effect"
import type { Effect, Option } from "effect"
import type { Tool, Toolkit } from "effect/ai"
import type { StoredEvent, Usage } from "@xandreed/core"
import type { SkillId } from "../skill/skill.entity.js"
import type { ToolCallStart, ToolParamsPiece } from "../turn/model-answer.entity.js"
import type { ModelToolCall, OwnTools, ToolExecution, ToolNeeds } from "../turn/tool-call.entity.functions.js"
import type { BoundErasedTool, FreerReqCarrier } from "./freer.entity.js"
import type { PromptPartId } from "./prompt-part.entity.js"

/**
 * Summary of an attached Tier-1 `Capability` surfaced by `inspectAgent(spec)`.
 *
 * @public
 */
export interface InspectedCapabilityInfo {
  readonly id: string
  readonly description: string
  readonly meta: unknown
  readonly toolNames: ReadonlyArray<string>
  readonly promptPartIds: ReadonlyArray<PromptPartId>
}

/**
 * Static governance floor summary surfaced by `inspectAgent(spec)` when an agent was created by an `EnterpriseAgentSdk`
 * with a non-bypassable `enforced` policy (`SealedFloor`).
 *
 * @public
 */
export interface InspectedEnforcedFloor {
  readonly sdkNamespace: string
  readonly policyId: string
  readonly hardMaxSteps: Option.Option<number>
  readonly maxTurnSpendUsd: Option.Option<number>
  readonly criticalToolApproval: boolean
  readonly interceptorLabels: {
    readonly prompt: ReadonlyArray<string>
    readonly infer: ReadonlyArray<string>
    readonly tool: ReadonlyArray<string>
  }
}

/**
 * Default maximum number of model steps a loop topology takes per turn when `maxSteps` is omitted.
 *
 * @public
 */
export const DEFAULT_MAX_STEPS = 8

/**
 * Session isolation mode for a `step.subturn(...)` execution (`"child"` creates a fresh child session with `parent`
 * set to the caller; `"branch"` forks the caller's journal history).
 *
 * @public
 */
export const IsolationMode = Schema.Literals(["child", "branch"])
export type IsolationMode = typeof IsolationMode.Type

/**
 * How an interpreted turn ended: `completed` when the model answered without requesting tools, or `step-cap` when the
 * turn reached the loop's `maxSteps` (after running its optional `stepCapNote` courtesy summary).
 *
 * @public
 */
export const AgentOutcome = Schema.Literals(["completed", "step-cap"])
export type AgentOutcome = typeof AgentOutcome.Type

/**
 * Why `interpretAgent` or a `StepBackend` failed to complete a turn.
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
 * Typed failure of an `interpretAgent` or `StepBackend` call (`ADR 0053`). `cause` retains the underlying failure value
 * (for example, an `AiError` carrying a `ModelSpendExceeded` refusal, a `SessionRefused`, or a `MemoryFailure`) without
 * stringifying stack traces.
 *
 * @public
 */
export class AgentEngineError extends Schema.TaggedError<AgentEngineError>()("AgentEngineError", {
  reason: AgentEngineErrorReason,
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/**
 * Structural skill-set source accepted by `agent(name).init({ skills })`: any `SkillSet` built by `skills(base, ...list)`
 * satisfies this shape without coupling the engine contract to a plugin folder.
 *
 * @public
 */
export interface AgentSkillSource<Tools extends Record<string, Tool.Any>> {
  readonly toolkit?: Toolkit.Toolkit<Tools>
  readonly skillIds?: ReadonlyArray<SkillId>
  readonly catalogue: string
  readonly offered: (journal: ReadonlyArray<StoredEvent>) => Toolkit.Toolkit<Tools>
}

/**
 * Structural zero-layer Freer skill-set source accepted by `agent(name).init({ skills })`: built by
 * `freerSkills(baseTools, ...skills)`, carrying `DefinedFreerTool` implementations internally while lifting only
 * underlying port requirements `Req` into `AgentSpec`.
 *
 * @public
 */
export interface AgentFreerSkillSource<
  Tools extends Record<string, Tool.Any>,
  out Req = never,
> extends FreerReqCarrier<Req> {
  readonly _tag: "FreerSkillSet"
  readonly catalogue: string
  readonly skillIds: ReadonlyArray<SkillId>
  readonly baseToolNames: ReadonlyArray<string>
  readonly toolkit: Toolkit.Toolkit<Tools>
  readonly resolveOffered: (
    journal: ReadonlyArray<StoredEvent>,
  ) => Effect.Effect<Toolkit.WithHandler<Record<string, BoundErasedTool>>, never, Req>
}

/**
 * Every Effect service required to execute an Effect AI `Toolkit<Tools>` or `AgentSkillSource<Tools>`: its tool
 * handlers, every service its tools declare in `dependencies` (excluding `CurrentTurn`, which Tier 2 supplies), and any
 * schema parameter-encoding services.
 *
 * @public
 */
export type AgentServices<Tools extends Record<string, Tool.Any>> =
  | Effect.Services<Toolkit.Toolkit<Tools>>
  | ToolNeeds<Tools>
  | Tool.ParametersEncodingServices<Tools[keyof Tools]>

/**
 * Compile-time guard refusing a `Toolkit` or `SkillSet` whose tools were widened to `Tool.Any`.
 *
 * @public
 */
export type OwnAgentTools<Tools extends Record<string, Tool.Any>> = OwnTools<Tools>

/**
 * One tool exported by Tier 2 as JSON Schema plus an Effect execution callback (`R = never, E = never`), ready to hand
 * to a Tier 3 `StepBackend` without losing `CurrentTurn`, `.aroundTool`, `SentWhole`, argument-truncation recovery, or
 * `tool.call` telemetry.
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
 * Single-step model generation input passed to an Effect-based `ForeignStepBackendDriver`.
 *
 * @public
 */
export interface DriverStepRequest {
  readonly system: Option.Option<string>
  readonly records: ReadonlyArray<StoredEvent>
  readonly tailNote: Option.Option<string>
  readonly tools: ReadonlyArray<BridgedTool>
  readonly toolsCallable: boolean
  readonly onText?: (piece: string) => Effect.Effect<void>
  readonly onReasoning?: (piece: string) => Effect.Effect<void>
  readonly onToolStart?: (call: ToolCallStart) => Effect.Effect<void>
  readonly onToolParams?: (piece: ToolParamsPiece) => Effect.Effect<void>
}

/**
 * Single-step model generation reply returned by a `ForeignStepBackendDriver` or `promiseForeignStepBackend`.
 *
 * @public
 */
export interface DriverStepReply {
  readonly text: string
  readonly toolCalls?: ReadonlyArray<ModelToolCall>
  readonly usage?: Usage
}

/**
 * Prompt-part metadata entry extracted statically by `inspectAgent(spec)`.
 *
 * @public
 */
export interface InspectedPromptPartInfo {
  readonly id: PromptPartId
  readonly summary: string
  readonly autoMatch: boolean
}
