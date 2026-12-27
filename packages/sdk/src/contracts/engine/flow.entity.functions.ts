import { Array as Arr, Effect, Match, Option, Order, Predicate, Result, Schema } from "effect"
import { dataOf, stored, toolResult } from "@xandreed/core"
import type { StoredEvent } from "@xandreed/core"
import type { ModelToolCall } from "../turn/tool-call.entity.functions.js"
import { AgentEngineError } from "./engine.entity.js"
import {
  FlowId,
  FlowOpId,
  FlowSlotId,
  flowSuspendedEvent,
  PatternAstSymbol,
  StageId,
  SuspensionTicketId,
} from "./flow.entity.js"
import type {
  CompiledFlowStage,
  FlowInspection,
  FlowOp,
  FlowSlot,
  FlowSpec,
  FlowStepEvent,
  FlowSuspensionData,
  NarrowPattern,
  PatternAst,
  PatternGuard,
  PatternLiteral,
  StageCommandContext,
  StagedFlowBuilder,
  StageNotExhaustive,
  StagePatternBuilder,
  StageToolBatchOptions,
  StageTransition,
  SubtractPattern,
  ValidStagePattern,
} from "./flow.entity.js"
import { customLoop } from "./step-algebra.entity.functions.js"
import type {
  InspectedGraphEdge,
  LoopTopology,
  StepDsl,
  StepProgramPacket,
  StepToolOutcome,
  TurnExit,
} from "./step-algebra.entity.js"

const positiveInt = (value: number | undefined, fallback: number, label: string): number => {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 1) {
    return Result.getOrThrowWith(
      Result.fail(`${label} must be a positive integer (>= 1); received ${String(value)}`),
      (msg) => new Error(msg),
    )
  }
  return value
}

const makePatternGuard = <In, Matched = In, Excluded = never>(
  ast: PatternAst,
  test: (input: In) => boolean,
): PatternGuard<In, Matched, Excluded> =>
  Object.assign((input: In): boolean => test(input), {
    [PatternAstSymbol]: ast,
  })

/**
 * Dual-carrier structural pattern combinators (`P.*`) for `flow()` stage matching:
 * - Callable boolean predicates compatible directly with Effect's `Match` at runtime;
 * - Reified JSON `PatternAst` for zero-IO `inspectFlow()`, Mermaid statecharts, and `FlowIr` serialization;
 * - Compile-time sub-union narrowing & `.exhaustive()` subtraction (`P.in`, `P.eq`, `P.any` subtract; `P.gt`,
 *   `P.startsWith`, `P.guard` refine without falsely exhausting scalar domains).
 *
 * @public
 */
export const P = {
  /** Match an exact scalar literal value and subtract it from the remaining union. */
  eq: <const V extends PatternLiteral>(value: V): PatternGuard<unknown, V, V> =>
    makePatternGuard({ _tag: "Literal", value }, (u) => u === value),

  /** Match membership in a finite literal set and subtract all matched literals from the remaining union. */
  in: <const Items extends ReadonlyArray<PatternLiteral>>(
    ...values: Items
  ): PatternGuard<unknown, Items[number], Items[number]> =>
    makePatternGuard({ _tag: "OneOf", values }, (u) => values.includes(u as Items[number])),

  /** Alias of `P.in` matching membership in a finite literal set and subtracting all matched literals. */
  oneOf: <const Items extends ReadonlyArray<PatternLiteral>>(
    ...values: Items
  ): PatternGuard<unknown, Items[number], Items[number]> =>
    makePatternGuard({ _tag: "OneOf", values }, (u) => values.includes(u as Items[number])),

  /** Match any boolean (`true | false`) and discharge both boolean branches from the remaining union. */
  boolean: (): PatternGuard<unknown, boolean, boolean> =>
    makePatternGuard({ _tag: "OneOf", values: [true, false] }, (u) => typeof u === "boolean"),

  /** Match everything unconditionally (discharging the matched position). */
  any: <A = unknown>(): PatternGuard<A, A, A> =>
    makePatternGuard({ _tag: "Any" }, () => true),

  /** Non-exhaustive numeric `>` guard (`Excluded = never`, so `.exhaustive()` still requires a fallback arm). */
  gt: (bound: number): PatternGuard<number, number, never> =>
    makePatternGuard({ _tag: "Compare", op: ">", bound }, (n) => typeof n === "number" && n > bound),

  /** Non-exhaustive numeric `>=` guard. */
  gte: (bound: number): PatternGuard<number, number, never> =>
    makePatternGuard({ _tag: "Compare", op: ">=", bound }, (n) => typeof n === "number" && n >= bound),

  /** Non-exhaustive numeric `<` guard. */
  lt: (bound: number): PatternGuard<number, number, never> =>
    makePatternGuard({ _tag: "Compare", op: "<", bound }, (n) => typeof n === "number" && n < bound),

  /** Non-exhaustive numeric `<=` guard. */
  lte: (bound: number): PatternGuard<number, number, never> =>
    makePatternGuard({ _tag: "Compare", op: "<=", bound }, (n) => typeof n === "number" && n <= bound),

  /** Non-exhaustive inclusive `[min, max]` range guard. */
  between: (min: number, max: number): PatternGuard<number, number, never> =>
    makePatternGuard({ _tag: "Between", min, max }, (n) => typeof n === "number" && n >= min && n <= max),

  /** Non-exhaustive non-empty trimmed string guard. */
  nonEmpty: (): PatternGuard<string, string, never> =>
    makePatternGuard({ _tag: "StringGuard", op: "nonEmpty" }, (s) => typeof s === "string" && s.trim().length > 0),

  /** Non-exhaustive string prefix guard. */
  startsWith: <const Prefix extends string>(prefix: Prefix): PatternGuard<string, `${Prefix}${string}`, never> =>
    makePatternGuard(
      { _tag: "StringGuard", op: "startsWith", arg: prefix },
      (s) => typeof s === "string" && s.startsWith(prefix),
    ),

  /** Non-exhaustive substring guard. */
  includes: (substring: string): PatternGuard<string, string, never> =>
    makePatternGuard(
      { _tag: "StringGuard", op: "includes", arg: substring },
      (s) => typeof s === "string" && s.includes(substring),
    ),

  /** Negate another `PatternGuard` (non-exhaustive refinement). */
  not: <In>(inner: PatternGuard<In, any, any>): PatternGuard<In, In, never> =>
    makePatternGuard({ _tag: "Not", inner: inner[PatternAstSymbol] }, (u) => !inner(u)),

  /** Escape hatch for domain value predicates that MUST carry a static label for `inspectFlow()`. */
  guard: <A>(label: string, test: (value: A) => boolean): PatternGuard<A, A, never> =>
    makePatternGuard({ _tag: "NamedGuard", label }, test),
} as const

