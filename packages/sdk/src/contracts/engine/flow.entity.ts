import { Schema } from "effect"
import type { Effect, Option } from "effect"
import { storedEvent } from "@xandreed/core"
import type { ModelToolCall } from "../turn/tool-call.entity.functions.js"
import type { AgentEngineError } from "./engine.entity.js"
import type { FreerReqCarrier } from "./freer.entity.js"
import type {
  FlowTopologyCarrier,
  InspectedGraphEdge,
  LoopTopology,
  StepToolOutcome,
} from "./step-algebra.entity.js"

/**
 * Branded identifier of a staged `FlowSpec` (`flow("investigate-harvest", ...)`).
 *
 * @public
 */
export const FlowId = Schema.Trimmed.check(
  Schema.isPattern(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/),
  Schema.isMaxLength(80),
).pipe(Schema.brand("FlowId"))
export type FlowId = typeof FlowId.Type

/**
 * Branded identifier of a named stage inside a `FlowSpec` (`"investigate"`, `"harvest"`, `"verify"`).
 *
 * @public
 */
export const StageId = Schema.Trimmed.check(
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]*$/),
  Schema.isMaxLength(64),
).pipe(Schema.brand("StageId"))
export type StageId = typeof StageId.Type

/**
 * Branded identifier of a schema-validated Effect operation (`defineOp`).
 *
 * @public
 */
export const FlowOpId = Schema.Trimmed.check(
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_.-]*$/),
  Schema.isMaxLength(80),
).pipe(Schema.brand("FlowOpId"))
export type FlowOpId = typeof FlowOpId.Type

/**
 * Branded identifier of an abstract `flowSlot` extension point on a reusable flow skeleton.
 *
 * @public
 */
export const FlowSlotId = Schema.Trimmed.check(
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_.-]*$/),
  Schema.isMaxLength(80),
).pipe(Schema.brand("FlowSlotId"))
export type FlowSlotId = typeof FlowSlotId.Type

/**
 * Branded identifier of a fiber-free durable turn suspension ticket (`ctx.release(...)`).
 *
 * @public
 */
export const SuspensionTicketId = Schema.Trimmed.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(120),
).pipe(Schema.brand("SuspensionTicketId"))
export type SuspensionTicketId = typeof SuspensionTicketId.Type

/**
 * Durable cursor recording the exact flow, stage, visit count, and step index where a turn released its fiber.
 *
 * @public
 */
export const FlowCursor = Schema.Struct({
  flowId: FlowId,
  stageId: StageId,
  visit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  step: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type FlowCursor = typeof FlowCursor.Type

/**
 * Stored payload of `plugin.engine.suspended` (`JOURNAL_FORMAT = 2`-compatible, `skippable: true`, zero prompt bloat).
 *
 * @public
 */
export const FlowSuspensionData = Schema.Struct({
  ticketId: SuspensionTicketId,
  cursor: FlowCursor,
  reason: Schema.String,
  payload: Schema.optionalKey(Schema.Json),
  stagedText: Schema.optionalKey(Schema.String),
})
export type FlowSuspensionData = typeof FlowSuspensionData.Type

/**
 * Skippable turn record persisted when a staged flow executes `ctx.release(...)`.
 *
 * @public
 */
export const flowSuspendedEvent = storedEvent("engine", "suspended", {
  data: FlowSuspensionData,
  skippable: true,
  tags: ["turn"],
})

/**
 * Scalar JSON literal supported inside `PatternAst`.
 *
 * @public
 */
export const PatternLiteral = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Null,
])
export type PatternLiteral = typeof PatternLiteral.Type

/**
 * Pure JSON-serializable pattern AST reified by `P.*` combinators and plain object literals in `stage.when(pattern, ...)`.
 *
 * Enables zero-IO `inspectFlow()`, human-readable Mermaid transition labels, Maranget exhaustiveness verification, and
 * 1-to-1 `.eflow` round-tripping without sacrificing runtime execution speed.
 *
 * @public
 */
