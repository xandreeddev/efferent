import { Context, Effect, Option, Predicate, Ref, Result, Schema, Stream } from "effect"
import { Tool, Toolkit } from "effect/ai"
import type { AiError } from "effect/ai"
import { approve } from "../approval/approval.entity.functions.js"
import type { ApprovalRequest } from "../approval/approval.entity.js"
import type { Approval } from "../approval/approval.port.js"
import { progressEvent } from "../render/render.entity.js"
import { showView } from "../render/render.entity.functions.js"
import { CurrentTurn } from "../turn/current-turn.port.js"
import type { RunningTurn } from "../turn/current-turn.port.js"
import { SentWhole } from "../turn/sent-whole.port.js"
import type { ToolRiskLevel } from "../turn/tool-risk.entity.js"
import { ToolRisk } from "../turn/tool-risk.port.js"
import type {
  BoundErasedTool,
  DefinedFreerTool,
  DefineFreerToolOptions,
  FailToolPacket,
  FreerApprovalOutcome,
  FreerOp,
  FreerPortOps,
  FreerStateOps,
  FreerToolContext,
  FreerToolsReq,
  ReqOfPacket,
  RunEffectPacket,
  StateOpPacket,
} from "./freer.entity.js"

const wordsOfUnknown = (error: unknown): string =>
  Predicate.hasProperty(error, "message") && Predicate.isString(error.message) && error.message.length > 0
    ? error.message
    : Predicate.isString(error)
      ? error
      : Predicate.isObject(error) && !(error instanceof Error)
        ? JSON.stringify(error) ?? String(error)
        : String(error)

/**
 * Lift an `Effect<A, E, R>` into a Coyoneda `FreerOp` generator packet with zero casts or non-null assertions.
 *
 * @public
 */
export const liftEffectOp = <A, E, R = never>(
  label: string,
  effect: Effect.Effect<A, E, R>,
): FreerOp<RunEffectPacket<R>, A> => ({
  *[Symbol.iterator]() {
    let box: { readonly value: A } | undefined
    while (box === undefined) {
      yield {
        _tag: "RunEffect" as const,
        label,
        run: (_turnOpt) =>
          Effect.map(effect, (value) => {
            box = { value }
          }),
      }
    }
    return box.value
  },
})

/**
 * Lift an Effect requiring the open `RunningTurn` into a `FreerOp` without leaking `CurrentTurn` into `Req`.
 *
 * @public
 */
export const liftTurnEffectOp = <A, E, R = never>(
  label: string,
  build: (turn: RunningTurn) => Effect.Effect<A, E, R>,
): FreerOp<RunEffectPacket<R>, A> => ({
  *[Symbol.iterator]() {
    let box: { readonly value: A } | undefined
    while (box === undefined) {
      yield {
        _tag: "RunEffect" as const,
        label,
        run: (turnOpt) =>
          Option.match(turnOpt, {
            onNone: () => Effect.die(new Error(`${label} requires an active RunningTurn`)),
            onSome: (turn) =>
              Effect.map(build(turn), (value) => {
                box = { value }
              }),
          }),
      }
    }
    return box.value
  },
})

/**
 * Shared value-based `approve(request)` Freer operation returning `{ _tag: "Approved" } | { _tag: "Refused", message }`.
 *
 * @public
 */
export const freerApproveOp = (
  request: ApprovalRequest,
): FreerOp<RunEffectPacket<Approval>, FreerApprovalOutcome> =>
  liftTurnEffectOp("Approval.approve", (turn) =>
    Effect.match(Effect.provideService(approve(request), CurrentTurn, turn), {
      onFailure: (message): FreerApprovalOutcome => ({ _tag: "Refused", message }),
      onSuccess: (): FreerApprovalOutcome => ({ _tag: "Approved" }),
    }))

/**
 * Shared `port`, `portResult`, and `effect` operations for Tier 1 Freer generators.
 *
 * @public
 */
export const freerPortOps: FreerPortOps = {
  port: (service, call) =>
    liftEffectOp(service.key, Effect.flatMap(service, call)),
  portResult: (service, call) =>
    liftEffectOp(`${service.key}.result`, Effect.result(Effect.flatMap(service, call))),
  effect: (effect, label = "freer.effect") =>
    liftEffectOp(label, effect),
}