const isPatternGuard = (value: unknown): value is PatternGuard<unknown, unknown, unknown> =>
  typeof value === "function" && Predicate.hasProperty(value, PatternAstSymbol)

/**
 * Extract the pure JSON `PatternAst` from a `stage.when(pattern, ...)` argument (plain object literals, scalar
 * literals, and `P.*` guards).
 *
 * @public
 */
export const extractPatternAst = (pattern: unknown): PatternAst => {
  if (isPatternGuard(pattern)) {
    return pattern[PatternAstSymbol]
  }
  if (pattern === null || typeof pattern === "string" || typeof pattern === "number" || typeof pattern === "boolean") {
    return { _tag: "Literal", value: pattern }
  }
  if (Predicate.isObject(pattern)) {
    const keys = Arr.sort(Object.keys(pattern), Order.String)
    return {
      _tag: "Struct",
      fields: keys
        .filter((k) => pattern[k] !== undefined)
        .map((k) => ({
          key: k,
          pattern: extractPatternAst(pattern[k]),
        })),
    }
  }
  return { _tag: "Any" }
}

/**
 * Render a `PatternAst` into a concise, human-readable guard expression for `inspectFlow()` and Mermaid diagrams.
 *
 * @public
 */
export const formatPatternAst = (ast: PatternAst): string =>
  Match.valueTags(ast, {
    Any: () => "_",
    Literal: ({ value }) => JSON.stringify(value),
    OneOf: ({ values }) => `in(${values.map((v) => JSON.stringify(v)).join(", ")})`,
    Compare: ({ op, bound }) => `${op} ${bound}`,
    Between: ({ min, max }) => `between(${min}, ${max})`,
    StringGuard: ({ op, arg }) => (arg === undefined ? op : `${op}(${JSON.stringify(arg)})`),
    Not: ({ inner }) => `not(${formatPatternAst(inner)})`,
    NamedGuard: ({ label }) => label,
    Struct: ({ fields }) =>
      fields.length === 0
        ? "_"
        : fields
          .map(({ key, pattern }) =>
            Match.valueTags(pattern, {
              Literal: ({ value }) => `${key} == ${JSON.stringify(value)}`,
              Compare: ({ op, bound }) => `${key} ${op} ${bound}`,
              Any: () => `${key}: _`,
              OneOf: () => `${key}: ${formatPatternAst(pattern)}`,
              Between: () => `${key}: ${formatPatternAst(pattern)}`,
              StringGuard: () => `${key}: ${formatPatternAst(pattern)}`,
              Not: () => `${key}: ${formatPatternAst(pattern)}`,
              NamedGuard: () => `${key}: ${formatPatternAst(pattern)}`,
              Struct: () => `${key}: ${formatPatternAst(pattern)}`,
            }))
          .join(" && "),
  })

/**
 * Evaluate a `PatternAst` or structural pattern object containing `P.*` guards against a runtime event value.
 *
 * @public
 */
export const compilePatternPredicate = (pattern: unknown): ((input: unknown) => boolean) => {
  if (isPatternGuard(pattern)) {
    return (input) => pattern(input)
  }
  if (pattern === null || typeof pattern === "string" || typeof pattern === "number" || typeof pattern === "boolean") {
    return (input) => input === pattern
  }
  if (Predicate.isObject(pattern)) {
    const fieldChecks = Object.keys(pattern)
      .filter((k) => pattern[k] !== undefined)
      .map((k) => ({ key: k, check: compilePatternPredicate(pattern[k]) }))
    return (input) => {
      if (!Predicate.isObject(input)) return false
      return fieldChecks.every(({ key, check }) => check(input[key]))
    }
  }
  return () => true
}

/**
 * Fold the latest unresolved `FlowSuspensionData` (`plugin.engine.suspended`) from a session's journal records.
 *
 * @public
 */
export const suspendedCursorOf = (records: ReadonlyArray<StoredEvent>): Option.Option<FlowSuspensionData> => {
  let latest = Option.none<FlowSuspensionData>()
  for (const record of records) {
    const suspended = dataOf(flowSuspendedEvent, record)
    if (Option.isSome(suspended)) {
      latest = suspended
    }
  }
  return latest
}

/**
 * Define a schema-validated, replay-safe atomic Effect flow operation (`defineOp(name, { input, output }, handler)`).
 *
 * Use `defineOp` for deterministic or single-shot domain operations (verifying citations, querying `Findings`, running a
 * Lean/test verifier) invoked inside `flow()` stage handlers via `yield* ctx.op(myOp, payload)`.
 *
 * @public
 */
export const defineOp = <
  const Name extends string,
  InSchema extends Schema.Codec<any, any, never, never>,
  OutSchema extends Schema.Codec<any, any, never, never>,
  OpErr = never,
  OpReq = never,
