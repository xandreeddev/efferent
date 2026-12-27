import { Schema } from "effect"
import type { Context, Effect, Option, Pipeable } from "effect"
import type { Prompt, Tool, Toolkit } from "effect/ai"
import type { ModelSpend, ModelSpendExceeded, SessionId, StoredDraft, StoredEvent, Usage } from "@xandreed/core"
import type { ApprovalRequest } from "../approval/approval.entity.js"
import type { Approval } from "../approval/approval.port.js"
import type { MediaAttachment } from "../media/media.entity.js"
import type { QueueId } from "../queue/queue.entity.js"
import type { Shown } from "../render/render.entity.functions.js"
import type { View, ViewId } from "../render/render.entity.js"
import type { SkillId } from "../skill/skill.entity.js"
import type { CurrentTurn } from "../turn/current-turn.port.js"
import type { ModelToolCall, OwnTools } from "../turn/tool-call.entity.functions.js"
import type { ToolRiskLevel } from "../turn/tool-risk.entity.js"
import type {
  AnyCapability,
  DisjointTools,
  FacetsOfTuple,
  ReqOfTuple,
  RequireFacets,
  SimplifyRecord,
  SimplifyTools,
  ToolsOfTuple,
} from "./capability.entity.js"
import type {
  AgentEngineError,
  AgentFreerSkillSource,
  AgentOutcome,
  AgentServices,
  AgentSkillSource,
  InspectedCapabilityInfo,
  InspectedEnforcedFloor,
  InspectedPromptPartInfo,
  IsolationMode,
} from "./engine.entity.js"
import type {
  BoundErasedTool,
  DefinedFreerTool,
  FreerApprovalOutcome,
  FreerOp,
  FreerPortOps,
  FreerReqCarrier,
  FreerStateOps,
  FreerToolsMap,
  FreerToolsReq,
  ReqOfGenerator,
  RunEffectPacket,
  StateOpPacket,
} from "./freer.entity.js"
import type { PromptPartId, PromptPartSource } from "./prompt-part.entity.js"

/**
 * Branded identifier of a step's assembled prompt ticket (`AssemblePrompt`).
 *
 * @public
 */
export const PromptTicketId = Schema.Trimmed.check(Schema.isNonEmpty()).pipe(Schema.brand("PromptTicketId"))
export type PromptTicketId = typeof PromptTicketId.Type

/**
 * Branded identifier of a crash-resumable durable execution run (`durableReplayStepBackend`).
 *
 * @public
 */
export const DurableRunId = Schema.Trimmed.check(Schema.isNonEmpty()).pipe(Schema.brand("DurableRunId"))
export type DurableRunId = typeof DurableRunId.Type

/**
 * Closed set of the 10 orthogonal opcodes in Efferent's Free Step Algebra (`StepSig`).
 *
 * @public
 */
export const StepOpTag = Schema.Literals([
  "AssemblePrompt",
  "Infer",
  "ExecuteTools",
  "DrainSteers",
  "EmitView",
  "LoadPromptPart",
  "Subturn",
  "ReadState",
  "RecordNote",
  "Finish",
])
export type StepOpTag = typeof StepOpTag.Type

/**
 * Assembled prompt envelope produced by `step.assemblePrompt()` and inspectable/transformable by `.aroundPrompt`.
 *
 * @public
 */
export interface PromptTicket {
  readonly ticketId: PromptTicketId
  readonly step: number
  /** Byte-frozen base system prompt + fixed skill & prompt-part catalogues (Zone 0). */
  readonly system: Option.Option<string>
  /** Conversation history projected by `Memory.context` (Zone 1). */
  readonly messages: ReadonlyArray<Prompt.MessageEncoded>
  /** Transient tail notes for this step only (auto-matched prompt parts, `.aroundPrompt` RAG notes, `extraTailNote`). */
  readonly tailNotes: ReadonlyArray<string>
  /** Tool names unlocked at this step of the journal. */
  readonly offeredToolNames: ReadonlyArray<string>
}

/**
 * Options passed to `step.assemblePrompt(options?)`.
 *
 * @public
 */
export interface AssemblePromptInput {
  readonly extraTailNote?: string
}

/**
 * Input passed to `step.infer(prompt, options?)` and `.aroundInfer`.
 *
 * @public
 */
export interface StepInferRequest {
  readonly prompt: PromptTicket
  readonly toolChoice?: "auto" | "none"
  /** When `"return"`, `ModelSpendExceeded` refusals return in `spendRefused` instead of failing the turn. */
  readonly onRefusal?: "fail-turn" | "return"
}

/**
 * Reply returned by `step.infer(prompt, options?)`.
 *
 * @public
 */
export interface StepInferReply {
  readonly text: string
  readonly calls: ReadonlyArray<ModelToolCall>
  readonly usage: Option.Option<Usage>
  readonly spendRefused: Option.Option<ModelSpendExceeded>
}

/**
 * Value-typed outcome of one tool invocation in `ExecuteTools` or `.aroundTool` — errors and refusals are values, never
 * thrown exceptions.
 *
 * @public
 */
export type StepToolOutcome =
  | {
    readonly _tag: "Executed"
    readonly callId: string
    readonly name: string
    readonly output: unknown
    readonly whole: boolean
  }
  | {
    readonly _tag: "Failed"
    readonly callId: string
    readonly name: string
    readonly error: unknown
    readonly whole: boolean
  }
  | {
    readonly _tag: "Refused"
    readonly callId: string
    readonly name: string
    readonly message: string
  }

/**
 * Options for `step.executeTools(calls, options?)`.
 *
 * @public
 */
export interface ExecuteToolsOptions {
  readonly concurrency?: number
}

/**
 * One mid-turn user steer claimed from the session queue by `step.drainSteers()`.
 *
 * @public
 */
export interface DrainedSteer {
  readonly queueId: QueueId
  readonly text: string
  readonly seq: number
}

/**
 * Out-of-band UI view or live progress packet emitted by `step.emitView(packet)` (Law D5: 0 prompt tokens).
 *
 * @public
 */