export type PatternAst =
  | { readonly _tag: "Any" }
  | { readonly _tag: "Literal"; readonly value: PatternLiteral }
  | { readonly _tag: "OneOf"; readonly values: ReadonlyArray<PatternLiteral> }
  | { readonly _tag: "Compare"; readonly op: ">" | ">=" | "<" | "<="; readonly bound: number }
  | { readonly _tag: "Between"; readonly min: number; readonly max: number }
  | { readonly _tag: "StringGuard"; readonly op: "nonEmpty" | "startsWith" | "includes"; readonly arg?: string }
  | { readonly _tag: "Struct"; readonly fields: ReadonlyArray<{ readonly key: string; readonly pattern: PatternAst }> }
  | { readonly _tag: "Not"; readonly inner: PatternAst }
  | { readonly _tag: "NamedGuard"; readonly label: string }

/**
 * Unique symbol under which `PatternGuard` functions expose their reified `PatternAst`.
 *
 * @public
 */
export const PatternAstSymbol: unique symbol = Symbol.for("@xandreed/sdk/PatternAst")

/**
 * Dual-carrier pattern guard (`P.*`):
 * 1. Callable boolean predicate `(input: In) => boolean` compatible directly with Effect's `Match` at runtime;
 * 2. Carries `[PatternAstSymbol]: PatternAst` for static inspection, Mermaid rendering, and `FlowIr` serialization;
 * 3. Tracks `Matched` (narrowed handler input) vs `Excluded` (`never` for non-exhaustive guards like `P.gt(0)` so
 *    `.exhaustive()` still enforces a fallback arm!).
 *
 * @public
 */
export interface PatternGuard<in In, Matched = In, out Excluded = never> {
  (input: In): boolean
  readonly [PatternAstSymbol]: PatternAst
  readonly _matchedPhantom?: (_: Matched) => Matched
  readonly _excludedPhantom?: () => Excluded
}

type SimplifyObj<T> = { readonly [K in keyof T]: T[K] } & {}

type DistributeKey<U, K> = U extends unknown
  ? [K] extends [never]
    ? U
    : K extends keyof U
      ? string extends U[K]
        ? U
        : number extends U[K]
          ? U
          : U[K] extends infer V
            ? V extends U[K]
              ? SimplifyObj<Omit<U, K> & { readonly [Q in K]: V }>
              : never
            : never
      : U
  : never

type HasNonExhaustiveField<Pat> = true extends {
  [K in keyof Pat]: [ExcludedShape<Pat[K]>] extends [never] ? true : false
}[keyof Pat]
  ? true
  : false

type ExcludedShape<Pat> = Pat extends PatternGuard<never, any, infer Ex>
  ? Ex
  : Pat extends Readonly<Record<string, unknown>>
    ? HasNonExhaustiveField<Pat> extends true
      ? never
      : { readonly [K in keyof Pat]: ExcludedShape<Pat[K]> }
    : Pat

type MatchedShape<Pat> = Pat extends PatternGuard<never, infer M, any>
  ? M
  : Pat extends Readonly<Record<string, unknown>>
    ? { readonly [K in keyof Pat]: MatchedShape<Pat[K]> }
    : Pat

type IsPlainRecord<T> = T extends (...args: any) => any
  ? false
  : T extends ReadonlyArray<any>
    ? false
    : T extends Readonly<Record<string, unknown>>
      ? true
      : false

type AllFieldsCompatible<E, M> = false extends {
  [K in keyof M]: K extends keyof E ? ([E[K] & M[K]] extends [never] ? false : true) : false
}[keyof M]
  ? false
  : true

type RefineMatchedMember<E, M> = E extends unknown
  ? IsPlainRecord<M> extends true
    ? AllFieldsCompatible<E, M> extends true
      ? SimplifyObj<{ readonly [K in keyof E]: K extends keyof M ? E[K] & M[K] : E[K] }>
      : never
    : [E & M] extends [never]
      ? never
      : E & M
  : never

type DistributedFor<U, Pat> = Pat extends { readonly type: infer TPat }
  ? Exclude<U, { readonly type: MatchedShape<TPat> }> |
      DistributeKey<Extract<U, { readonly type: MatchedShape<TPat> }>, Exclude<keyof Pat, "type">>
  : Pat extends { readonly _tag: infer TagPat }
    ? Exclude<U, { readonly _tag: MatchedShape<TagPat> }> |
        DistributeKey<Extract<U, { readonly _tag: MatchedShape<TagPat> }>, Exclude<keyof Pat, "_tag">>
    : DistributeKey<U, keyof Pat>