/**
 * Create immutable `state.get` and `state.update` generator operations for a turn's `State`.
 *
 * @public
 */
export const makeFreerStateOps = <State>(): FreerStateOps<State> => ({
  get: {
    *[Symbol.iterator]() {
      let box: { readonly value: State } | undefined
      while (box === undefined) {
        yield {
          _tag: "StateOp" as const,
          apply: (current: State) => {
            box = { value: current }
            return current
          },
        }
      }
      return box.value
    },
  },
  update: (updater) => ({
    *[Symbol.iterator]() {
      let box: { readonly value: State } | undefined
      while (box === undefined) {
        yield {
          _tag: "StateOp" as const,
          apply: (current: State) => {
            const next = updater(current)
            box = { value: next }
            return next
          },
        }
      }
      return box.value
    },
  }),
})

/**
 * Execute one `StateOpPacket<State>` atomically against an Effect `Ref<State>`.
 */
export const applyStatePacket = <State>(
  stateRef: Ref.Ref<State>,
  packet: StateOpPacket<State>,
): Effect.Effect<void> =>
  Ref.update(stateRef, packet.apply)

/**
 * Normalize any `Toolkit.WithHandler<Tools>` to `Toolkit.WithHandler<Record<string, Tool.Any>>` without type laundering.
 *
 * @public
 */
export const eraseToolkitWithHandler = <Tools extends Record<string, Tool.Any>, Amb = never>(
  kit: Toolkit.WithHandler<Tools>,
  ambient: Context.Context<Amb> = Context.empty() as Context.Context<Amb>,
): Toolkit.WithHandler<Record<string, BoundErasedTool>> => {
  const tools: Record<string, BoundErasedTool> = {}
  for (const [k, v] of Object.entries(kit.tools)) {
    tools[k] = v as BoundErasedTool
  }
  return {
    tools,
    handle: (name, params, toolCallId, options) =>
      Effect.flatMap(Effect.context<never>(), (callSiteCtx) => {
        const merged = Context.merge(ambient, callSiteCtx) as Context.Context<
          Tool.HandlerServices<Tools[keyof Tools]>
        >
        const rawEffect = kit.handle(
          name as keyof Tools,
          params as Tool.ParametersEncoded<Tools[keyof Tools]>,
          toolCallId,
          options,
        )
        return Effect.provide(
          Effect.map(rawEffect, (stream) => {
            const mapped = Stream.map(
              Stream.provideContext(stream, merged),
              (part): Tool.HandlerResult<BoundErasedTool> => ({
                isFailure: part.isFailure,
                result: part.result,
                encodedResult: part.encodedResult,
                preliminary: part.preliminary,
              }),
            )
            return mapped as Stream.Stream<Tool.HandlerResult<BoundErasedTool>, AiError.AiError>
          }),
          merged,
        )
      }),
  }
}

const makeToolContext = <Failure>(toolCallId: string): FreerToolContext<Failure> => ({
  ...freerPortOps,
  toolCallId,
  fromResult: <A>(result: Result.Result<A, Failure>): FreerOp<FailToolPacket<Failure>, A> => ({
    *[Symbol.iterator]() {
      if (Result.isSuccess(result)) {
        return result.success
      }
      const packet: FailToolPacket<Failure> = { _tag: "FailTool", failure: result.failure }
      return yield* failGenerator(packet)
    },
  }),
  fail: (failure: Failure): FreerOp<FailToolPacket<Failure>, never> => ({
    *[Symbol.iterator]() {
      const packet: FailToolPacket<Failure> = { _tag: "FailTool", failure }
      return yield* failGenerator(packet)
    },
  }),
  approve: freerApproveOp,
  emitView: (id, view) =>
    liftTurnEffectOp("CurrentTurn.showView", (turn) => turn.append(showView(id, view)).pipe(Effect.asVoid)),
  publishProgress: ({ id, done, total }) =>
    liftTurnEffectOp("CurrentTurn.publishProgress", (turn) =>
      turn
        .publish(progressEvent, total === undefined ? { id, done } : { id, done, total })
        .pipe(Effect.ignoreCause({ log: "Warn", message: "a tool's progress event could not be published" }))),
})