export type ViewPacket =
  | {
    readonly kind: "view"
    readonly id: ViewId
    readonly view: View
  }
  | {
    readonly kind: "progress"
    readonly id: ViewId
    readonly done: number
    readonly total?: number
  }

/**
 * Options for `step.loadPromptPart(part, persistence?)`.
 *
 * @public
 */
export interface LoadPromptPartOpInput {
  readonly part: PromptPartId
  readonly persistence?: "turn-tail" | "journal"
}

/**
 * Request passed to `step.subturn(request)` to run an isolated `"child"` or `"branch"` sub-agent under an optional
 * hierarchical `budgetUsd` spend cap (`scopedModelSpend`).
 *
 * @public
 */
export interface SubturnRequest<SubReq = never, HasBudget extends boolean = boolean> {
  readonly mode: IsolationMode
  readonly spec: AnyAgentSpec<SubReq>
  readonly message: string
  readonly budgetUsd?: HasBudget extends true ? number : undefined
}

/**
 * Non-aborting result returned by `step.subturn(...)`: if a child subturn exhausts its `budgetUsd` cap, `outcome` is
 * `"budget-exhausted"` so sibling subturns and the parent synthesis step continue cleanly.
 *
 * @public
 */
export interface SubturnOutcome {
  readonly outcome: "completed" | "step-cap" | "budget-exhausted"
  readonly text: string
  readonly steps: number
  readonly toolCalls: number
  readonly session: Option.Option<SessionId>
  readonly views: ReadonlyArray<Shown>
  readonly usage: Option.Option<Usage>
}

/**
 * Deterministic snapshot returned by `step.readState()`.
 *
 * @public
 */
export interface TurnStateSnapshot<State> {
  readonly state: State
  readonly stepCount: number
  readonly toolCallCount: number
  readonly activeTools: ReadonlyArray<string>
  readonly loadedSkills: ReadonlyArray<SkillId>
  readonly loadedPromptParts: ReadonlyArray<PromptPartId>
  readonly grants: ReadonlyArray<string>
  readonly settledUsd: Option.Option<number>
}

/**
 * Transient host note or custom stored draft recorded by `step.recordNote(packet)`.
 *
 * @public
 */
export type NotePacket =
  | { readonly kind: "host-note"; readonly text: string }
  | { readonly kind: "draft"; readonly draft: StoredDraft }

/**
 * Terminal value returned by `step.finish(outcome, text)` to conclude a turn loop.
 *
 * @public
 */
export interface TurnExit {
  readonly _tag: "TurnExit"
  readonly outcome: AgentOutcome
  readonly text: string
}

/**
 * Tier 2 interpreter interface over the 10 primitive `StepSig` operations.
 *
 * @public
 */
export interface StepOpInterpreter<State> {
  readonly assemblePrompt: (input: AssemblePromptInput) => Effect.Effect<PromptTicket, AgentEngineError>
  readonly infer: (input: StepInferRequest) => Effect.Effect<StepInferReply, AgentEngineError>
  readonly executeTools: (
    calls: ReadonlyArray<ModelToolCall>,
    options: ExecuteToolsOptions,
  ) => Effect.Effect<ReadonlyArray<StepToolOutcome>, AgentEngineError>
  readonly drainSteers: () => Effect.Effect<ReadonlyArray<DrainedSteer>, AgentEngineError>
  readonly emitView: (packet: ViewPacket) => Effect.Effect<void, AgentEngineError>
  readonly loadPromptPart: (input: LoadPromptPartOpInput) => Effect.Effect<boolean, AgentEngineError>
  readonly subturn: <SubReq>(
    request: {
      readonly mode: IsolationMode
      readonly spec: AnyAgentSpec<SubReq>
      readonly message: string
      readonly budgetUsd?: number
    },
  ) => Effect.Effect<SubturnOutcome, AgentEngineError, SubReq>
  readonly readState: () => Effect.Effect<TurnStateSnapshot<State>, AgentEngineError>
  readonly recordNote: (packet: NotePacket) => Effect.Effect<void, AgentEngineError>
  readonly finish: (outcome: AgentOutcome, text: string) => Effect.Effect<TurnExit, AgentEngineError>
}

/**
 * Coyoneda packet representing one of the 10 Free `StepSig` operations, covariant in `Req` with zero type casts.
 *
 * @public
 */
export interface StepOpPacket<State, out Req = never> extends FreerReqCarrier<Req> {
  readonly _tag: "StepOp"
  readonly op: StepOpTag
  readonly execute: (interpreter: StepOpInterpreter<State>) => Effect.Effect<void, AgentEngineError, Req>
}

/**
 * Any packet yielded inside a `customLoop` or lowered `LoopTopology`.
 *
 * @public
 */
export type StepProgramPacket<State, Req = never> =
  | StepOpPacket<State, Req>
  | StateOpPacket<State>
  | RunEffectPacket<Req>

/**
 * Free Step Algebra DSL (`step`) handed to `customLoop(..., function* (step) { ... })`.
 *
 * @public
 */
export interface StepDsl<State> extends FreerPortOps {
  readonly state: FreerStateOps<State>
  readonly assemblePrompt: (input?: AssemblePromptInput) => FreerOp<StepOpPacket<State>, PromptTicket>
  readonly infer: (
    prompt: PromptTicket,
    options?: { readonly toolChoice?: "auto" | "none"; readonly onRefusal?: "fail-turn" | "return" },
  ) => FreerOp<StepOpPacket<State>, StepInferReply>
  readonly executeTools: (
    calls: ReadonlyArray<ModelToolCall>,
    options?: ExecuteToolsOptions,
  ) => FreerOp<StepOpPacket<State>, ReadonlyArray<StepToolOutcome>>
  readonly drainSteers: () => FreerOp<StepOpPacket<State>, ReadonlyArray<DrainedSteer>>
  readonly emitView: (packet: ViewPacket) => FreerOp<StepOpPacket<State>, void>
  readonly loadPromptPart: (
    part: PromptPartId,
    persistence?: "turn-tail" | "journal",
  ) => FreerOp<StepOpPacket<State>, boolean>
  readonly subturn: {
    <SubReq>(request: {
      readonly mode: IsolationMode
      readonly spec: AnyAgentSpec<SubReq>
      readonly message: string
      readonly budgetUsd: number
    }): FreerOp<StepOpPacket<State, SubReq | ModelSpend>, SubturnOutcome>
    <SubReq>(request: {
      readonly mode: IsolationMode
      readonly spec: AnyAgentSpec<SubReq>
      readonly message: string
      readonly budgetUsd?: undefined
    }): FreerOp<StepOpPacket<State, SubReq>, SubturnOutcome>
  }
  readonly readState: () => FreerOp<StepOpPacket<State>, TurnStateSnapshot<State>>
  readonly recordNote: (packet: NotePacket) => FreerOp<StepOpPacket<State>, void>
  readonly finish: (outcome: AgentOutcome, text: string) => FreerOp<StepOpPacket<State>, TurnExit>
}