>(
  name: Name,
  schemas: {
    readonly input: InSchema
    readonly output: OutSchema
  },
  handler: (
    input: InSchema["Type"],
  ) => Effect.Effect<OutSchema["Type"], OpErr, OpReq>,
): FlowOp<Name, InSchema["Type"], OutSchema["Type"], OpReq> => {
  const checked = Schema.decodeUnknownOption(FlowOpId)(name)
  if (Option.isNone(checked)) {
    return Result.getOrThrowWith(
      Result.fail(`defineOp name must match /^[a-zA-Z][a-zA-Z0-9_.-]*$/ (<= 80 chars); received "${name}"`),
      (msg) => new Error(msg),
    )
  }
  const id = checked.value as FlowOpId & Name
  return {
    _tag: "FlowOp",
    id,
    input: schemas.input,
    output: schemas.output,
    run: Effect.fn(`flow.op.${id}`)(function* (rawInput: InSchema["Type"]) {
      const invalidInMessage = `FlowOp "${id}" rejected invalid input`
      const failedRunMessage = `FlowOp "${id}" failed`
      const invalidOutMessage = `FlowOp "${id}" returned invalid output`
      const validIn = yield* Effect.mapError(
        Schema.decodeUnknownEffect(schemas.input)(rawInput),
        (cause) =>
          new AgentEngineError({
            reason: "ExecutionFailed",
            message: invalidInMessage,
            cause,
          }),
      )
      const rawOut = yield* Effect.mapError(handler(validIn), (cause) =>
        new AgentEngineError({
          reason: "ExecutionFailed",
          message: failedRunMessage,
          cause,
        }))
      return yield* Effect.mapError(
        Schema.decodeUnknownEffect(schemas.output)(rawOut),
        (cause) =>
          new AgentEngineError({
            reason: "ExecutionFailed",
            message: invalidOutMessage,
            cause,
          }),
      )
    }),
  }
}

/**
 * Declare a typed abstract operation slot (`flowSlot(name, { input, output })`) on a reusable flow skeleton.
 *
 * Framework or platform authors place slots in shared flow templates (`flow("review").slots({ CheckComplete })...`),
 * inspect and test the flow topology with zero IO, and let each application bind concrete Effect implementations via
 * `template.bind({ CheckComplete: Effect.fn(...) })`.
 *
 * @public
 */
export const flowSlot = <
  const Name extends string,
  InSchema extends Schema.Codec<any, any, never, never>,
  OutSchema extends Schema.Codec<any, any, never, never>,
>(
  name: Name,
  schemas: {
    readonly input: InSchema
    readonly output: OutSchema
  },
): FlowSlot<Name, InSchema["Type"], OutSchema["Type"]> => {
  const checked = Schema.decodeUnknownOption(FlowSlotId)(name)
  if (Option.isNone(checked)) {
    return Result.getOrThrowWith(
      Result.fail(`flowSlot name must match /^[a-zA-Z][a-zA-Z0-9_.-]*$/ (<= 80 chars); received "${name}"`),
      (msg) => new Error(msg),
    )
  }
  return {
    _tag: "FlowSlot",
    id: checked.value as FlowSlotId & Name,
    input: schemas.input,
    output: schemas.output,
  }
}

interface InternalArm<Out, Req> {
  readonly patternAst: PatternAst
  readonly guardLabel: string
  readonly staticTargets: ReadonlyArray<string>
  readonly predicate: (event: unknown) => boolean
  readonly run: (
    event: unknown,
    ctx: StageCommandContext<Out, any, any>,
  ) => Effect.Effect<StageTransition<Out>, AgentEngineError, Req>
}