function* failGenerator<Failure>(packet: FailToolPacket<Failure>): Generator<FailToolPacket<Failure>, never, unknown> {
  for (;;) {
    yield packet
  }
}

const isFailToolPacket = (value: unknown): value is FailToolPacket<unknown> =>
  Predicate.isTagged(value, "FailTool") && Predicate.hasProperty(value, "failure")

const isRunEffectPacket = (value: unknown): value is RunEffectPacket<never> =>
  Predicate.isTagged(value, "RunEffect") && Predicate.hasProperty(value, "run")

/**
 * Define a portable Freer tool (`defineTool(name, { description, parameters, success, failure?, sentWhole?, execute })`)
 * whose `function*` body yields typed port operations (`ctx.port`, `ctx.portResult`, `ctx.approve`, `ctx.emitView`) and
 * returns failures as data (`ctx.fromResult`, `ctx.fail`) — zero `throw`, zero `try/catch`, zero `async/await`.
 *
 * @public
 */
export function defineTool<
  const Name extends string,
  Success extends Schema.Top,
  Yielded = never,
>(
  name: Name,
  options: {
    readonly description: string
    readonly parameters?: undefined
    readonly success: Success
    readonly failure?: undefined
    readonly sentWhole?: boolean
    readonly risk?: ToolRiskLevel
    readonly execute: (
      params: Record<string, never>,
      ctx: FreerToolContext<string>,
    ) => Generator<Yielded, Success["Type"], unknown>
  },
): DefinedFreerTool<
  Name,
  Schema.Struct<Record<string, never>>,
  Success,
  typeof Schema.String,
  Exclude<ReqOfPacket<Yielded>, CurrentTurn>
>
export function defineTool<
  const Name extends string,
  Success extends Schema.Top,
  Failure extends Schema.Top,
  Yielded = never,
>(
  name: Name,
  options: {
    readonly description: string
    readonly parameters?: undefined
    readonly success: Success
    readonly failure: Failure
    readonly sentWhole?: boolean
    readonly risk?: ToolRiskLevel
    readonly execute: (
      params: Record<string, never>,
      ctx: FreerToolContext<Failure["Type"]>,
    ) => Generator<Yielded, Success["Type"], unknown>
  },
): DefinedFreerTool<
  Name,
  Schema.Struct<Record<string, never>>,
  Success,
  Failure,
  Exclude<ReqOfPacket<Yielded>, CurrentTurn>
>
export function defineTool<
  const Name extends string,
  Params extends Schema.Top,
  Success extends Schema.Top,
  Yielded = never,
>(
  name: Name,
  options: Omit<DefineFreerToolOptions<Params, Success, typeof Schema.String, Yielded>, "failure"> & {
    readonly parameters: Params
    readonly failure?: undefined
  },
): DefinedFreerTool<Name, Params, Success, typeof Schema.String, Exclude<ReqOfPacket<Yielded>, CurrentTurn>>
export function defineTool<
  const Name extends string,
  Params extends Schema.Top,
  Success extends Schema.Top,
  Failure extends Schema.Top,
  Yielded = never,
>(
  name: Name,
  options: DefineFreerToolOptions<Params, Success, Failure, Yielded> & {
    readonly parameters: Params
    readonly failure: Failure
  },
): DefinedFreerTool<Name, Params, Success, Failure, Exclude<ReqOfPacket<Yielded>, CurrentTurn>>
export function defineTool<
  const Name extends string,
  Params extends Schema.Top = Schema.Struct<Record<string, never>>,
  Success extends Schema.Top = Schema.Top,
  Failure extends Schema.Top = typeof Schema.String,
  Yielded = never,