/**
 * Pure data guard predicates for `stateGraphLoop` (`Exploration B` finite Mealy state-machine AST).
 *
 * @public
 */
export type StateGraphGuard =
  | { readonly _tag: "NoToolCalls" }
  | { readonly _tag: "HasToolCalls" }
  | { readonly _tag: "StepAtLeast"; readonly bound: number }
  | { readonly _tag: "ToolSucceeded"; readonly toolName: string }
  | { readonly _tag: "SteersDrained" }

/**
 * Transition edge in a `StateGraphTopology`.
 *
 * @public
 */
export interface StateGraphTransition<Q extends string = string> {
  readonly when: StateGraphGuard
  readonly to: Q
}

/**
 * Node of a finite-state `StateGraphTopology` (`stateGraphLoop`), 100% statically inspectable before execution.
 *
 * @public
 */
export type StateGraphNode<Q extends string = string> =
  | {
    readonly _tag: "InferStepNode"
    readonly toolChoice?: "auto" | "none"
    readonly extraTailNote?: string
    readonly transitions: ReadonlyArray<StateGraphTransition<Q>>
    readonly fallbackTo: Q
  }
  | {
    readonly _tag: "ExecuteToolsNode"
    readonly concurrency?: number
    readonly transitions?: ReadonlyArray<StateGraphTransition<Q>>
    readonly to: Q
  }
  | {
    readonly _tag: "DrainSteersNode"
    readonly transitions?: ReadonlyArray<StateGraphTransition<Q>>
    readonly to: Q
  }
  | {
    readonly _tag: "TerminalNode"
    readonly outcome: AgentOutcome
  }

/**
 * Closed static loop topology AST (`reactLoop`, `parallelReadsSequentialWrites`, `stateGraphLoop`), independent of
 * turn-local `State` and statically inspectable via `inspectAgent`.
 *
 * @public
 */
export type StaticLoopTopology =
  | {
    readonly _tag: "ReactTopology"
    readonly maxSteps: number
    readonly drainSteers: boolean
    readonly stepCapNote: Option.Option<string>
  }
  | {
    readonly _tag: "ReadWriteTopology"
    readonly readTools: ReadonlyArray<string>
    readonly readConcurrency: number
    readonly maxSteps: number
    readonly drainSteers: boolean
    readonly stepCapNote: Option.Option<string>
    readonly writeView: Option.Option<{ readonly id: ViewId; readonly title: string }>
  }
  | {
    readonly _tag: "StateGraphTopology"
    readonly initialState: string
    readonly maxTransitions: number
    readonly states: Readonly<Record<string, StateGraphNode<string>>>
  }

/**
 * Staged Hybrid Loop Topology AST (`Exploration C`): supports 1-line closed static topologies (`reactLoop`,
 * `parallelReadsSequentialWrites`, `stateGraphLoop`) and full imperative `customLoop(function* (step))` generators that
 * lower homomorphically into the exact same `StepProgramPacket` stream.
 *
 * @public
 */
export type LoopTopology<State = void, Req = never> =
  | StaticLoopTopology
  | {
    readonly _tag: "CustomLoopTopology"
    readonly maxSteps: number
    readonly maxSubturns: number
    readonly build: (step: StepDsl<State>) => Generator<StepProgramPacket<State, Req>, TurnExit, unknown>
  }

/**
 * Lifecycle events observable by passive co-algebraic `.on(event, handler)` listeners.
 *
 * @public
 */
export interface AgentLifecycleEvents {
  readonly TurnStarted: {
    readonly sessionId: Option.Option<SessionId>
    readonly owner: string
    readonly request: string
  }
  readonly PromptAssembled: {
    readonly step: number
    readonly system: Option.Option<string>
    readonly tailNotes: ReadonlyArray<string>
    readonly offeredTools: ReadonlyArray<string>
  }
  readonly TextDelta: {
    readonly step: number
    readonly delta: string
  }
  readonly ReasoningDelta: {
    readonly step: number
    readonly delta: string
  }
  readonly ToolStarted: {
    readonly step: number
    readonly callId: string
    readonly toolName: string
  }
  readonly ToolFinished: {
    readonly step: number
    readonly callId: string
    readonly toolName: string
    readonly outcome: "Executed" | "Failed" | "Refused"
    readonly durationMs: number
  }
  readonly TurnEnded: {
    readonly sessionId: Option.Option<SessionId>
    readonly outcome: AgentOutcome
    readonly text: string
    readonly steps: number
    readonly toolCalls: number
    readonly records: ReadonlyArray<StoredEvent>
  }
}

/** @public */
export type AgentLifecycleEventName = keyof AgentLifecycleEvents

/**
 * Compile-time guard prohibiting `.on()` observers from touching `CurrentTurn` (Law D5).
 *
 * @public
 */
export type ForbidCurrentTurn<R> = [Extract<R, CurrentTurn>] extends [never]
  ? unknown
  : "Observers (.on) are passive co-algebraic sinks and cannot require CurrentTurn; use .aroundTool or .loop instead"

/**
 * Registered `.on()` observer entry stored on an `AgentSpec`.
 *
 * @public
 */
export interface AgentObserverEntry<out Req = never> {
  readonly event: AgentLifecycleEventName
  readonly handle: <K extends AgentLifecycleEventName>(
    event: K,
    payload: AgentLifecycleEvents[K],
  ) => Effect.Effect<void, unknown, Req>
}

