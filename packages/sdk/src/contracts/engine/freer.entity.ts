import type { Context, Effect, Option, Result } from "effect"
import type { Schema } from "effect"
import type { Tool } from "effect/ai"
import type { ApprovalRequest } from "../approval/approval.entity.js"
import type { Approval } from "../approval/approval.port.js"
import type { View, ViewId } from "../render/render.entity.js"
import type { CurrentTurn, RunningTurn } from "../turn/current-turn.port.js"
import type { ToolRiskLevel } from "../turn/tool-risk.entity.js"

/**
 * Erased Effect AI `Tool` type whose handler and schema decoding/encoding services have already been bound to an
 * ambient `Context` (`Requirements = never`, `DecodingServices = never`, `EncodingServices = never`).
 *
 * @public
 */
export type BoundErasedTool = Tool.Tool<
  string,
  {
    readonly parameters: Schema.Codec<unknown>
    readonly success: Schema.Codec<unknown>
    readonly failure: Schema.Codec<unknown>
    readonly failureMode: "return"
  },
  never
>

/**
 * Covariant phantom carrier attaching required Effect services `Req` to a yielded Freer generator packet without
 * introducing contravariant output positions or type assertions.
 *
 * @public
 */
export declare const FreerReqTypeId: unique symbol

/** @public */
export interface FreerReqCarrier<out Req> {
  readonly [FreerReqTypeId]?: () => Req
}

/**
 * Extract the union of Effect services required by a yielded Freer packet `P`.
 *
 * @public
 */
export type ReqOfPacket<P> = [P] extends [never]
  ? never
  : 0 extends 1 & P
    ? never
    : [unknown] extends [P]
      ? never
      : P extends FreerReqCarrier<infer R>
        ? [unknown] extends [R]
          ? never
          : R
        : never

/**
 * Extract the union of Effect services required across every yield point of a `function*` generator `G`.
 *
 * @public
 */
export type ReqOfGenerator<G> = G extends Generator<infer P, unknown, unknown> ? ReqOfPacket<P> : never

/**
 * Yieldable Coyoneda Freer operation (`yield* op`): TypeScript extracts the exact `Out` per `yield*` while collecting
 * every yielded `Packet` into the generator's `TYield` union.
 *
 * @public
 */
export interface FreerOp<out Packet, out Out> {
  [Symbol.iterator](): Generator<Packet, Out, unknown>
}

/**
 * Self-contained Coyoneda effect packet yielded by `ctx.port`, `ctx.portResult`, `ctx.effect`, `ctx.approve`,
 * `ctx.emitView`, and `ctx.publishProgress`. Encapsulates its continuation slot inside `run` so heterogeneous output
 * types compose covariantly in `Req` with zero casts.
 *
 * @public
 */
export interface RunEffectPacket<out Req = never> extends FreerReqCarrier<Req> {
  readonly _tag: "RunEffect"
  readonly label: string
  readonly run: (turnOpt: Option.Option<RunningTurn>) => Effect.Effect<void, unknown, Req>
}

/**
 * Immutable turn-state read/update packet yielded by `ctx.state.get` and `ctx.state.update`.
 *
 * @public
 */
export interface StateOpPacket<State> extends FreerReqCarrier<never> {
  readonly _tag: "StateOp"
  readonly apply: (current: State) => State
}

/**
 * Short-circuit packet yielded by `ctx.fail(failure)` and `ctx.fromResult(result)` inside `defineTool`, returning a
 * typed tool failure as data without throwing exceptions.
 *
 * @public
 */
export interface FailToolPacket<out Failure> extends FreerReqCarrier<never> {
  readonly _tag: "FailTool"
  readonly failure: Failure
}

/**
 * Value-typed approval outcome returned by `yield* ctx.approve(request)` in `defineTool` and `.aroundTool`.
 *
 * @public
 */
export type FreerApprovalOutcome =
  | { readonly _tag: "Approved" }
  | { readonly _tag: "Refused"; readonly message: string }

/**
 * Port-calling operations shared across `defineTool`, `.init({ setup })`, `.around*` interceptors, and `customLoop`.
 *
 * @public
 */
export interface FreerPortOps {
  /** Yield an Effect service call (`yield* ctx.port(Files, (f) => f.read(path))`), lifting `Id | R` into `Req`. */
  readonly port: <Id, Shape, A, E, R = never>(
    service: Context.Service<Id, Shape>,
    call: (api: Shape) => Effect.Effect<A, E, R>,
  ) => FreerOp<RunEffectPacket<Id | R>, A>

  /** Yield an Effect service call and receive `Result<A, E>` as a pure value in the generator. */
  readonly portResult: <Id, Shape, A, E, R = never>(
    service: Context.Service<Id, Shape>,
    call: (api: Shape) => Effect.Effect<A, E, R>,
  ) => FreerOp<RunEffectPacket<Id | R>, Result.Result<A, E>>