/**
 * Narrow an event union `U` to the exact variant(s) and refined sub-property types matched by `Pat`.
 *
 * @public
 */
export type NarrowPattern<U, Pat> = RefineMatchedMember<DistributedFor<U, Pat>, MatchedShape<Pat>>

/**
 * Subtract an exhaustive pattern `Pat` from `U` (preserving `U` when `Pat` contains non-exhaustive refinement guards
 * such as `P.gt(0)` or `P.startsWith(...)`).
 *
 * @public
 */
export type SubtractPattern<U, Pat> = [ExcludedShape<Pat>] extends [never]
  ? U
  : Exclude<DistributedFor<U, Pat>, ExcludedShape<Pat>>

/**
 * Validated structural pattern input accepted by `stage.when(pattern, handler)` over `Events`.
 *
 * @public
 */
export type ValidStagePattern<Events> = Partial<{
  readonly [K in Events extends unknown ? keyof Events : never]:
    | (Events extends Record<K, infer V> ? V : never)
    | PatternGuard<any, any, any>
}> &
  (Events extends { readonly type: infer T }
    ? { readonly type?: T | PatternGuard<any, any, any> }
    : Events extends { readonly _tag: infer Tag }
      ? { readonly _tag?: Tag | PatternGuard<any, any, any> }
      : unknown)

/**
 * Compile-time diagnostic type surfaced on `.exhaustive` when one or more event variants or sub-unions remain unhandled.
 *
 * @public
 */
export interface StageNotExhaustive<Unhandled> {
  readonly _compileError: "Stage pattern matcher is not exhaustive — unhandled event shapes remain"
  readonly unhandled: Unhandled
}

/**
 * Schema-validated, replay-fingerprinted atomic Effect flow operation (`defineOp`).
 *
 * @public
 */
export interface FlowOp<
  Name extends string = string,
  In = unknown,
  Out = unknown,
  out Req = never,
> extends FreerReqCarrier<Req> {
  readonly _tag: "FlowOp"
  readonly id: FlowOpId & Name
  readonly input: Schema.Codec<In, any, never, never>
  readonly output: Schema.Codec<Out, any, never, never>
  readonly run: (input: In) => Effect.Effect<Out, AgentEngineError, Req>
}

/**
 * Abstract typed operation slot declared on a reusable flow skeleton (`flowSlot`).
 *
 * Allows framework and platform teams to author, inspect, and simulate multi-stage flow topologies (`investigateHarvest`,
 * `verifiedConversation`) independently of application ports, while each application binds concrete `Effect` handlers
 * via `flow.bind({ [slotName]: Effect.fn(...) })`.
 *
 * @public
 */
export interface FlowSlot<
  Name extends string = string,
  In = unknown,
  Out = unknown,
> {
  readonly _tag: "FlowSlot"
  readonly id: FlowSlotId & Name
  readonly input: Schema.Codec<In, any, never, never>
  readonly output: Schema.Codec<Out, any, never, never>
}

/**
 * Structured step events emitted during a model-driven stage inside `flow(...)` / `flow.loop(...)`.
 *
 * @public
 */
export type FlowStepEvent =
  | {
    readonly type: "tools.requested"
    readonly step: number
    readonly stageStep: number
    readonly text: string
    readonly calls: ReadonlyArray<ModelToolCall>
  }
  | {
    readonly type: "tools.completed"
    readonly step: number
    readonly stageStep: number
    readonly calls: ReadonlyArray<ModelToolCall>
    readonly outcomes: ReadonlyArray<StepToolOutcome>
    readonly failedCount: number
    readonly refusedCount: number
    readonly anyFailed: boolean
  }
  | {
    readonly type: "answer.ready"
    readonly step: number
    readonly stageStep: number
    readonly text: string
  }
  | {
    readonly type: "spend.refused"
    readonly step: number
    readonly stageStep: number
    readonly message: string
    readonly requestedUsd: number
    readonly committedUsd: number
    readonly capUsd: number
  }
  | {
    readonly type: "stage.cap"
    readonly step: number
    readonly stageStep: number
    readonly lastText: string
  }