/**
 * Input passed to `.init({ setup })` when initializing immutable per-turn `State`.
 *
 * @public
 */
export interface AgentSetupInput {
  readonly sessionId: Option.Option<SessionId>
  readonly owner: string
  readonly request: string
  readonly history: ReadonlyArray<StoredEvent>
  readonly attachments: ReadonlyArray<MediaAttachment>
}

/**
 * Context passed to `.aroundPrompt(function* (prompt, next, ctx) { ... })`.
 *
 * @public
 */
export interface PromptMiddlewareContext<State> extends FreerPortOps {
  readonly state: FreerStateOps<State>
}

/**
 * Context passed to `.aroundInfer(function* (req, next, ctx) { ... })`.
 *
 * @public
 */
export interface InferMiddlewareContext<State> extends FreerPortOps {
  readonly state: FreerStateOps<State>
}

/**
 * Context passed to `.aroundTool(..., function* (call, next, ctx) { ... })`: provides pure value refusal (`ctx.refuse`),
 * standing-grant `ctx.approve`, UI `ctx.emitView`, immutable `ctx.state`, and typed `ctx.port` calls.
 *
 * @public
 */
export interface ToolMiddlewareContext<State> extends FreerPortOps {
  readonly state: FreerStateOps<State>
  /** Read the invoked tool's `ToolRisk` annotation (`"read" | "write" | "critical"`), or `Option.none()` if untagged. */
  readonly toolRisk: Option.Option<ToolRiskLevel>
  /** Read any `Context.Service` annotation attached to the invoked tool (`SentWhole`, `ToolRisk`, or org tags). */
  readonly toolAnnotation: <Id, S>(service: Context.Service<Id, S>) => Option.Option<S>
  /** Return a typed `Refused` tool outcome value without throwing an exception. */
  readonly refuse: (message: string) => StepToolOutcome
  /** Check standing journal grants or ask `Approval` under `CurrentTurn`. */
  readonly approve: (request: ApprovalRequest) => FreerOp<RunEffectPacket<Approval>, FreerApprovalOutcome>
  /** Append or replace a `ui`-tagged view record in the turn's journal. */
  readonly emitView: (id: ViewId, view: View) => FreerOp<RunEffectPacket<never>, void>
}

/**
 * Narrowed tool call inspected by `.aroundTool`. When `.aroundTool("giveHint", ...)` targets specific tool names,
 * `params` is statically narrowed to `Tool.Parameters<Tools[Name]>`.
 *
 * @public
 */
export interface InterceptedToolCall<
  Tools extends Record<string, Tool.Any> = Record<string, Tool.Any>,
  Name extends keyof Tools & string = keyof Tools & string,
> {
  readonly id: string
  readonly name: Name
  readonly params: [keyof Tools] extends [never] ? unknown : Tool.Parameters<Tools[Name]>
}

/** @public */
export type MiddlewarePacket<State, Req = never> = StateOpPacket<State> | RunEffectPacket<Req>

/** @public */
export interface PromptInterceptorEntry<State, out Req = never> {
  readonly label: Option.Option<string>
  readonly run: (
    prompt: PromptTicket,
    next: (prompt?: PromptTicket) => FreerOp<RunEffectPacket<never>, PromptTicket>,
    ctx: PromptMiddlewareContext<State>,
  ) => Generator<MiddlewarePacket<State, Req>, PromptTicket, unknown>
}

/** @public */
export interface InferInterceptorEntry<State, out Req = never> {
  readonly label: Option.Option<string>
  readonly run: (
    request: StepInferRequest,
    next: (request?: StepInferRequest) => FreerOp<RunEffectPacket<never>, StepInferReply>,
    ctx: InferMiddlewareContext<State>,
  ) => Generator<MiddlewarePacket<State, Req>, StepInferReply, unknown>
}

/** @public */
export interface ToolInterceptorEntry<State, out Req = never> {
  readonly label: Option.Option<string>
  readonly targetNames: Option.Option<ReadonlyArray<string>>
  readonly run: (
    call: { readonly id: string; readonly name: string; readonly params: unknown },
    next: (call?: { readonly id: string; readonly name: string; readonly params: unknown }) => FreerOp<RunEffectPacket<never>, StepToolOutcome>,
    ctx: ToolMiddlewareContext<State>,
  ) => Generator<MiddlewarePacket<State, Req>, StepToolOutcome, unknown>
}

/**
 * Prompt configuration passed to `.init({ prompts })`: keeps `system` small and cache-frozen while attaching modular
 * progressive `parts` (`promptParts(...)`).
 *
 * @public
 */
export interface AgentPromptsConfig {
  readonly system?: string
  readonly parts?: PromptPartSource
}

/**
 * Internal tool-source union carried by an `AgentSpec`: supports `tools: [defineTool(...)]`, Effect AI `toolkit`,
 * progressive `skills(...)`, or tool-free conversational agents.
 *
 * @public
 */
export type AgentToolBinding<Tools extends Record<string, Tool.Any>, Req = never> =
  | { readonly _tag: "None" }
  | {
    readonly _tag: "FreerTools"
    readonly tools: ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>
    readonly resolve: Effect.Effect<Toolkit.WithHandler<Record<string, BoundErasedTool>>, never, Req>
    readonly allToolkit: Toolkit.Toolkit<Tools>
  }
  | {
    readonly _tag: "EffectToolkit"
    readonly toolkit: Toolkit.Toolkit<Tools>
    readonly resolve: Effect.Effect<Toolkit.WithHandler<Record<string, BoundErasedTool>>, never, Req>
  }
  | {
    readonly _tag: "FreerAndEffectToolkit"
    readonly baseNames: ReadonlyArray<string>
    readonly resolve: Effect.Effect<Toolkit.WithHandler<Record<string, BoundErasedTool>>, never, Req>
  }
  | {
    readonly _tag: "EffectSkills"
    readonly skills: AgentSkillSource<Tools>
    readonly allToolkit: Toolkit.Toolkit<Tools>
    readonly resolveOffered: (
      records: ReadonlyArray<StoredEvent>,
    ) => Effect.Effect<Toolkit.WithHandler<Record<string, BoundErasedTool>>, never, Req>
  }
  | {
    readonly _tag: "FreerSkills"
    readonly skills: AgentFreerSkillSource<Tools, Req>
    readonly resolveOffered: (
      records: ReadonlyArray<StoredEvent>,
    ) => Effect.Effect<Toolkit.WithHandler<Record<string, BoundErasedTool>>, never, Req>
  }

