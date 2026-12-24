import type { Effect, Option } from "effect"
import type { Prompt, Toolkit } from "effect/ai"
import type { OpenSession, SessionId, StoredDraft, StoredEvent, TurnStop, Usage } from "@xandreed/core"
import type { MediaAttachment } from "../media/media.entity.js"
import type { Shown } from "../render/render.entity.functions.js"
import type { RunningTurn } from "../turn/current-turn.port.js"
import type { ToolCallStart, ToolParamsPiece } from "../turn/model-answer.entity.js"
import type { ModelToolCall } from "../turn/tool-call.entity.functions.js"
import type { AgentEngineError, AgentOutcome, BridgedTool, IsolationMode } from "./engine.entity.js"
import type { BoundErasedTool } from "./freer.entity.js"
import type {
  DrainedSteer,
  PromptTicket,
  StepToolOutcome,
} from "./step-algebra.entity.js"

/**
 * Initialization payload handed to `StepBackend.openTurn` when Tier 2 starts an agent turn.
 *
 * @public
 */
export interface StepBackendTurnInit {
  readonly session: Option.Option<SessionId>
  readonly openSession?: Option.Option<OpenSession>
  readonly owner: string
  readonly message: string
  readonly extraMessages?: ReadonlyArray<string>
  readonly initialDraft?: Option.Option<StoredDraft>
  readonly attachments: ReadonlyArray<MediaAttachment>
}

/**
 * Single-step model inference request dispatched from Tier 2 (`interpretAgent`) to a Tier 3 `StepBackend`.
 *
 * @public
 */
export interface BackendInferInput {
  readonly stepSeq: number
  readonly opFingerprint: string
  readonly prompt: PromptTicket
  readonly toolkit: Toolkit.WithHandler<Record<string, BoundErasedTool>>
  readonly bridgedTools: ReadonlyArray<BridgedTool>
  readonly toolChoice: "auto" | "none"
  readonly onText: (delta: string) => Effect.Effect<void>
  readonly onReasoning: (delta: string) => Effect.Effect<void>
  readonly onToolStart: (call: ToolCallStart) => Effect.Effect<void>
  readonly onToolParams: (piece: ToolParamsPiece) => Effect.Effect<void>
}

/**
 * Single-step model inference reply returned by a Tier 3 `StepBackend` (and committed to the turn's journal by the
 * backend).
 *
 * @public
 */
export interface BackendInferOutput {
  readonly text: string
  readonly calls: ReadonlyArray<ModelToolCall>
  readonly usage: Option.Option<Usage>
}

/**
 * Callback constructed by Tier 2 that executes one `ModelToolCall` through `.aroundTool`, `CurrentTurn`, argument
 * truncation checks, and `tool.call` spans, returning both its `StepToolOutcome` and its ready-to-append `StoredDraft`.
 *
 * @public
 */
export type BackendToolRunner = (
  call: ModelToolCall,
) => Effect.Effect<
  {
    readonly outcome: StepToolOutcome
    readonly draft: StoredDraft
  },
  AgentEngineError
>

/**
 * Batch tool-execution request dispatched from Tier 2 to a Tier 3 `StepBackend`: the backend runs `executeOne` up to
 * `concurrency` at a time and appends the resulting `StoredDraft`s in exact `calls[]` index order (`Law D3`).
 *
 * @public
 */
export interface BackendExecuteToolsInput {
  readonly stepSeq: number
  readonly opFingerprint: string
  readonly calls: ReadonlyArray<ModelToolCall>
  readonly concurrency: number
  readonly executeOne: BackendToolRunner
}

/**
 * Scoped per-turn handle returned by `StepBackend.openTurn`: abstracts journal storage, `Memory.context` projection,
 * single-step inference, ordered tool commits, steer draining, and child/branch subturn session creation.
 *
 * @public
 */
export interface StepBackendTurn {
  readonly sessionId: Option.Option<SessionId>
  readonly runningTurn: RunningTurn
  /** When `Some`, Tier 2 races `Infer` and `ExecuteTools` against external `Sessions.cancel` or lease expiry. */
  readonly closed: Option.Option<Effect.Effect<TurnStop>>
  /** `true` when wire model providers hold/settle `ModelSpend` directly; `false` when Tier 2 enforces `ModelSpend`. */
  readonly providerChargesSpend: boolean
  readonly records: Effect.Effect<ReadonlyArray<StoredEvent>, AgentEngineError>
  readonly append: (draft: StoredDraft) => Effect.Effect<StoredEvent, AgentEngineError>
  readonly contextMessages: Effect.Effect<ReadonlyArray<Prompt.MessageEncoded>, AgentEngineError>
  readonly inferStep: (input: BackendInferInput) => Effect.Effect<BackendInferOutput, AgentEngineError>
  readonly executeToolsStep: (
    input: BackendExecuteToolsInput,
  ) => Effect.Effect<ReadonlyArray<StepToolOutcome>, AgentEngineError>
  readonly drainSteersStep: () => Effect.Effect<ReadonlyArray<DrainedSteer>, AgentEngineError>
  readonly prepareSubturnSession: (request: {
    readonly mode: IsolationMode
    readonly owner: string
  }) => Effect.Effect<Option.Option<SessionId>, AgentEngineError>
}

/**
 * Input passed to `interpretAgent(spec, input)` on the Effect 4.0.7 Middle Runtime.
 *
 * @public
 */
export interface InterpretAgentInput {
  readonly message?: string
  /** Extra waiting user messages to append into the turn right behind `message` / `draft`. */
  readonly messages?: ReadonlyArray<string>
  /** Optional custom initial conversation draft (such as `taskReport(report)`) in place of `userMessage(message)`. */
  readonly draft?: StoredDraft
  readonly session?: SessionId
  /** Optional already-opened `OpenSession` (such as a background `TaskRun`'s child session). */
  readonly openSession?: OpenSession
  readonly owner?: string
  readonly attachments?: ReadonlyArray<MediaAttachment>
  /** Optional single-process host steer queue drained alongside `StepBackendTurn.drainSteersStep`. */
  readonly drainSteers?: Effect.Effect<ReadonlyArray<string>>
  readonly onText?: (piece: string) => Effect.Effect<void>
  readonly onReasoning?: (piece: string) => Effect.Effect<void>
  readonly onToolStart?: (call: ToolCallStart) => Effect.Effect<void>
  readonly onToolParams?: (piece: ToolParamsPiece) => Effect.Effect<void>
}

/**
 * Turn result returned by `interpretAgent(spec, input)`, carrying the final outcome, reply text, step and tool counts,
 * folded `ui` views, stored journal records, session id, accumulated usage, and final immutable `State`.
 *
 * @public
 */
export interface InterpretedTurnResult<State = void> {
  readonly outcome: AgentOutcome
  readonly text: string
  readonly steps: number
  readonly toolCalls: number
  readonly views: ReadonlyArray<Shown>
  readonly records: ReadonlyArray<StoredEvent>
  readonly session: Option.Option<SessionId>
  readonly usage: Option.Option<Usage>
  readonly state: State
}