/**
 * Tool-batch scheduling and wire-invariant filtering options passed to `ctx.runTools(calls, options)`.
 *
 * Passing `only: ["reportFinding"]` executes only allowlisted tools during a closing harvest stage while keeping all
 * tool schemas byte-identical on the prompt wire (`100%` KV-cache prefix preservation).
 *
 * @public
 */
export interface StageToolBatchOptions {
  readonly concurrency?: number
  readonly only?: ReadonlyArray<string>
  readonly refuseSkippedMessage?: string
}

/**
 * Transition command returned by a stage `.when(pattern, (event, ctx) => ...)` arm.
 *
 * @public
 */
export type StageTransition<Out = string, Req = never> =
  | {
    readonly _tag: "RunTools"
    readonly calls: ReadonlyArray<ModelToolCall>
    readonly options: StageToolBatchOptions
    readonly [ Symbol.toStringTag ]?: string
  }
  | {
    readonly _tag: "ContinueStage"
    readonly note: Option.Option<string>
    readonly toolChoice: Option.Option<"auto" | "none">
  }
  | {
    readonly _tag: "GotoStage"
    readonly targetStage: string
    readonly note: Option.Option<string>
    readonly stageInput: unknown
  }
  | {
    readonly _tag: "DeliverOnce"
    readonly output: Out
    readonly text: string
  }
  | {
    readonly _tag: "ReleaseTurn"
    readonly ticketId: Option.Option<string>
    readonly reason: string
    readonly payload: Option.Option<Schema.Json>
  }
  | {
    readonly _tag: "FinishStepCap"
    readonly text: string
  }
  | {
    readonly _tag: "PhantomReq"
    readonly req: Req
  }

/**
 * Command & effect context handed to every `.when(pattern, (event, ctx) => ...)` handler inside a `flow()` stage.
 *
 * @public
 */
export interface StageCommandContext<
  Out = string,
  Slots extends Readonly<Record<string, FlowSlot<any, any, any>>> = Record<never, never>,
  StageInput = void,
> {
  /** Input passed into this stage by `ctx.goto(stageName, { input })` (or `initialInput`). */
  readonly stageInput: StageInput
  /** Latest non-leaking candidate output staged via `ctx.stageCandidate(...)`. */
  readonly stagedCandidate: Option.Option<Out>
  /** Stage a candidate output in turn-local memory without emitting or concluding the turn yet. */
  readonly stageCandidate: (candidate: Out, summaryText?: string) => void
  /** Execute requested tool calls (with optional concurrency & wire-invariant `only` filtering), then match `"tools.completed"`. */
  readonly runTools: (
    calls: ReadonlyArray<ModelToolCall>,
    options?: StageToolBatchOptions,
  ) => StageTransition<Out>
  /** Run the next model step in the current stage, optionally injecting a transient Zone-2 repair/guidance `note`. */
  readonly continue: (options?: {
    readonly note?: string
    readonly toolChoice?: "auto" | "none"
  }) => StageTransition<Out>
  /** Transition to another named stage in the flow statechart. */
  readonly goto: (
    targetStage: string,
    options?: { readonly note?: string; readonly input?: unknown },
  ) => StageTransition<Out>
  /** Commit `output` atomically and finish the turn (`outcome: "completed"`). */
  readonly deliverOnce: (output: Out, text?: string) => StageTransition<Out>
  /** Commit the currently staged candidate (or `fallbackOutput` if none was staged) and finish the turn. */
  readonly deliverStaged: (fallbackOutput: Out, fallbackText?: string) => StageTransition<Out>
  /** Persist a `FlowSuspensionData` cursor record (`plugin.engine.suspended`) and exit the turn fiber cleanly. */
  readonly release: (ticket: {
    readonly ticketId?: string
    readonly reason: string
    readonly payload?: Schema.Json
  }) => StageTransition<Out>
  /** Conclude the turn immediately with `outcome: "step-cap"`. */
  readonly finishStepCap: (text?: string) => StageTransition<Out>
  /** Invoke a schema-validated `FlowOp` (`defineOp`), lifting its Effect service requirements `OpReq` into the flow. */
  readonly op: <Name extends string, In, OpOut, OpReq>(
    operation: FlowOp<Name, In, OpOut, OpReq>,
    input: In,
  ) => Effect.Effect<OpOut, AgentEngineError, OpReq>
  /** Invoke a declared `FlowSlot` (`flowSlot`) registered on this flow skeleton. */
  readonly slot: <Key extends keyof Slots & string>(
    slot: Slots[Key],
    input: Slots[Key] extends FlowSlot<any, infer In, any> ? In : never,
  ) => Effect.Effect<Slots[Key] extends FlowSlot<any, any, infer SlotOut> ? SlotOut : never, AgentEngineError>
}