/**
 * Variance-erased view of any sealed `AgentSpec` requiring Effect services `Req` (used by `Subturn` and `interpretAgent`).
 *
 * @public
 */
export interface AnyAgentSpec<out Req = never> {
  readonly _tag: "AgentSpec"
  readonly name: string
  readonly system: Option.Option<string>
  readonly promptParts: Option.Option<PromptPartSource>
  readonly skillCatalogue: Option.Option<string>
  readonly skillIds: ReadonlyArray<SkillId>
  readonly baseToolNames: ReadonlyArray<string>
  readonly usesSkills: boolean
  readonly observers: ReadonlyArray<AgentObserverEntry<Req>>
  readonly interceptorLabels: {
    readonly prompt: ReadonlyArray<string>
    readonly infer: ReadonlyArray<string>
    readonly tool: ReadonlyArray<string>
  }
  readonly topology: LoopTopology<any, Req>
  readonly instantiate: (setupInput: AgentSetupInput) => Effect.Effect<InstantiatedSpecSession<any>, AgentEngineError, Req>
}

/**
 * Turn-local bound state, tool resolver, and Kleisli interceptor chains instantiated at turn start by Tier 2.
 *
 * @public
 */
export interface InstantiatedSpecSession<State> {
  readonly initialState: State
  readonly offeredTools: (records: ReadonlyArray<StoredEvent>) => Effect.Effect<
    {
      readonly toolkit: Toolkit.WithHandler<Record<string, BoundErasedTool>>
      readonly names: ReadonlyArray<string>
    },
    AgentEngineError
  >
  readonly promptInterceptors: ReadonlyArray<PromptInterceptorEntry<State, never>>
  readonly inferInterceptors: ReadonlyArray<InferInterceptorEntry<State, never>>
  readonly toolInterceptors: ReadonlyArray<ToolInterceptorEntry<State, never>>
  readonly runTopology: () => Generator<StepProgramPacket<State, never>, TurnExit, unknown>
}

/**
 * Sealed, implementation-disconnected Tier 1 Agent Specification (`agent(name).init(...).loop(...)`). Holds pure data +
 * `function*` Freer generators with zero coupling to storage, LLM client, or workflow framework, while preserving all
 * tool, port, middleware, observer, and subturn service dependencies in `Req`.
 *
 * @public
 */
export interface AgentSpec<
  Tools extends Record<string, Tool.Any> = Record<string, never>,
  State = void,
  out Req = never,
> extends AnyAgentSpec<Req> {
  readonly toolsPhantom?: (_: Tools) => void
  readonly statePhantom?: () => State
  /** Add a passive co-algebraic lifecycle observer even after `.loop(...)` (for example `.on("TurnEnded", curate)`). */
  readonly on: <K extends AgentLifecycleEventName, ObsE = never, ObsR = never>(
    event: K,
    handler: (
      payload: AgentLifecycleEvents[K],
    ) => (void | Effect.Effect<void, ObsE, ObsR>) & ForbidCurrentTurn<ObsR>,
  ) => AgentSpec<Tools, State, Req | ObsR>
}

/**
 * Compile-time guard verifying that every `flowSlot` declared on a `FlowSpec` has been fulfilled via `.bind({...})`
 * before the flow is attached to an agent.
 *
 * @public
 */
export type RequireAllSlotsBound<UnboundSlots> =
  [keyof UnboundSlots] extends [never]
    ? unknown
    : `Cannot seal agent: flow still has unbound slots (${Extract<keyof UnboundSlots, string>}); call flow.bind({...}) first`

/**
 * Structural protocol satisfied by any staged `FlowSpec` (`flow(...)` / `flow.loop(...)`), enabling `.use(...)` and
 * `.loop(...)` on `InitializedAgentBuilder` to accept both `LoopTopology` and `FlowSpec` without circular runtime
 * dependencies.
 *
 * @public
 */
export interface FlowTopologyCarrier<
  UnboundSlots = Record<never, never>,
  out Out = string,
  out Req = never,
> extends FreerReqCarrier<Req> {
  readonly _tag: "FlowSpec"
  readonly id: string
  readonly toTopology: () => LoopTopology<any, Req>
  readonly inspectGraph?: () => {
    readonly maxTotalModelSteps: number
    readonly states: ReadonlyArray<string>
    readonly edges: ReadonlyArray<InspectedGraphEdge>
  }
  readonly unboundSlotsPhantom?: () => UnboundSlots
  readonly outPhantom?: () => Out
}

/**
 * Rich, `Vocab`-free sealed agent specification produced by `.use(...)` and `.loop(...)`.
 *
 * Extends `AgentSpec<Tools, State, Req>` and Effect's `Pipeable` while exposing attached capability `facets`,
 * `capabilities` summaries, structured `outputSchema` + effectful `decodeOutput`, `sdkBrand`, and any enterprise
 * `enforcedFloor` (`SealedFloor`) metadata. Notice **zero** catalog dictionary parameter is retained, guaranteeing
 * minimal `.d.ts` declaration emit (`TS2742`-free) across multi-package workspaces.
 *
 * @public
 */
export interface FacetedAgentSpec<
  Tools extends Record<string, Tool.Any> = Record<never, never>,
  State = void,
  out Req = never,
  out Facets extends Readonly<Record<string, unknown>> = Record<never, never>,
  out Out = string,
  out SdkBrand extends string = "@xandreed/sdk",