>(
  name: Name,
  options: {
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
  },
): DefinedFreerTool<Name, Params, Success, Failure, Exclude<ReqOfPacket<Yielded>, CurrentTurn>> {
  const parametersSchema = (options.parameters ?? Schema.Struct({})) as Params
  const failureSchema = (options.failure ?? Schema.String) as Failure
  const isFailureValue = Schema.is(failureSchema)
  const rawTool = Tool.make(name, {
    description: options.description,
    parameters: parametersSchema,
    success: options.success,
    failure: failureSchema,
    failureMode: "return",
  })
  const withWhole = options.sentWhole === true ? rawTool.annotate(SentWhole, true) : rawTool
  const annotatedTool = options.risk !== undefined ? withWhole.annotate(ToolRisk, options.risk) : withWhole

  const run = Effect.fnUntraced(function* (params: Params["Type"], toolCallId: string) {
    const turn = yield* CurrentTurn
    const ctx = makeToolContext<Failure["Type"]>(toolCallId)
    const iterator = options.execute(params, ctx)
    for (;;) {
      const next = iterator.next()
      if (next.done === true) {
        return next.value
      }
      const packet: unknown = next.value
      if (isFailToolPacket(packet)) {
        return yield* Effect.fail(packet.failure as Failure["Type"])
      }
      if (isRunEffectPacket(packet)) {
        const eff = packet.run(Option.some(turn)) as Effect.Effect<
          void,
          unknown,
          Exclude<ReqOfPacket<Yielded>, CurrentTurn>
        >
        const ran = yield* Effect.result(eff)
        if (Result.isFailure(ran)) {
          if (isFailureValue(ran.failure)) {
            return yield* Effect.fail(ran.failure)
          }
          const asWords: unknown = wordsOfUnknown(ran.failure)
          if (isFailureValue(asWords)) {
            return yield* Effect.fail(asWords)
          }
          return yield* Effect.die(ran.failure)
        }
      }
    }
  })

  return {
    _tag: "DefinedFreerTool",
    name,
    tool: annotatedTool,
    run,
  }
}

export const bindSingleFreerEntry = <
  Name extends string,
  P extends Schema.Top,
  S extends Schema.Top,
  F extends Schema.Top,
  R,
>(
  entry: DefinedFreerTool<Name, P, S, F, R>,
  ambient: Context.Context<R>,
) => (params: unknown, handlerCtx: { readonly toolCallId?: string }): Effect.Effect<unknown, unknown> =>
  Effect.flatMap(Effect.serviceOption(CurrentTurn), (turnOpt) =>
    Option.match(turnOpt, {
      onNone: () => Effect.die(new Error(`Tool ${entry.name} invoked without CurrentTurn`)),
      onSome: (turn) =>
        Effect.provide(
          Effect.provideService(
            entry.run(params as P["Type"], handlerCtx.toolCallId ?? entry.name),
            CurrentTurn,
            turn,
          ),
          ambient,
        ),
    }))

/**
 * Materialize an array of `DefinedFreerTool`s into a ready-to-execute Effect AI `Toolkit.WithHandler` inside the
 * current Effect context (without constructing a `Layer`), preserving every tool's schema and `SentWhole` annotation.
 *
 * @public
 */
export const materializeFreerToolkit = Effect.fnUntraced(function* <
  const List extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>,
>(
  tools: List,
): Effect.fn.Return<Toolkit.WithHandler<Record<string, BoundErasedTool>>, never, FreerToolsReq<List>> {
  const ambient = yield* Effect.context<FreerToolsReq<List>>()
  const toolList: ReadonlyArray<BoundErasedTool> = tools.map((entry): BoundErasedTool => entry.tool as BoundErasedTool)
  const kit = Toolkit.make(...toolList)
  const handlersObj: Record<
    string,
    (params: unknown, context: { readonly toolCallId?: string }) => Effect.Effect<unknown, unknown>
  > = {}
  for (const entry of tools) {
    handlersObj[entry.name] = bindSingleFreerEntry(
      entry as DefinedFreerTool<string, Schema.Top, Schema.Top, Schema.Top, FreerToolsReq<List>>,
      ambient,
    )
  }
  const handlersCtx = yield* kit.toHandlers(handlersObj as Toolkit.HandlersFrom<typeof kit.tools>)
  const resolved = yield* Effect.provide(kit, handlersCtx)
  return eraseToolkitWithHandler(resolved, ambient)
})