/**
 * Sealed stage descriptor compiled by `.exhaustive()` inside `flow(...)`.
 *
 * @public
 */
export interface CompiledFlowStage<Out = string, out Req = never> extends FreerReqCarrier<Req> {
  readonly id: StageId
  readonly kind: "model" | "action"
  readonly maxSteps: number
  readonly maxVisits: number
  readonly toolChoice: "auto" | "none"
  readonly onSpendRefusal: "fail-turn" | "return"
  readonly entryNote: Option.Option<string>
  readonly arms: ReadonlyArray<{
    readonly patternAst: PatternAst
    readonly guardLabel: string
    readonly staticTargets: ReadonlyArray<string>
    readonly predicate: (event: unknown) => boolean
    readonly run: (
      event: unknown,
      ctx: StageCommandContext<Out, any, any>,
    ) => Effect.Effect<StageTransition<Out>, AgentEngineError, Req>
  }>
  readonly actionRun?: (
    ctx: StageCommandContext<Out, any, any>,
  ) => Effect.Effect<unknown, AgentEngineError, Req>
}

/**
 * Exhaustive structural pattern builder for one stage of a `flow()`.
 *
 * @public
 */
export interface StagePatternBuilder<
  Events,
  Out = string,
  Slots extends Readonly<Record<string, FlowSlot<any, any, any>>> = Record<never, never>,
  StageInput = void,
  out Req = never,
> {
  /** Match an event pattern (narrowing `ev` and subtracting exhaustive shapes from `Events`). */
  readonly when: <
    const Pat extends ValidStagePattern<Events>,
    ArmReq = never,
  >(
    pattern: Pat,
    handler: (
      event: NarrowPattern<Events, Pat>,
      ctx: StageCommandContext<Out, Slots, StageInput>,
    ) =>
      | StageTransition<Out, ArmReq>
      | Effect.Effect<StageTransition<Out, ArmReq>, AgentEngineError, ArmReq>,
    options?: { readonly targets?: ReadonlyArray<string> },
  ) => StagePatternBuilder<SubtractPattern<Events, Pat>, Out, Slots, StageInput, Req | ArmReq>

  /** Wildcard catch-all arm discharging all remaining `Events` shapes. */
  readonly otherwise: <ArmReq = never>(
    handler: (
      event: Events,
      ctx: StageCommandContext<Out, Slots, StageInput>,
    ) =>
      | StageTransition<Out, ArmReq>
      | Effect.Effect<StageTransition<Out, ArmReq>, AgentEngineError, ArmReq>,
    options?: { readonly targets?: ReadonlyArray<string> },
  ) => StagePatternBuilder<never, Out, Slots, StageInput, Req | ArmReq>

  /** Seal the stage once `Events` is reduced to `never` (compile error if any variant or sub-union remains!). */
  readonly exhaustive: [Events] extends [never]
    ? () => CompiledFlowStage<Out, Req>
    : StageNotExhaustive<Events>
}

/**
 * Zero-IO static inspection report of a `FlowSpec` (`inspectFlow(flowSpec)`), including finite statechart stages,
 * formatted `PatternAst` transition guards, provable `maxTotalModelSteps` bound, bound/unbound slots, and a ready-to-render
 * Mermaid `stateDiagram-v2` diagram.
 *
 * @public
 */
export interface FlowInspection {
  readonly id: FlowId
  readonly initialStage: StageId
  readonly maxTotalModelSteps: number
  readonly stages: ReadonlyArray<{
    readonly id: StageId
    readonly kind: "model" | "action"
    readonly maxSteps: number
    readonly maxVisits: number
  }>
  readonly edges: ReadonlyArray<InspectedGraphEdge & { readonly pattern: PatternAst }>
  readonly unboundSlots: ReadonlyArray<string>
  readonly boundSlots: ReadonlyArray<string>
  readonly mermaid: string
}