> extends AgentSpec<Tools, State, Req>, Pipeable.Pipeable {
  readonly sdkBrand: SdkBrand
  readonly facets: Facets
  readonly capabilities: ReadonlyArray<InspectedCapabilityInfo>
  readonly enforcedFloor: Option.Option<InspectedEnforcedFloor>
  readonly outputSchema: Option.Option<Schema.Top>
  readonly decodeOutput: (rawText: string) => Effect.Effect<Out, AgentEngineError>
  readonly on: <K extends AgentLifecycleEventName, ObsE = never, ObsR = never>(
    event: K,
    handler: (
      payload: AgentLifecycleEvents[K],
    ) => (void | Effect.Effect<void, ObsE, ObsR>) & ForbidCurrentTurn<ObsR>,
  ) => FacetedAgentSpec<Tools, State, Req | ObsR, Facets, Out, SdkBrand>
}

/**
 * Composable, `Vocab`-free, `Pipeable` immutable agent builder (`ADR 0053` + `ADR 0054`).
 *
 * Supports both classic `.init(...).loop(...)` authoring and orthogonal capability composition via `.system(...)`,
 * `.promptParts(...)`, `.tools(...)`, `.skills(...)`, `.with(...capabilities)`, `.pipe(withCap(...))`, `.output(...)`,
 * `.replaceDefaults()`, and `.use(flowOrTopology)`.
 *
 * @public
 */
export interface InitializedAgentBuilder<
  Tools extends Record<string, Tool.Any>,
  State,
  out Req = never,
  Facets extends Readonly<Record<string, unknown>> = Record<never, never>,
  RequiredFacets extends string = never,
  Out = string,
  SdkBrand extends string = "@xandreed/sdk",
  out DefaultReq = never,
  out EnforcedReq = never,
> extends Pipeable.Pipeable {
  readonly name: string

  /** Append or set cache-stable Zone-0 system instructions on the agent. */
  readonly system: (
    prompt: string,
  ) => InitializedAgentBuilder<Tools, State, Req, Facets, RequiredFacets, Out, SdkBrand, DefaultReq, EnforcedReq>

  /** Attach or merge progressive `promptParts(...)` without mutating prior turns' cached prefixes. */
  readonly promptParts: (
    parts: PromptPartSource,
  ) => InitializedAgentBuilder<Tools, State, Req, Facets, RequiredFacets, Out, SdkBrand, DefaultReq, EnforcedReq>

  /** Attach portable `defineTool(...)` tools with compile-time `DisjointTools` duplicate-name protection. */
  readonly tools: <const List extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>>(
    list: List & DisjointTools<Tools, FreerToolsMap<List>>,
  ) => InitializedAgentBuilder<
    SimplifyTools<Tools & FreerToolsMap<List>>,
    State,
    Req | FreerToolsReq<List>,
    Facets,
    RequiredFacets,
    Out,
    SdkBrand,
    DefaultReq,
    EnforcedReq
  >

  /** Attach progressive zero-layer `freerSkills(baseTools, ...skills)`. */
  readonly skills: <SkillTools extends Record<string, Tool.Any>, SkillReq = never>(
    source: AgentFreerSkillSource<SkillTools, SkillReq> & DisjointTools<Tools, SkillTools>,
  ) => InitializedAgentBuilder<
    SimplifyTools<Tools & SkillTools>,
    State,
    Req | SkillReq,
    Facets,
    RequiredFacets,
    Out,
    SdkBrand,
    DefaultReq,
    EnforcedReq
  >

  /** Attach one or more shareable `Capability` facets (`defineCapability`) in declaration order. */
  readonly with: <const Caps extends ReadonlyArray<AnyCapability>>(
    ...capabilities: Caps & DisjointTools<Tools, ToolsOfTuple<Caps>>
  ) => InitializedAgentBuilder<
    SimplifyTools<Tools & ToolsOfTuple<Caps>>,
    State,
    Req | ReqOfTuple<Caps>,
    SimplifyRecord<Facets & FacetsOfTuple<Caps>>,
    RequiredFacets,
    Out,
    SdkBrand,
    DefaultReq,
    EnforcedReq
  >

  /** Declare a typed Effect `Schema` output contract decoded from final turn JSON output. */
  readonly output: <OutSchema extends Schema.Codec<any, any, never, never>>(
    schema: OutSchema,
  ) => InitializedAgentBuilder<
    Tools,
    State,
    Req,
    Facets,
    RequiredFacets,
    OutSchema["Type"],
    SdkBrand,
    DefaultReq,
    EnforcedReq
  >

  /**
   * Clear overridable SDK `defaults` seeded by `createAgentSdk({ defaults })` while preserving `EnforcedReq` and the
   * outer non-bypassable `SealedFloor` ring.
   */
  readonly replaceDefaults: () => InitializedAgentBuilder<
    Tools,
    State,
    Req,
    Facets,
    RequiredFacets,
    Out,
    SdkBrand,
    never,
    EnforcedReq
  >

  /** Attach a passive co-algebraic observer (forbidden from requiring `CurrentTurn`; failures are logged & isolated). */
  readonly on: <K extends AgentLifecycleEventName, ObsE = never, ObsR = never>(
    event: K,
    handler: (
      payload: AgentLifecycleEvents[K],
    ) => (void | Effect.Effect<void, ObsE, ObsR>) & ForbidCurrentTurn<ObsR>,
  ) => InitializedAgentBuilder<
    Tools,
    State,
    Req | ObsR,
    Facets,
    RequiredFacets,
    Out,
    SdkBrand,
    DefaultReq,
    EnforcedReq
  >

  /** Wrap `AssemblePrompt` in an associative outside-in `function*` Kleisli interceptor. */
  readonly aroundPrompt: <Yielded = never>(
    fn: (
      prompt: PromptTicket,
      next: (prompt?: PromptTicket) => FreerOp<RunEffectPacket<never>, PromptTicket>,
      ctx: PromptMiddlewareContext<State>,
    ) => Generator<Yielded, PromptTicket, unknown>,
    options?: { readonly label?: string },
  ) => InitializedAgentBuilder<
    Tools,
    State,
    Req | ReqOfGenerator<Generator<Yielded, PromptTicket, unknown>>,
    Facets,
    RequiredFacets,
    Out,
    SdkBrand,
    DefaultReq,
    EnforcedReq
  >

  /** Wrap `Infer` in an associative outside-in `function*` Kleisli interceptor. */
  readonly aroundInfer: <Yielded = never>(
    fn: (
      request: StepInferRequest,
      next: (request?: StepInferRequest) => FreerOp<RunEffectPacket<never>, StepInferReply>,
      ctx: InferMiddlewareContext<State>,
    ) => Generator<Yielded, StepInferReply, unknown>,
    options?: { readonly label?: string },
  ) => InitializedAgentBuilder<
    Tools,
    State,
    Req | ReqOfGenerator<Generator<Yielded, StepInferReply, unknown>>,
    Facets,
    RequiredFacets,
    Out,
    SdkBrand,
    DefaultReq,
    EnforcedReq
  >

  /** Wrap all tools or narrowed tool name(s) in an associative outside-in `function*` Kleisli interceptor. */
  readonly aroundTool: {
    <Yielded = never>(
      fn: (
        call: InterceptedToolCall<Tools, keyof Tools & string>,
        next: (call?: InterceptedToolCall<Tools, keyof Tools & string>) => FreerOp<RunEffectPacket<never>, StepToolOutcome>,
        ctx: ToolMiddlewareContext<State>,
      ) => Generator<Yielded, StepToolOutcome, unknown>,
      options?: { readonly label?: string },
    ): InitializedAgentBuilder<
      Tools,
      State,
      Req | ReqOfGenerator<Generator<Yielded, StepToolOutcome, unknown>>,
      Facets,
      RequiredFacets,
      Out,
      SdkBrand,
      DefaultReq,
      EnforcedReq
    >

    <const Target extends keyof Tools & string, Yielded = never>(
      target: Target | ReadonlyArray<Target>,
      fn: (
        call: InterceptedToolCall<Tools, Target>,
        next: (call?: InterceptedToolCall<Tools, Target>) => FreerOp<RunEffectPacket<never>, StepToolOutcome>,
        ctx: ToolMiddlewareContext<State>,
      ) => Generator<Yielded, StepToolOutcome, unknown>,
      options?: { readonly label?: string },
    ): InitializedAgentBuilder<
      Tools,
      State,
      Req | ReqOfGenerator<Generator<Yielded, StepToolOutcome, unknown>>,
      Facets,
      RequiredFacets,
      Out,
      SdkBrand,
      DefaultReq,
      EnforcedReq
    >
  }

  /**
   * Bind an execution flow (`FlowSpec` from `flow(...)` / `flow.loop(...)` or a `LoopTopology` such as `reactLoop()`)
   * and seal into a `FacetedAgentSpec`. Verifies `RequireFacets` and `RequireAllSlotsBound` at compile time.
   */
  readonly use: {
    <UnboundSlots, FlowOut, FlowReq = never>(
      flow: FlowTopologyCarrier<UnboundSlots, FlowOut, FlowReq> &
        RequireFacets<Facets, RequiredFacets> &
        RequireAllSlotsBound<UnboundSlots>,
    ): FacetedAgentSpec<
      Tools,
      State,
      Req | DefaultReq | EnforcedReq | FlowReq,
      Facets,
      string extends Out ? FlowOut : Out,
      SdkBrand
    >
    <LoopReq = never>(
      topology: LoopTopology<State, LoopReq> & RequireFacets<Facets, RequiredFacets>,
    ): FacetedAgentSpec<Tools, State, Req | DefaultReq | EnforcedReq | LoopReq, Facets, Out, SdkBrand>
  }

  /** Seal the agent specification with a `LoopTopology` (`reactLoop`, `stateGraphLoop`, `customLoop`) or `FlowSpec`. */
  readonly loop: {
    <LoopReq = never>(
      topology: LoopTopology<State, LoopReq> & RequireFacets<Facets, RequiredFacets>,
    ): FacetedAgentSpec<Tools, State, Req | DefaultReq | EnforcedReq | LoopReq, Facets, Out, SdkBrand>
    <UnboundSlots, FlowOut, FlowReq = never>(
      flow: FlowTopologyCarrier<UnboundSlots, FlowOut, FlowReq> &
        RequireFacets<Facets, RequiredFacets> &
        RequireAllSlotsBound<UnboundSlots>,
    ): FacetedAgentSpec<
      Tools,
      State,
      Req | DefaultReq | EnforcedReq | FlowReq,
      Facets,
      string extends Out ? FlowOut : Out,
      SdkBrand
    >
  }
}