const probeStaticTargets = <Out>(
  stageId: string,
  handler: (event: any, ctx: StageCommandContext<Out, any, any>) => unknown,
  explicitTargets?: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  if (explicitTargets !== undefined && explicitTargets.length > 0) {
    return explicitTargets
  }
  const source = Function.prototype.toString.call(handler)
  const detected = new Set<string>()
  for (const m of source.matchAll(/\.goto\(\s*["']([a-zA-Z][a-zA-Z0-9_-]*)["']/g)) {
    if (m[1] !== undefined) detected.add(m[1])
  }
  if (/\.runTools\(/.test(source) || /\.continue\(/.test(source)) {
    detected.add(stageId)
  }
  if (/\.deliverOnce\(/.test(source) || /\.deliverStaged\(/.test(source)) {
    detected.add("completed")
  }
  if (/\.release\(/.test(source)) {
    detected.add("suspended")
  }
  if (/\.finishStepCap\(/.test(source)) {
    detected.add("step_cap")
  }
  return detected.size === 0 ? [stageId] : Array.from(detected)
}

const makeStagePatternBuilder = <
  Events,
  Out,
  Slots extends Readonly<Record<string, FlowSlot<any, any, any>>>,
  StageInput,
  Req = never,
>(
  meta: {
    readonly id: StageId
    readonly kind: "model" | "action"
    readonly maxSteps: number
    readonly maxVisits: number
    readonly toolChoice: "auto" | "none"
    readonly onSpendRefusal: "fail-turn" | "return"
    readonly entryNote: Option.Option<string>
    readonly actionRun?: (ctx: StageCommandContext<Out, any, any>) => Effect.Effect<unknown, AgentEngineError, any>
  },
  arms: ReadonlyArray<InternalArm<Out, Req>>,
): StagePatternBuilder<Events, Out, Slots, StageInput, Req> => {
  const when = <const Pat extends ValidStagePattern<Events>, ArmReq = never>(
    pattern: Pat,
    handler: (
      event: NarrowPattern<Events, Pat>,
      ctx: StageCommandContext<Out, Slots, StageInput>,
    ) => StageTransition<Out, ArmReq> | Effect.Effect<StageTransition<Out, ArmReq>, AgentEngineError, ArmReq>,
    options?: { readonly targets?: ReadonlyArray<string> },
  ): StagePatternBuilder<SubtractPattern<Events, Pat>, Out, Slots, StageInput, Req | ArmReq> => {
    const patternAst = extractPatternAst(pattern)
    const predicate = compilePatternPredicate(pattern)
    const staticTargets = probeStaticTargets<Out>(meta.id, handler, options?.targets)
    const nextArm: InternalArm<Out, Req | ArmReq> = {
      patternAst,
      guardLabel: formatPatternAst(patternAst),
      staticTargets,
      predicate,
      run: (ev, ctx) => {
        const res = handler(ev as NarrowPattern<Events, Pat>, ctx)
        return Effect.isEffect(res)
          ? (res as Effect.Effect<StageTransition<Out>, AgentEngineError, Req | ArmReq>)
          : Effect.succeed(res as StageTransition<Out>)
      },
    }
    return makeStagePatternBuilder<SubtractPattern<Events, Pat>, Out, Slots, StageInput, Req | ArmReq>(meta, [
      ...arms,
      nextArm,
    ])
  }

  const otherwise = <ArmReq = never>(
    handler: (
      event: Events,
      ctx: StageCommandContext<Out, Slots, StageInput>,
    ) => StageTransition<Out, ArmReq> | Effect.Effect<StageTransition<Out, ArmReq>, AgentEngineError, ArmReq>,
    options?: { readonly targets?: ReadonlyArray<string> },
  ): StagePatternBuilder<never, Out, Slots, StageInput, Req | ArmReq> => {
    const patternAst: PatternAst = { _tag: "Any" }
    const staticTargets = probeStaticTargets<Out>(meta.id, handler, options?.targets)
    const nextArm: InternalArm<Out, Req | ArmReq> = {
      patternAst,
      guardLabel: "_",
      staticTargets,
      predicate: () => true,
      run: (ev, ctx) => {
        const res = handler(ev as Events, ctx)
        return Effect.isEffect(res)
          ? (res as Effect.Effect<StageTransition<Out>, AgentEngineError, Req | ArmReq>)
          : Effect.succeed(res as StageTransition<Out>)
      },
    }
    return makeStagePatternBuilder<never, Out, Slots, StageInput, Req | ArmReq>(meta, [...arms, nextArm])
  }

  const sealStage = (): CompiledFlowStage<Out, Req> => ({
    id: meta.id,
    kind: meta.kind,
    maxSteps: meta.maxSteps,
    maxVisits: meta.maxVisits,
    toolChoice: meta.toolChoice,
    onSpendRefusal: meta.onSpendRefusal,
    entryNote: meta.entryNote,
    arms,
    ...(meta.actionRun === undefined ? {} : { actionRun: meta.actionRun }),
  })

  return {
    when,
    otherwise,
    exhaustive: sealStage as [Events] extends [never]
      ? () => CompiledFlowStage<Out, Req>
      : StageNotExhaustive<Events>,
  }
}

const renderMermaidStatechart = (
  initialStage: StageId,
  edges: ReadonlyArray<InspectedGraphEdge>,
): string => {
  const lines = ["stateDiagram-v2", `  [*] --> ${initialStage}`]
  for (const edge of edges) {
    const terminal = edge.to === "completed" || edge.to === "step_cap" || edge.to === "suspended"
    const cleanGuard = edge.guard.replaceAll("\"", "'")
    lines.push(`  ${edge.from} --> ${edge.to}: ${cleanGuard}`)
    if (terminal) {
      lines.push(`  ${edge.to} --> [*]`)
    }
  }
  return lines.join("\n")
}

const stringifyCandidate = (output: unknown, explicitText?: string): string => {
  if (explicitText !== undefined) return explicitText
  if (typeof output === "string") return output
  return JSON.stringify(output) ?? String(output)
}

function* executeFlowGenerator<Out, Req>(
  flowId: FlowId,
  initialStage: StageId,
  stages: ReadonlyArray<CompiledFlowStage<Out, Req>>,
  declaredSlots: Readonly<Record<string, FlowSlot<any, any, any>>>,
  boundHandlers: Readonly<Record<string, (input: unknown) => Effect.Effect<unknown, AgentEngineError, Req>>>,
  step: StepDsl<any>,
): Generator<StepProgramPacket<any, Req>, TurnExit, unknown> {
  const stageMap = new Map<string, CompiledFlowStage<Out, Req>>(stages.map((s) => [s.id, s]))
  const visitCounts = new Map<string, number>()

  let currentStageId: string = initialStage
  let pendingNote = Option.none<string>()
  let pendingToolChoice = Option.none<"auto" | "none">()
  let currentStageInput: unknown = undefined
  let stagedCandidate = Option.none<Out>()
  let stagedSummaryText = Option.none<string>()
  let globalStepCount = 0
  let lastModelText = ""

  const makeCtx = (stageInput: unknown): StageCommandContext<Out, any, any> => ({
    stageInput,
    get stagedCandidate() {
      return stagedCandidate
    },
    stageCandidate: (candidate: Out, summaryText?: string) => {
      stagedCandidate = Option.some(candidate)
      if (summaryText !== undefined) {
        stagedSummaryText = Option.some(summaryText)
      }
    },
    runTools: (calls, options = {}) => ({
      _tag: "RunTools",
      calls,
      options,
    }),
    continue: (options = {}) => ({
      _tag: "ContinueStage",
      note: Option.fromNullishOr(options.note),
      toolChoice: Option.fromNullishOr(options.toolChoice),
    }),
    goto: (targetStage, options = {}) => ({
      _tag: "GotoStage",
      targetStage,
      note: Option.fromNullishOr(options.note),
      stageInput: options.input,
    }),
    deliverOnce: (output, text) => ({
      _tag: "DeliverOnce",
      output,
      text: stringifyCandidate(output, text),
    }),
    deliverStaged: (fallbackOutput, fallbackText) =>
      Option.match(stagedCandidate, {
        onSome: (candidate) => ({
          _tag: "DeliverOnce" as const,
          output: candidate,
          text: stringifyCandidate(
            candidate,
            Option.match(stagedSummaryText, { onSome: (s) => s, onNone: () => fallbackText }),
          ),
        }),
        onNone: () => ({
          _tag: "DeliverOnce" as const,
          output: fallbackOutput,
          text: stringifyCandidate(fallbackOutput, fallbackText),
        }),
      }),
    release: (ticket) => ({
      _tag: "ReleaseTurn",
      ticketId: Option.fromNullishOr(ticket.ticketId),
      reason: ticket.reason,
      payload: Option.fromNullishOr(ticket.payload),
    }),
    finishStepCap: (text) => ({
      _tag: "FinishStepCap",
      text: text ?? lastModelText,
    }),
    op: (operation, input) => operation.run(input),
    slot: (slotDef: FlowSlot<any, any, any>, input: unknown) => {
      const slotEntry = Object.entries(declaredSlots).find(([, s]) => s.id === slotDef.id)
      const lookupKey = slotEntry === undefined ? slotDef.id : slotEntry[0]
      const boundFn = boundHandlers[lookupKey] ?? boundHandlers[slotDef.id]
      if (boundFn === undefined) {
        const unboundMsg = `Flow "${flowId}" invoked unbound flowSlot`
        return Effect.fail(
          new AgentEngineError({
            reason: "InvalidDefinition",
            message: unboundMsg,
          }),
        )
      }
      const badSlotInMsg = `Flow "${flowId}" flowSlot rejected invalid input`
      const badSlotOutMsg = `Flow "${flowId}" flowSlot returned invalid output`
      return Effect.flatMap(
        Effect.mapError(
          Schema.decodeUnknownEffect(slotDef.input)(input),
          (cause) =>
            new AgentEngineError({
              reason: "ExecutionFailed",
              message: badSlotInMsg,
              cause,
            }),
        ),
        (validIn) =>
          Effect.flatMap(boundFn(validIn), (rawOut) =>
            Effect.mapError(
              Schema.decodeUnknownEffect(slotDef.output)(rawOut),
              (cause) =>
                new AgentEngineError({
                  reason: "ExecutionFailed",
                  message: badSlotOutMsg,
                  cause,
                }),
            )),
      ) as Effect.Effect<any, AgentEngineError>
    },
  })

  const dispatchArms = function* (
    stage: CompiledFlowStage<Out, Req>,
    event: unknown,
    ctx: StageCommandContext<Out, any, any>,
  ): Generator<StepProgramPacket<any, Req>, StageTransition<Out>, unknown> {
    const matched = stage.arms.find((arm) => arm.predicate(event))
    if (matched === undefined) {
      return yield* step.effect(
        Effect.fail(
          new AgentEngineError({
            reason: "ExecutionFailed",
            message: `Flow "${flowId}" stage "${stage.id}" matched no arm for event`,
            cause: event,
          }),
        ),
        `flow.${flowId}.${stage.id}.unmatched`,
      )
    }
    return yield* step.effect(matched.run(event, ctx), `flow.${flowId}.${stage.id}.arm`)
  }

  for (;;) {
    const stage = stageMap.get(currentStageId)
    if (stage === undefined) {
      return yield* step.effect(
        Effect.fail(
          new AgentEngineError({
            reason: "InvalidDefinition",
            message: `Flow "${flowId}" transitioned to unknown stage "${currentStageId}"`,
          }),
        ),
        `flow.${flowId}.unknown_stage`,
      )
    }

    const nextVisit = (visitCounts.get(stage.id) ?? 0) + 1
    if (nextVisit > stage.maxVisits) {
      return yield* step.finish("step-cap", lastModelText)
    }
    visitCounts.set(stage.id, nextVisit)

    if (Option.isSome(stage.entryNote) && Option.isNone(pendingNote)) {
      pendingNote = stage.entryNote
    }

    const ctx = makeCtx(currentStageInput)

    if (stage.kind === "action" && stage.actionRun !== undefined) {
      const actionResult = yield* step.effect(stage.actionRun(ctx), `flow.${flowId}.${stage.id}.action`)
      const transition = yield* dispatchArms(stage, actionResult, ctx)
      const actionOutcome = Match.valueTags(transition, {
        DeliverOnce: (t) => ({ kind: "finish" as const, outcome: "completed" as const, text: t.text }),
        FinishStepCap: (t) => ({ kind: "finish" as const, outcome: "step-cap" as const, text: t.text }),
        ReleaseTurn: (t) => ({ kind: "release" as const, ticket: t }),
        GotoStage: (t) => ({ kind: "goto" as const, target: t }),
        RunTools: () => ({ kind: "finish" as const, outcome: "completed" as const, text: lastModelText }),
        ContinueStage: () => ({ kind: "finish" as const, outcome: "completed" as const, text: lastModelText }),
        PhantomReq: () => ({ kind: "finish" as const, outcome: "completed" as const, text: lastModelText }),
      })
      if (actionOutcome.kind === "release") {
        const ticketId = SuspensionTicketId.make(
          Option.getOrElse(actionOutcome.ticket.ticketId, () => `${flowId}:${stage.id}:${nextVisit}:${globalStepCount}`),
        )
        const suspensionData: FlowSuspensionData = {
          ticketId,
          cursor: {
            flowId,
            stageId: stage.id,
            visit: nextVisit,
            step: globalStepCount,
          },
          reason: actionOutcome.ticket.reason,
          ...(Option.isSome(actionOutcome.ticket.payload) ? { payload: actionOutcome.ticket.payload.value } : {}),
          ...(Option.isSome(stagedSummaryText) ? { stagedText: stagedSummaryText.value } : {}),
        }
        yield* step.recordNote({ kind: "draft", draft: stored(flowSuspendedEvent, suspensionData) })
        return yield* step.finish("completed", lastModelText)
      }
      if (actionOutcome.kind === "goto") {
        currentStageId = actionOutcome.target.targetStage
        pendingNote = actionOutcome.target.note
        currentStageInput = actionOutcome.target.stageInput
        continue
      }
      return yield* step.finish(actionOutcome.outcome, actionOutcome.text)
    }

    // Model-driven stage loop (1..stage.maxSteps)
    let stageStep = 0
    let transitionedToAnotherStage = false

    while (stageStep <= stage.maxSteps) {
      if (stageStep === stage.maxSteps) {
        const capEvent: FlowStepEvent = {
          type: "stage.cap",
          step: globalStepCount,
          stageStep,
          lastText: lastModelText,
        }
        const capTr = yield* dispatchArms(stage, capEvent, ctx)
        const capOutcome = Match.valueTags(capTr, {
          DeliverOnce: (t) => ({ kind: "finish" as const, outcome: "completed" as const, text: t.text }),
          FinishStepCap: (t) => ({ kind: "finish" as const, outcome: "step-cap" as const, text: t.text }),
          GotoStage: (t) => ({ kind: "goto" as const, target: t }),
          ReleaseTurn: (t) => ({ kind: "release" as const, ticket: t }),
          RunTools: () => ({ kind: "finish" as const, outcome: "step-cap" as const, text: lastModelText }),
          ContinueStage: () => ({ kind: "finish" as const, outcome: "step-cap" as const, text: lastModelText }),
          PhantomReq: () => ({ kind: "finish" as const, outcome: "step-cap" as const, text: lastModelText }),
        })
        if (capOutcome.kind === "goto") {
          currentStageId = capOutcome.target.targetStage
          pendingNote = capOutcome.target.note
          currentStageInput = capOutcome.target.stageInput
          transitionedToAnotherStage = true
          break
        }
        if (capOutcome.kind === "release") {
          const ticketId = SuspensionTicketId.make(
            Option.getOrElse(capOutcome.ticket.ticketId, () => `${flowId}:${stage.id}:${nextVisit}:${globalStepCount}`),
          )
          yield* step.recordNote({
            kind: "draft",
            draft: stored(flowSuspendedEvent, {
              ticketId,
              cursor: { flowId, stageId: stage.id, visit: nextVisit, step: globalStepCount },
              reason: capOutcome.ticket.reason,
              ...(Option.isSome(capOutcome.ticket.payload) ? { payload: capOutcome.ticket.payload.value } : {}),
            }),
          })
          return yield* step.finish("completed", lastModelText)
        }
        return yield* step.finish(capOutcome.outcome, capOutcome.text)
      }

      stageStep += 1
      globalStepCount += 1

      const prompt = yield* step.assemblePrompt(
        Option.match(pendingNote, {
          onNone: () => ({}),
          onSome: (extraTailNote) => ({ extraTailNote }),
        }),
      )
      pendingNote = Option.none()

      const effectiveToolChoice = Option.getOrElse(pendingToolChoice, () => stage.toolChoice)
      pendingToolChoice = Option.none()

      const reply = yield* step.infer(prompt, {
        toolChoice: effectiveToolChoice,
        onRefusal: stage.onSpendRefusal,
      })

      if (reply.text.length > 0) {
        lastModelText = reply.text
      }

      const firstEvent: FlowStepEvent = Option.match(reply.spendRefused, {
        onSome: (refusal): FlowStepEvent => ({
          type: "spend.refused",
          step: globalStepCount,
          stageStep,
          message: refusal.message,
          requestedUsd: refusal.requested,
          committedUsd: refusal.committed,
          capUsd: refusal.cap,
        }),
        onNone: (): FlowStepEvent =>
          reply.calls.length > 0
            ? {
              type: "tools.requested",
              step: globalStepCount,
              stageStep,
              text: reply.text,
              calls: reply.calls,
            }
            : {
              type: "answer.ready",
              step: globalStepCount,
              stageStep,
              text: reply.text,
            },
      })

      let transition = yield* dispatchArms(stage, firstEvent, ctx)

      if (transition._tag === "RunTools") {
        const outcomes = yield* executeFilteredToolBatch(step, transition.calls, transition.options)
        yield* step.drainSteers()
        const failedCount = outcomes.filter((o) => o._tag === "Failed" || o._tag === "Refused").length
        const refusedCount = outcomes.filter((o) => o._tag === "Refused").length
        const completedEvent: FlowStepEvent = {
          type: "tools.completed",
          step: globalStepCount,
          stageStep,
          calls: transition.calls,
          outcomes,
          failedCount,
          refusedCount,
          anyFailed: failedCount > 0,
        }
        transition = yield* dispatchArms(stage, completedEvent, ctx)
      }

      const stepDecision = Match.valueTags(transition, {
        ContinueStage: (t) => ({ kind: "continue" as const, target: t }),
        GotoStage: (t) => ({ kind: "goto" as const, target: t }),
        DeliverOnce: (t) => ({ kind: "finish" as const, outcome: "completed" as const, text: t.text }),
        FinishStepCap: (t) => ({ kind: "finish" as const, outcome: "step-cap" as const, text: t.text }),
        ReleaseTurn: (t) => ({ kind: "release" as const, ticket: t }),
        RunTools: () => ({ kind: "continue_noop" as const }),
        PhantomReq: () => ({ kind: "continue_noop" as const }),
      })
      if (stepDecision.kind === "continue") {
        pendingNote = stepDecision.target.note
        pendingToolChoice = stepDecision.target.toolChoice
        continue
      }
      if (stepDecision.kind === "continue_noop") {
        continue
      }
      if (stepDecision.kind === "goto") {
        currentStageId = stepDecision.target.targetStage
        pendingNote = stepDecision.target.note
        currentStageInput = stepDecision.target.stageInput
        transitionedToAnotherStage = true
        break
      }
      if (stepDecision.kind === "finish") {
        return yield* step.finish(stepDecision.outcome, stepDecision.text)
      }
      if (stepDecision.kind === "release") {
        const ticketId = SuspensionTicketId.make(
          Option.getOrElse(stepDecision.ticket.ticketId, () => `${flowId}:${stage.id}:${nextVisit}:${globalStepCount}`),
        )
        yield* step.recordNote({
          kind: "draft",
          draft: stored(flowSuspendedEvent, {
            ticketId,
            cursor: { flowId, stageId: stage.id, visit: nextVisit, step: globalStepCount },
            reason: stepDecision.ticket.reason,
            ...(Option.isSome(stepDecision.ticket.payload) ? { payload: stepDecision.ticket.payload.value } : {}),
            ...(Option.isSome(stagedSummaryText) ? { stagedText: stagedSummaryText.value } : {}),
          }),
        })
        return yield* step.finish("completed", lastModelText)
      }
    }

    if (!transitionedToAnotherStage) {
      return yield* step.finish("step-cap", lastModelText)
    }
  }
}

/**
 * Default model-facing refusal text recorded when a staged flow runs `ctx.runTools(calls, { only })` and the model
 * calls a tool outside `only` (`ADR 0054`).
 *
 * @public
 */
export const stageOnlyRefusalText = (only: ReadonlyArray<string>): string =>
  `This stage allows only [${only.join(", ")}]; skipped non-allowed tool call.`

function* executeFilteredToolBatch<State>(
  step: StepDsl<State>,
  calls: ReadonlyArray<ModelToolCall>,
  options: StageToolBatchOptions,
): Generator<StepProgramPacket<State, never>, ReadonlyArray<StepToolOutcome>, unknown> {
  const allowSet = options.only === undefined ? undefined : new Set(options.only)
  if (allowSet === undefined) {
    return yield* step.executeTools(
      calls,
      options.concurrency === undefined ? {} : { concurrency: options.concurrency },
    )
  }

  // Execute in exact call index order when filtering so toolResult records pair 1:1 with AssistantMessage.toolCalls!
  const refusalText = options.refuseSkippedMessage ?? stageOnlyRefusalText(options.only!)
  const results: Array<StepToolOutcome> = []
  for (const call of calls) {
    if (allowSet.has(call.name)) {
      const [single] = yield* step.executeTools([call], { concurrency: 1 })
      if (single !== undefined) results.push(single)
    } else {
      yield* step.recordNote({
        kind: "draft",
        draft: toolResult({ id: call.id, name: call.name }, refusalText, true),
      })
      results.push({
        _tag: "Refused",
        callId: call.id,
        name: call.name,
        message: refusalText,
      })
    }
  }
  return results
}

const makeFlowSpec = <
  UnboundSlots extends Readonly<Record<string, FlowSlot<any, any, any>>>,
  Out,
  Req,
>(config: {
  readonly id: FlowId
  readonly initialStage: StageId
  readonly stages: ReadonlyArray<CompiledFlowStage<Out, Req>>
  readonly declaredSlots: Readonly<Record<string, FlowSlot<any, any, any>>>
  readonly boundHandlers: Readonly<Record<string, (input: unknown) => Effect.Effect<unknown, AgentEngineError, Req>>>
}): FlowSpec<UnboundSlots, Out, Req> => {
  const maxTotalModelSteps = Math.max(
    1,
    config.stages.reduce((acc, s) => acc + (s.kind === "model" ? s.maxSteps * s.maxVisits : 0), 0),
  )

  const inspect = (): FlowInspection => {
    const edges: Array<InspectedGraphEdge & { readonly pattern: PatternAst }> = []
    for (const stage of config.stages) {
      for (const arm of stage.arms) {
        for (const to of arm.staticTargets) {
          edges.push({
            from: stage.id,
            to,
            guard: arm.guardLabel,
            pattern: arm.patternAst,
          })
        }
      }
    }
    const allSlotKeys = Object.keys(config.declaredSlots)
    const boundSlotKeys = allSlotKeys.filter((k) => Object.hasOwn(config.boundHandlers, k))
    const unboundSlots = allSlotKeys.filter((k) => !Object.hasOwn(config.boundHandlers, k))
    return {
      id: config.id,
      initialStage: config.initialStage,
      maxTotalModelSteps,
      stages: config.stages.map((s) => ({
        id: s.id,
        kind: s.kind,
        maxSteps: s.maxSteps,
        maxVisits: s.maxVisits,
      })),
      edges,
      unboundSlots,
      boundSlots: boundSlotKeys,
      mermaid: renderMermaidStatechart(config.initialStage, edges),
    }
  }

  const inspectGraph = () => {
    const report = inspect()
    return {
      maxTotalModelSteps: report.maxTotalModelSteps,
      states: [
        ...report.stages.map((s) => s.id),
        "completed",
        "step_cap",
      ],
      edges: report.edges.map(({ from, to, guard }) => ({ from, to, guard })),
    }
  }

  const toTopology = (): LoopTopology<any, Req> =>
    customLoop(
      { maxSteps: maxTotalModelSteps },
      (step) =>
        executeFlowGenerator(
          config.id,
          config.initialStage,
          config.stages,
          config.declaredSlots,
          config.boundHandlers,
          step,
        ),
    )

  function bind<
    Handlers extends Partial<{
      readonly [K in keyof UnboundSlots]: UnboundSlots[K] extends FlowSlot<any, infer In, infer SlotOut>
        ? (input: In) => Effect.Effect<SlotOut, AgentEngineError, any>
        : never
    }>,
  >(
    handlers: Handlers,
  ): FlowSpec<
    Omit<UnboundSlots, keyof Handlers>,
    Out,
    | Req
    | {
      [K in keyof Handlers]: Handlers[K] extends (input: any) => Effect.Effect<any, any, infer R> ? R : never
    }[keyof Handlers]
  > {
    const nextBound: Record<string, (input: unknown) => Effect.Effect<unknown, AgentEngineError, any>> = {
      ...config.boundHandlers,
    }
    for (const [key, fn] of Object.entries(handlers)) {
      if (typeof fn === "function") {
        nextBound[key] = fn as (input: unknown) => Effect.Effect<unknown, AgentEngineError, any>
      }
    }
    return makeFlowSpec<
      Omit<UnboundSlots, keyof Handlers>,
      Out,
      | Req
      | {
        [K in keyof Handlers]: Handlers[K] extends (input: any) => Effect.Effect<any, any, infer R> ? R : never
      }[keyof Handlers]
    >({
      ...config,
      boundHandlers: nextBound,
    })
  }

  const boundSlotKeys = Object.keys(config.declaredSlots).filter((k) => Object.hasOwn(config.boundHandlers, k))

  return {
    _tag: "FlowSpec",
    id: config.id,
    initialStage: config.initialStage,
    stages: config.stages,
    declaredSlots: config.declaredSlots,
    boundSlotKeys,
    bind,
    toTopology,
    inspect,
    inspectGraph,
  }
}

const makeStagedFlowBuilder = <
  Out,
  Slots extends Readonly<Record<string, FlowSlot<any, any, any>>>,
  Req,
>(
  flowId: FlowId,
  declaredSlots: Slots,
  stages: ReadonlyArray<CompiledFlowStage<Out, Req>>,
): StagedFlowBuilder<Out, Slots, Req> => ({
  slots: <const NewSlots extends Readonly<Record<string, FlowSlot<any, any, any>>>>(declarations: NewSlots) =>
    makeStagedFlowBuilder<Out, Slots & NewSlots, Req>(
      flowId,
      { ...declaredSlots, ...declarations },
      stages,
    ),

  stage: <StageInput = void, StageReq = never>(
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
  ) => {
    const checked = Schema.decodeUnknownOption(StageId)(stageId)
    if (Option.isNone(checked)) {
      return Result.getOrThrowWith(
        Result.fail(`flow("${flowId}").stage id must match /^[a-zA-Z][a-zA-Z0-9_-]*$/; received "${stageId}"`),
        (msg) => new Error(msg),
      )
    }
    if (stages.some((s) => s.id === checked.value)) {
      return Result.getOrThrowWith(
        Result.fail(`flow("${flowId}") already defines a stage named "${stageId}"`),
        (msg) => new Error(msg),
      )
    }
    const compiled = build(
      makeStagePatternBuilder<FlowStepEvent, Out, Slots, StageInput>(
        {
          id: checked.value,
          kind: "model",
          maxSteps: positiveInt(options.maxSteps, 8, `stage("${stageId}").maxSteps`),
          maxVisits: positiveInt(options.maxVisits, 1, `stage("${stageId}").maxVisits`),
          toolChoice: options.toolChoice ?? "auto",
          onSpendRefusal: options.onSpendRefusal ?? "fail-turn",
          entryNote: Option.fromNullishOr(options.entryNote),
        },
        [],
      ),
    )
    return makeStagedFlowBuilder<Out, Slots, Req | StageReq>(flowId, declaredSlots, [...stages, compiled])
  },

  actionStage: <ActionOut, StageInput = void, RunReq = never, MatchReq = never>(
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
  ) => {
    const checked = Schema.decodeUnknownOption(StageId)(stageId)
    if (Option.isNone(checked)) {
      return Result.getOrThrowWith(
        Result.fail(`flow("${flowId}").actionStage id must match /^[a-zA-Z][a-zA-Z0-9_-]*$/; received "${stageId}"`),
        (msg) => new Error(msg),
      )
    }
    if (stages.some((s) => s.id === checked.value)) {
      return Result.getOrThrowWith(
        Result.fail(`flow("${flowId}") already defines a stage named "${stageId}"`),
        (msg) => new Error(msg),
      )
    }
    const compiled = options.match(
      makeStagePatternBuilder<ActionOut, Out, Slots, StageInput>(
        {
          id: checked.value,
          kind: "action",
          maxSteps: 0,
          maxVisits: positiveInt(options.maxVisits, 2, `actionStage("${stageId}").maxVisits`),
          toolChoice: "none",
          onSpendRefusal: "fail-turn",
          entryNote: Option.none(),
          actionRun: options.run as (ctx: StageCommandContext<Out, any, any>) => Effect.Effect<unknown, AgentEngineError, any>,
        },
        [],
      ),
    )
    return makeStagedFlowBuilder<Out, Slots, Req | RunReq | MatchReq>(flowId, declaredSlots, [...stages, compiled])
  },

  finish: (options) => {
    if (stages.length === 0) {
      return Result.getOrThrowWith(
        Result.fail(`flow("${flowId}").finish() requires at least one stage`),
        (msg) => new Error(msg),
      )
    }
    const initialRaw = options?.initialStage ?? stages[0]!.id
    const foundInitial = stages.find((s) => s.id === initialRaw)
    if (foundInitial === undefined) {
      return Result.getOrThrowWith(
        Result.fail(`flow("${flowId}").finish() initialStage "${initialRaw}" is not among defined stages`),
        (msg) => new Error(msg),
      )
    }
    return makeFlowSpec<Slots, Out, Req>({
      id: flowId,
      initialStage: foundInitial.id,
      stages,
      declaredSlots,
      boundHandlers: {},
    })
  },
})

const checkFlowId = (rawId: string): FlowId => {
  const checked = Schema.decodeUnknownOption(FlowId)(rawId)
  if (Option.isNone(checked)) {
    return Result.getOrThrowWith(
      Result.fail(`flow id must match /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/ (<= 80 chars); received "${rawId}"`),
      (msg) => new Error(msg),
    )
  }
  return checked.value
}

/**
 * Author a statically inspectable, structural pattern-matched staged execution `FlowSpec` (`flow<Out>(id)`), or use
 * `flow.loop<Out>(id, options, build)` as concise single-stage sugar.
 *
 * @public
 */
export const flow: {
  <Out = string>(id: string): StagedFlowBuilder<Out, Record<never, never>, never>
  readonly loop: <Out = string, StageReq = never>(
    id: string,
    options: {
      readonly maxSteps?: number
      readonly toolChoice?: "auto" | "none"
      readonly onSpendRefusal?: "fail-turn" | "return"
      readonly entryNote?: string
    },
    build: (
      matcher: StagePatternBuilder<FlowStepEvent, Out, Record<never, never>, void>,
    ) => CompiledFlowStage<Out, StageReq>,
  ) => FlowSpec<Record<never, never>, Out, StageReq>
} = Object.assign(
  <Out = string>(id: string): StagedFlowBuilder<Out, Record<never, never>, never> =>
    makeStagedFlowBuilder<Out, Record<never, never>, never>(checkFlowId(id), {}, []),
  {
    loop: <Out = string, StageReq = never>(
      id: string,
      options: {
        readonly maxSteps?: number
        readonly toolChoice?: "auto" | "none"
        readonly onSpendRefusal?: "fail-turn" | "return"
        readonly entryNote?: string
      },
      build: (
        matcher: StagePatternBuilder<FlowStepEvent, Out, Record<never, never>, void>,
      ) => CompiledFlowStage<Out, StageReq>,
    ): FlowSpec<Record<never, never>, Out, StageReq> =>
      makeStagedFlowBuilder<Out, Record<never, never>, never>(checkFlowId(id), {}, [])
        .stage("main", { ...options, maxVisits: 1 }, build)
        .finish(),
  },
)

/**
 * Zero-IO static inspection of a staged `FlowSpec` (`inspectFlow(flowSpec)`).
 *
 * @public
 */
export const inspectFlow = <
  UnboundSlots extends Readonly<Record<string, FlowSlot<any, any, any>>>,
  Out,
  Req,
>(
  spec: FlowSpec<UnboundSlots, Out, Req>,
): FlowInspection => spec.inspect()