/**
 * Sealed, portable staged statechart specification (`flow(...)` / `flow.loop(...)`).
 *
 * Implements `FlowTopologyCarrier<UnboundSlots, Out, Req>` so it plugs directly into `agent("x").use(flowSpec)` (with
 * compile-time checks refusing unbound `flowSlot`s), lowers homomorphically to Efferent's 10-opcode `StepDsl` stream
 * across all four `StepBackend`s, and projects to `FlowInspection` and `FlowIr` with zero IO.
 *
 * @public
 */
export interface FlowSpec<
  UnboundSlots extends Readonly<Record<string, FlowSlot<any, any, any>>> = Record<never, never>,
  Out = string,
  out Req = never,
> extends FlowTopologyCarrier<UnboundSlots, Out, Req> {
  readonly _tag: "FlowSpec"
  readonly id: FlowId
  readonly initialStage: StageId
  readonly stages: ReadonlyArray<CompiledFlowStage<Out, Req>>
  readonly declaredSlots: Readonly<Record<string, FlowSlot<any, any, any>>>
  readonly boundSlotKeys: ReadonlyArray<string>
  /** Fulfill one or more abstract `flowSlot`s with Effect handlers, lifting their `Context.Service` requirements into `Req`. */
  readonly bind: <
    Handlers extends Partial<{
      readonly [K in keyof UnboundSlots]: UnboundSlots[K] extends FlowSlot<any, infer In, infer SlotOut>
        ? (input: In) => Effect.Effect<SlotOut, AgentEngineError, any>
        : never
    }>,
  >(
    handlers: Handlers,
  ) => FlowSpec<
    Omit<UnboundSlots, keyof Handlers>,
    Out,
    | Req
    | {
      [K in keyof Handlers]: Handlers[K] extends (input: any) => Effect.Effect<any, any, infer R> ? R : never
    }[keyof Handlers]
  >
  readonly toTopology: () => LoopTopology<any, Req>
  readonly inspect: () => FlowInspection
}

/**
 * Multi-stage statechart builder returned by `flow(id, options?)`.
 *
 * @public
 */
export interface StagedFlowBuilder<
  Out = string,
  Slots extends Readonly<Record<string, FlowSlot<any, any, any>>> = Record<never, never>,
  out Req = never,
> {
  /** Declare typed abstract `flowSlot` extension points for reusable framework/organization flow skeletons. */
  readonly slots: <const NewSlots extends Readonly<Record<string, FlowSlot<any, any, any>>>>(
    declarations: NewSlots,
  ) => StagedFlowBuilder<Out, Slots & NewSlots, Req>

  /** Add a model-inference stage (`maxSteps`, `maxVisits`, `toolChoice`, `onSpendRefusal`) with structural `.when(...)` transitions. */
  readonly stage: <StageInput = void, StageReq = never>(
    stageId: string,
    options: {
      readonly maxSteps?: number
      readonly maxVisits?: number
      readonly toolChoice?: "auto" | "none"
      readonly onSpendRefusal?: "fail-turn" | "return"
      readonly entryNote?: string
    },
    build: (
      matcher: StagePatternBuilder<FlowStepEvent, Out, Slots, StageInput>,
    ) => CompiledFlowStage<Out, StageReq>,
  ) => StagedFlowBuilder<Out, Slots, Req | StageReq>

  /** Add a deterministic Effect action stage (runs an Effect op or slot and pattern-matches its typed result). */
  readonly actionStage: <ActionOut, StageInput = void, RunReq = never, MatchReq = never>(
    stageId: string,
    options: {
      readonly maxVisits?: number
      readonly run: (
        ctx: StageCommandContext<Out, Slots, StageInput>,
      ) => Effect.Effect<ActionOut, AgentEngineError, RunReq>
      readonly match: (
        matcher: StagePatternBuilder<ActionOut, Out, Slots, StageInput>,
      ) => CompiledFlowStage<Out, MatchReq>
    },
  ) => StagedFlowBuilder<Out, Slots, Req | RunReq | MatchReq>

  /** Seal the multi-stage statechart, verifying stage reachability, target existence, and finite termination bounds. */
  readonly finish: (options?: { readonly initialStage?: string }) => FlowSpec<Slots, Out, Req>
}