/**
 * Entry builder returned by `agent(name)`. Supports both immediate `.init(...)` and direct orthogonal capability
 * composition (`.system(...)`, `.tools(...)`, `.with(...)`, `.pipe(...)`, `.use(...)`).
 *
 * @public
 */
export interface UninitializedAgentBuilder<
  DefaultTools extends Record<string, Tool.Any> = Record<never, never>,
  DefaultFacets extends Readonly<Record<string, unknown>> = Record<never, never>,
  RequiredFacets extends string = never,
  SdkBrand extends string = "@xandreed/sdk",
  out DefaultReq = never,
  out EnforcedReq = never,
> extends InitializedAgentBuilder<
    DefaultTools,
    void,
    never,
    DefaultFacets,
    RequiredFacets,
    string,
    SdkBrand,
    DefaultReq,
    EnforcedReq
  > {
  readonly name: string
  readonly init: {
    /** Initialize with both portable `defineTool(...)` Freer tools and an Effect AI `Toolkit` (`fileTools`, `factTools`, `taskTools`, `Toolkit.make(ReadResult)`). */
    <
      const List extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>,
      ExtraTools extends Record<string, Tool.Any>,
      State = void,
      SetupYield = never,
    >(config: {
      readonly tools: List
      readonly toolkit: Toolkit.Toolkit<ExtraTools> & OwnTools<ExtraTools>
      readonly skills?: undefined
      readonly prompts?: AgentPromptsConfig
      readonly setup?: (
        input: AgentSetupInput,
        ctx: FreerPortOps,
      ) => Generator<SetupYield, State, unknown>
    }): InitializedAgentBuilder<
      SimplifyTools<DefaultTools & FreerToolsMap<List> & ExtraTools>,
      State,
      FreerToolsReq<List> | AgentServices<ExtraTools> | ReqOfGenerator<Generator<SetupYield, State, unknown>>,
      DefaultFacets,
      RequiredFacets,
      string,
      SdkBrand,
      DefaultReq,
      EnforcedReq
    >

    /** Initialize with portable `defineTool(...)` Freer tools. */
    <
      const List extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>,
      State = void,
      SetupYield = never,
    >(config: {
      readonly tools: List
      readonly toolkit?: undefined
      readonly skills?: undefined
      readonly prompts?: AgentPromptsConfig
      readonly setup?: (
        input: AgentSetupInput,
        ctx: FreerPortOps,
      ) => Generator<SetupYield, State, unknown>
    }): InitializedAgentBuilder<
      SimplifyTools<DefaultTools & FreerToolsMap<List>>,
      State,
      FreerToolsReq<List> | ReqOfGenerator<Generator<SetupYield, State, unknown>>,
      DefaultFacets,
      RequiredFacets,
      string,
      SdkBrand,
      DefaultReq,
      EnforcedReq
    >

    /** Initialize with an Effect AI `Toolkit` (`fileTools`, `shellTools`, `Toolkit.make(...)`). */
    <
      Tools extends Record<string, Tool.Any>,
      State = void,
      SetupYield = never,
    >(config: {
      readonly toolkit: Toolkit.Toolkit<Tools> & OwnTools<Tools>
      readonly tools?: undefined
      readonly skills?: undefined
      readonly prompts?: AgentPromptsConfig
      readonly setup?: (
        input: AgentSetupInput,
        ctx: FreerPortOps,
      ) => Generator<SetupYield, State, unknown>
    }): InitializedAgentBuilder<
      SimplifyTools<DefaultTools & Tools>,
      State,
      AgentServices<Tools> | ReqOfGenerator<Generator<SetupYield, State, unknown>>,
      DefaultFacets,
      RequiredFacets,
      string,
      SdkBrand,
      DefaultReq,
      EnforcedReq
    >

    /** Initialize with zero-layer progressive `freerSkills(baseTools, ...freerSkills)`. */
    <
      Tools extends Record<string, Tool.Any>,
      SkillReq = never,
      State = void,
      SetupYield = never,
    >(config: {
      readonly skills: AgentFreerSkillSource<Tools, SkillReq>
      readonly tools?: undefined
      readonly toolkit?: undefined
      readonly prompts?: AgentPromptsConfig
      readonly setup?: (
        input: AgentSetupInput,
        ctx: FreerPortOps,
      ) => Generator<SetupYield, State, unknown>
    }): InitializedAgentBuilder<
      SimplifyTools<DefaultTools & Tools>,
      State,
      SkillReq | ReqOfGenerator<Generator<SetupYield, State, unknown>>,
      DefaultFacets,
      RequiredFacets,
      string,
      SdkBrand,
      DefaultReq,
      EnforcedReq
    >

    /** Initialize with progressive `skills(baseToolkit, ...skills)`. */
    <
      Tools extends Record<string, Tool.Any>,
      State = void,
      SetupYield = never,
    >(config: {
      readonly skills: AgentSkillSource<Tools> & OwnTools<Tools>
      readonly tools?: undefined
      readonly toolkit?: undefined
      readonly prompts?: AgentPromptsConfig
      readonly setup?: (
        input: AgentSetupInput,
        ctx: FreerPortOps,
      ) => Generator<SetupYield, State, unknown>
    }): InitializedAgentBuilder<
      SimplifyTools<DefaultTools & Tools>,
      State,
      AgentServices<Tools> | ReqOfGenerator<Generator<SetupYield, State, unknown>>,
      DefaultFacets,
      RequiredFacets,
      string,
      SdkBrand,
      DefaultReq,
      EnforcedReq
    >

    /** Initialize a conversational agent without tools (with prompts or setup). */
    <
      State = void,
      SetupYield = never,
    >(config: {
      readonly tools?: undefined
      readonly toolkit?: undefined
      readonly skills?: undefined
      readonly prompts?: AgentPromptsConfig
      readonly setup?: (
        input: AgentSetupInput,
        ctx: FreerPortOps,
      ) => Generator<SetupYield, State, unknown>
    }): InitializedAgentBuilder<
      DefaultTools,
      State,
      ReqOfGenerator<Generator<SetupYield, State, unknown>>,
      DefaultFacets,
      RequiredFacets,
      string,
      SdkBrand,
      DefaultReq,
      EnforcedReq
    >

    /** Initialize a bare conversational agent with default empty configuration. */
    (): InitializedAgentBuilder<DefaultTools, void, never, DefaultFacets, RequiredFacets, string, SdkBrand, DefaultReq, EnforcedReq>
  }
}

