import { Schema } from "effect"
import type { Effect, Option } from "effect"
import type { Tool } from "effect/ai"
import type { SessionId, StoredEvent, Usage } from "@xandreed/core"
import type { ToolCallStart, ToolParamsPiece } from "../turn/model-answer.entity.js"
import type { ModelToolCall } from "../turn/tool-call.entity.functions.js"
import type {
  AgentDefinition,
  AgentEngineError,
  AgentRunInput,
  AgentRunResult,
  AgentServices,
  BridgedTool,
  OwnAgentTools,
} from "./engine.entity.js"
import type { PromptPartId } from "./prompt-part.entity.js"

/**
 * How an isolated sub-plan (`planIsolated`) separates its timeline from the surrounding session: `child` opens a new
 * child session (`parent`), while `branch` forks the parent conversation at its last closed turn (`Sessions.fork`).
 *
 * @public
 */
export const IsolationMode = Schema.Literals(["child", "branch"])
export type IsolationMode = typeof IsolationMode.Type

/**
 * Summary of one modular prompt part reified inside a `PlanAst` `Turn` node for static inspection (`inspectPlan`).
 *
 * @public
 */
export interface PlanPromptPartInfo {
  readonly id: PromptPartId
  readonly summary: string
  readonly autoMatch: boolean
}

/**
 * Reified Free Algebra syntax tree (`ADR 0053`) describing an `AgentPlan` before any interpreter (`Layer<AgentEngine>`)
 * or IO runs. Pure catamorphisms such as `inspectPlan` fold this AST to compute worst-case step bounds, concurrency,
 * spend-cap trees, session isolations, and required tools/prompt-parts statically.
 *
 * @public
 */
export type PlanAst =
  | { readonly _tag: "Pure" }
  | {
    readonly _tag: "Turn"
    readonly agentName: Option.Option<string>
    readonly baseTools: ReadonlyArray<string>
    readonly hasSkills: boolean
    readonly promptParts: ReadonlyArray<PlanPromptPartInfo>
    readonly maxSteps: Option.Option<number>
  }
  | {
    readonly _tag: "Map"
    readonly label: Option.Option<string>
    readonly inner: PlanAst
  }
  | {
    readonly _tag: "Chain"
    readonly label: Option.Option<string>
    readonly first: PlanAst
    readonly next: Option.Option<PlanAst>
  }
  | {
    readonly _tag: "All"
    readonly concurrency: number
    readonly branches: ReadonlyArray<PlanAst>
  }
  | {
    readonly _tag: "WithBudget"
    readonly totalUsd: number
    readonly inner: PlanAst
  }
  | {
    readonly _tag: "Isolated"
    readonly mode: IsolationMode
    readonly inner: PlanAst
  }
  | {
    readonly _tag: "AroundTools"
    readonly label: Option.Option<string>
    readonly inner: PlanAst
  }

/**
 * Static profile produced by folding a `PlanAst` with `inspectPlan` (`ADR 0053`) prior to providing any interpreter.
 *
 * @public
 */
export interface PlanInspection {
  readonly turnCount: number
  /** Exact upper bound of model steps when every `Turn` declares `maxSteps`, else `Option.none()`. */
  readonly maxStepsBound: Option.Option<number>
  readonly maxParallelism: number
  readonly budgetCapsUsd: ReadonlyArray<number>
  readonly rootBudgetUsd: Option.Option<number>
  readonly baseTools: ReadonlyArray<string>
  readonly usesSkills: boolean
  readonly promptParts: ReadonlyArray<PlanPromptPartInfo>
  readonly isolations: ReadonlyArray<IsolationMode>
}

/**
 * Tool-call envelope seen by an ambient `PlanToolMiddleware` (`planAround`, `ADR 0053`), variance-compatible with every
 * `WrappedToolCall<Tools, Name>` across heterogeneous `Turn` nodes in an `AgentPlan`.
 *
 * @public
 */
export interface PlanWrappedToolCall {
  readonly name: string
  readonly tool: Tool.Any
  readonly params: unknown
  readonly id: Option.Option<string>
}

/**
 * Ambient Kleisli tool middleware carried down a `PlanAst` subtree by `planAround` so tool interception distributes
 * algebraically over `Chain`, `All`, `WithBudget`, and `Isolated`.
 *
 * @public
 */
export type PlanToolMiddleware = <A, E, R>(
  run: Effect.Effect<A, E, R>,
  call: PlanWrappedToolCall,
) => Effect.Effect<A, E, R>

/**
 * Interpreter environment threaded through `AgentPlan.interpret` by `runPlan` (`ADR 0053`).
 *
 * @public
 */
export interface PlanEnv {
  readonly engine: {
    readonly run: <Tools extends Record<string, Tool.Any>>(
      agent: AgentDefinition<Tools> & OwnAgentTools<Tools>,
      input: AgentRunInput<Tools>,
    ) => Effect.Effect<AgentRunResult, AgentEngineError, AgentServices<Tools>>
  }
  readonly session: Option.Option<SessionId>
  readonly owner: Option.Option<string>
  readonly around: Option.Option<PlanToolMiddleware>
}

/**
 * Typed Free Algebra program over agent turns (`ADR 0053`): pairs an inspectable `PlanAst` syntax tree (`ast`) with
 * its polymorphic interpreter fold (`interpret`), keeping every tool, session, and ledger dependency in Effect's `R`
 * channel until an implementation `Layer` is provided.
 *
 * @public
 */
export interface AgentPlan<out A, out R = never> {
  readonly ast: PlanAst
  readonly interpret: (env: PlanEnv) => Effect.Effect<A, AgentEngineError, R>
}

/**
 * Options passed to `runPlan(plan, options)` when interpreting an `AgentPlan`.
 *
 * @public
 */
export interface RunPlanOptions {
  readonly session?: SessionId
  readonly owner?: string
}

/**
 * Primitive single-step model request handed to an `AgentStepDriver` (`engineFromStepDriver`, `ADR 0053`): Efferent's
 * turn-algebra fold resolves session records, progressive `skills`, cache-stable `system`, auto-matched `promptParts`
 * (`tailNote`), `CurrentTurn`, `aroundTools`, and `stepCapNote`, leaving only this one step functor for custom or
 * foreign-SDK implementations to supply.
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
 * Primitive single-step model reply returned by an `AgentStepDriver` (`ADR 0053`).
 *
 * @public
 */
export interface DriverStepReply {
  readonly text: string
  readonly toolCalls?: ReadonlyArray<ModelToolCall>
  readonly usage?: Usage
}

/**
 * Effectful step-functor interpreter (`engineFromStepDriver`, `ADR 0053`): implements the single primitive `GenerateStep`
 * operation while inheriting Efferent's complete turn, skill, prompt-part, view, approval, and conformance algebra.
 *
 * @public
 */
export interface AgentStepDriver {
  readonly generateStep: (request: DriverStepRequest) => Effect.Effect<DriverStepReply, AgentEngineError>
}