  /** Lift any `Effect<A, E, R>` into the Freer generator, tracking `R` in `Req`. */
  readonly effect: <A, E, R = never>(
    effect: Effect.Effect<A, E, R>,
    label?: string,
  ) => FreerOp<RunEffectPacket<R>, A>
}

/**
 * Immutable per-turn state operations exposed on `ctx.state` and `step.state`.
 *
 * @public
 */
export interface FreerStateOps<State> {
  readonly get: FreerOp<StateOpPacket<State>, State>
  readonly update: (updater: (current: State) => State) => FreerOp<StateOpPacket<State>, State>
}

/**
 * Context passed to `defineTool`'s `execute: function* (params, ctx)` generator. All failures and refusals are values
 * (`ctx.fail`, `ctx.fromResult`, `ctx.portResult`); zero `throw` or `async/await`.
 *
 * @public
 */
export interface FreerToolContext<Failure> extends FreerPortOps {
  readonly toolCallId: string
  /** Unwrap a pure `Result<A, Failure>`, short-circuiting the tool with a failed result when `Result.isFailure`. */
  readonly fromResult: <A>(result: Result.Result<A, Failure>) => FreerOp<FailToolPacket<Failure>, A>
  /** Short-circuit the tool immediately with a typed `Failure` value stored as `isFailure: true`. */
  readonly fail: (failure: Failure) => FreerOp<FailToolPacket<Failure>, never>
  /** Check standing journal grants or ask `Approval` under `CurrentTurn`, returning `FreerApprovalOutcome` as a value. */
  readonly approve: (request: ApprovalRequest) => FreerOp<RunEffectPacket<Approval>, FreerApprovalOutcome>
  /** Append or replace a `ui`-tagged view card/table/list in the turn's journal (invisible to `Memory.context`). */
  readonly emitView: (id: ViewId, view: View) => FreerOp<RunEffectPacket<never>, void>
  /** Publish a live `plugin.render.progress` trace event on the open turn. */
  readonly publishProgress: (progress: {
    readonly id: ViewId
    readonly done: number
    readonly total?: number
  }) => FreerOp<RunEffectPacket<never>, void>
}

/**
 * Packets that a `defineTool` `execute` generator may yield.
 *
 * @public
 */
export type ToolGeneratorPacket<Failure, Req = never> =
  | RunEffectPacket<Req>
  | FailToolPacket<Failure>

/**
 * Options for `defineTool(name, options)` — pure `function*` Freer tool definition that compiles to an Effect AI `Tool`
 * while tracking every yielded port dependency in `Req`.
 *
 * @public
 */
export interface DefineFreerToolOptions<
  Params extends Schema.Top,
  Success extends Schema.Top,
  Failure extends Schema.Top,
  Yielded,
> {
  readonly description: string
  readonly parameters?: Params
  readonly success: Success
  readonly failure?: Failure
  readonly sentWhole?: boolean
  readonly risk?: ToolRiskLevel
  readonly execute: (
    params: Params["Type"],
    ctx: FreerToolContext<Failure["Type"]>,
  ) => Generator<Yielded, Success["Type"], unknown>
}

/**
 * Portable Freer tool definition pairing an Effect AI `Tool` schema contract with its pure `function*` generator
 * implementation and inferred service requirements `Req`.
 *
 * @public
 */
export interface DefinedFreerTool<
  Name extends string = string,
  Params extends Schema.Top = Schema.Top,
  Success extends Schema.Top = Schema.Top,
  Failure extends Schema.Top = Schema.Top,
  out Req = never,
> {
  readonly _tag: "DefinedFreerTool"
  readonly name: Name
  readonly tool: Tool.Tool<
    Name,
    {
      readonly parameters: Params
      readonly success: Success
      readonly failure: Failure
      readonly failureMode: "return"
    }
  >
  readonly run: (
    params: Params["Type"],
    toolCallId: string,
  ) => Effect.Effect<Success["Type"], Failure["Type"], Req | CurrentTurn>
  readonly [FreerReqTypeId]?: () => Req
}

/**
 * Map a tuple or array of `DefinedFreerTool`s to an Effect AI `Tools` record keyed by tool name.
 *
 * @public
 */
export type FreerToolsMap<List extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>> = {
  readonly [Item in List[number] as Item["name"]]: Item["tool"]
}

/**
 * Extract the union of Effect services `Req` required across an array of `DefinedFreerTool`s.
 *
 * @public
 */
export type FreerToolsReq<List extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>> =
  List[number] extends infer Item
    ? Item extends DefinedFreerTool<string, any, any, any, infer R>
      ? Exclude<R, CurrentTurn>
      : never
    : never