/**
 * Static edge extracted from a closed `LoopTopology` or `FlowSpec` by `inspectAgent(spec)`.
 *
 * @public
 */
export interface InspectedGraphEdge {
  readonly from: string
  readonly to: string
  readonly guard: string
}

/**
 * Zero-IO static inspection of an `AgentSpec` (`inspectAgent(spec)`): extracts topology kind, step/subturn bounds,
 * tool/skill/prompt-part inventory, attached `Capability` facets, `enforcedFloor` governance metadata, subscribed
 * observer events, Kleisli interceptor chains, and finite state-machine graph nodes/edges prior to running any backend.
 *
 * @public
 */
export interface AgentInspection {
  readonly name: string
  readonly sdkBrand: string
  readonly topologyKind: "react" | "read-write" | "state-graph" | "flow" | "custom"
  readonly maxSteps: number
  readonly maxSubturns: number
  readonly baseTools: ReadonlyArray<string>
  readonly usesSkills: boolean
  readonly hasOutputSchema: boolean
  readonly capabilities: ReadonlyArray<InspectedCapabilityInfo>
  readonly enforcedFloor: Option.Option<InspectedEnforcedFloor>
  readonly promptParts: ReadonlyArray<InspectedPromptPartInfo>
  readonly observers: ReadonlyArray<AgentLifecycleEventName>
  readonly interceptors: {
    readonly prompt: ReadonlyArray<string>
    readonly infer: ReadonlyArray<string>
    readonly tool: ReadonlyArray<string>
  }
  readonly graphStates: ReadonlyArray<string>
  readonly graphEdges: ReadonlyArray<InspectedGraphEdge>
}
