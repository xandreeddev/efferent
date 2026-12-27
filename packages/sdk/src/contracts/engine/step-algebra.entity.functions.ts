import { Context, Effect, Match, Option, Pipeable, Predicate, Result, Schema } from "effect"
import { Toolkit } from "effect/ai"
import type { Tool } from "effect/ai"
import type { ModelSpend, StoredEvent } from "@xandreed/core"
import { showView } from "../render/render.entity.functions.js"
import type { SkillId } from "../skill/skill.entity.js"
import type { ToolRiskLevel } from "../turn/tool-risk.entity.js"
import { ToolRisk } from "../turn/tool-risk.port.js"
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
import { AgentEngineError, DEFAULT_MAX_STEPS } from "./engine.entity.js"
import type {
  AgentFreerSkillSource,
  AgentOutcome,
  AgentSkillSource,
  InspectedCapabilityInfo,
  InspectedEnforcedFloor,
} from "./engine.entity.js"
import {
  eraseToolkitWithHandler,
  freerApproveOp,
  freerPortOps,
  liftTurnEffectOp,
  makeFreerStateOps,
  materializeFreerToolkit,
} from "./freer.entity.functions.js"
import type { RunningTurn } from "../turn/current-turn.port.js"
import type {
  BoundErasedTool,
  DefinedFreerTool,
  FreerOp,
  FreerToolsMap,
  FreerToolsReq,
  ReqOfPacket,
  RunEffectPacket,
} from "./freer.entity.js"
import { mergePromptPartSources } from "./prompt-part.entity.functions.js"
import type { PromptPartSource } from "./prompt-part.entity.js"
import type {
  AgentInspection,
  AgentLifecycleEventName,
  AgentLifecycleEvents,
  AgentObserverEntry,
  AgentPromptsConfig,
  AgentSetupInput,
  AgentSpec,
  AgentToolBinding,
  AnyAgentSpec,
  AssemblePromptInput,
  DrainedSteer,
  ExecuteToolsOptions,
  FacetedAgentSpec,
  FlowTopologyCarrier,
  InferInterceptorEntry,
  InitializedAgentBuilder,
  InspectedGraphEdge,
  InstantiatedSpecSession,
  InterceptedToolCall,
  LoopTopology,
  MiddlewarePacket,
  NotePacket,
  PromptInterceptorEntry,
  PromptTicket,
  RequireAllSlotsBound,
  StateGraphGuard,
  StateGraphNode,
  StaticLoopTopology,
  StepDsl,
  StepInferReply,
  StepInferRequest,
  StepOpInterpreter,
  StepOpPacket,
  StepOpTag,
  StepProgramPacket,
  StepToolOutcome,
  SubturnOutcome,
  ToolInterceptorEntry,
  ToolMiddlewareContext,
  TurnExit,
  TurnStateSnapshot,
  UninitializedAgentBuilder,
  ViewPacket,
} from "./step-algebra.entity.js"

const positiveInt = (value: number | undefined, fallback: number, name: string): number => {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 1) {
    return Result.getOrThrowWith(
      Result.fail(`${name} must be a positive integer (>= 1); received ${String(value)}`),
      (problem) => new Error(problem),
    )
  }
  return value
}

const nonNegativeInt = (value: number | undefined, fallback: number, name: string): number => {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 0) {
    return Result.getOrThrowWith(
      Result.fail(`${name} must be a non-negative integer (>= 0); received ${String(value)}`),
      (problem) => new Error(problem),
    )
  }
  return value
}

const liftStepPacket = <State, Out, Req = never>(
  op: StepOpTag,
  run: (
    interpreter: Parameters<StepOpPacket<State, Req>["execute"]>[0],
  ) => Effect.Effect<Out, AgentEngineError, Req>,
): FreerOp<StepOpPacket<State, Req>, Out> => ({
  *[Symbol.iterator]() {
    let box: { readonly value: Out } | undefined
    while (box === undefined) {
      yield {
        _tag: "StepOp" as const,
        op,
        execute: (interpreter) =>
          Effect.map(run(interpreter), (value) => {
            box = { value }
          }),
      }
    }
    return box.value
  },
})

/**
 * Construct the 10-opcode `StepDsl<State>` handed to `customLoop` and lowered closed topologies.
 *
 * @public
 */
export const makeStepDsl = <State>(): StepDsl<State> => {
  const subturn: StepDsl<State>["subturn"] = (<SubReq>(request: {
    readonly mode: "child" | "branch"
    readonly spec: AnyAgentSpec<SubReq>
    readonly message: string
    readonly budgetUsd?: number
  }): FreerOp<StepOpPacket<State, SubReq | ModelSpend>, SubturnOutcome> =>
    liftStepPacket<State, SubturnOutcome, SubReq | ModelSpend>("Subturn", (interp) =>
      interp.subturn(request))) as StepDsl<State>["subturn"]

  return {
    ...freerPortOps,
    state: makeFreerStateOps<State>(),
    assemblePrompt: (input: AssemblePromptInput = {}) =>
      liftStepPacket<State, PromptTicket>("AssemblePrompt", (interp) => interp.assemblePrompt(input)),
    infer: (prompt, options = {}) => {
      const req: StepInferRequest = {
        prompt,
        ...(options.toolChoice === undefined ? {} : { toolChoice: options.toolChoice }),
        ...(options.onRefusal === undefined ? {} : { onRefusal: options.onRefusal }),
      }
      return liftStepPacket<State, StepInferReply>("Infer", (interp) => interp.infer(req))
    },
    executeTools: (calls, options: ExecuteToolsOptions = {}) =>
      liftStepPacket<State, ReadonlyArray<StepToolOutcome>>("ExecuteTools", (interp) =>
        interp.executeTools(calls, options)),
    drainSteers: () =>
      liftStepPacket<State, ReadonlyArray<DrainedSteer>>("DrainSteers", (interp) => interp.drainSteers()),
    emitView: (packet: ViewPacket) =>
      liftStepPacket<State, void>("EmitView", (interp) => interp.emitView(packet)),
    loadPromptPart: (part, persistence) =>
      liftStepPacket<State, boolean>("LoadPromptPart", (interp) =>
        interp.loadPromptPart(persistence === undefined ? { part } : { part, persistence })),
    subturn,
    readState: () =>
      liftStepPacket<State, TurnStateSnapshot<State>>("ReadState", (interp) => interp.readState()),
    recordNote: (packet: NotePacket) =>
      liftStepPacket<State, void>("RecordNote", (interp) => interp.recordNote(packet)),
    finish: (outcome: AgentOutcome, text: string) =>
      liftStepPacket<State, TurnExit>("Finish", (interp) => interp.finish(outcome, text)),
  }
}

/**
 * Standard 1-line ReAct closed loop topology (`TopologyAst`): statically inspectable as a 4-node graph AND lowered
 * homomorphically to the 10-opcode `StepSig` generator stream.
 *
 * @public
 */
export const reactLoop = (options: {
  readonly maxSteps?: number
  readonly drainSteers?: boolean
  readonly stepCapNote?: string
} = {}): StaticLoopTopology => ({
  _tag: "ReactTopology",
  maxSteps: positiveInt(options.maxSteps, DEFAULT_MAX_STEPS, "reactLoop.maxSteps"),
  drainSteers: options.drainSteers ?? true,
  stepCapNote: Option.fromNullishOr(options.stepCapNote),
})

/**
 * Closed two-phase loop topology for workspace & studio agents: batches read-only tools concurrently at
 * `readConcurrency`, runs mutating tools sequentially (`concurrency: 1`), optionally emits a `ui` summary card on
 * writes, and drains mid-turn user steers.
 *
 * @public
 */
export const parallelReadsSequentialWrites = (options: {
  readonly readTools?: ReadonlyArray<string>
  readonly readConcurrency?: number
  readonly maxSteps?: number
  readonly drainSteers?: boolean
  readonly stepCapNote?: string
  readonly writeView?: { readonly id: ViewPacket["id"]; readonly title: string }
} = {}): StaticLoopTopology => ({
  _tag: "ReadWriteTopology",
  readTools: options.readTools ?? [],
  readConcurrency: positiveInt(options.readConcurrency, 4, "parallelReadsSequentialWrites.readConcurrency"),
  maxSteps: positiveInt(options.maxSteps, DEFAULT_MAX_STEPS, "parallelReadsSequentialWrites.maxSteps"),
  drainSteers: options.drainSteers ?? true,
  stepCapNote: Option.fromNullishOr(options.stepCapNote),
  writeView: Option.fromNullishOr(options.writeView),
})

/** @public */
export const parallelReadSequentialWriteLoop = parallelReadsSequentialWrites

/**
 * Closed finite-state Mealy machine loop topology (`Exploration B`): 100% of states and `StateGraphGuard` edges are
 * pure data inspectable prior to execution.
 *
 * @public
 */
export const stateGraphLoop = <Q extends string>(config: {
  readonly initialState: Q
  readonly maxTransitions?: number
  readonly states: Readonly<Record<Q, StateGraphNode<Q>>>
}): StaticLoopTopology => {
  if (!Object.hasOwn(config.states, config.initialState)) {
    return Result.getOrThrowWith(
      Result.fail(`stateGraphLoop initialState "${config.initialState}" does not exist in states`),
      (problem) => new Error(problem),
    )
  }
  return {
    _tag: "StateGraphTopology",
    initialState: config.initialState,
    maxTransitions: positiveInt(config.maxTransitions, 24, "stateGraphLoop.maxTransitions"),
    states: config.states,
  }
}

/**
 * Full imperative `function* (step)` Freer loop topology (`Exploration C` escape hatch) yielding the exact same 10
 * `StepSig` opcodes with a declared `{ maxSteps, maxSubturns }` static inspection envelope.
 *
 * @public
 */
export const customLoop = <State, Yielded extends StepProgramPacket<State, any> = never>(
  envelope: {
    readonly maxSteps: number
    readonly maxSubturns?: number
  },
  program: (step: StepDsl<State>) => Generator<Yielded, TurnExit, unknown>,
): LoopTopology<State, ReqOfPacket<Yielded>> => ({
  _tag: "CustomLoopTopology",
  maxSteps: positiveInt(envelope.maxSteps, DEFAULT_MAX_STEPS, "customLoop.maxSteps"),
  maxSubturns: nonNegativeInt(envelope.maxSubturns, 0, "customLoop.maxSubturns"),
  build: program as (step: StepDsl<State>) => Generator<StepProgramPacket<State, ReqOfPacket<Yielded>>, TurnExit, unknown>,
})

const guardMatches = (
  guard: StateGraphGuard,
  ctx: {
    readonly stepIndex: number
    readonly lastReply: Option.Option<StepInferReply>
    readonly lastOutcomes: ReadonlyArray<StepToolOutcome>
    readonly lastSteersCount: number
  },
): boolean =>
  Match.valueTags(guard, {
    NoToolCalls: () =>
      Option.match(ctx.lastReply, { onNone: () => true, onSome: (r) => r.calls.length === 0 }),
    HasToolCalls: () =>
      Option.match(ctx.lastReply, { onNone: () => false, onSome: (r) => r.calls.length > 0 }),
    StepAtLeast: ({ bound }) => ctx.stepIndex >= bound,
    ToolSucceeded: ({ toolName }) =>
      ctx.lastOutcomes.some((o) => o._tag === "Executed" && o.name === toolName),
    SteersDrained: () => ctx.lastSteersCount > 0,
  })

function* lowerReactTopology<State>(
  topology: Extract<LoopTopology<State, never>, { readonly _tag: "ReactTopology" }>,
  step: StepDsl<State>,
): Generator<StepProgramPacket<State, never>, TurnExit, unknown> {
  let lastText = ""
  for (let i = 1; i <= topology.maxSteps; i += 1) {
    const prompt = yield* step.assemblePrompt()
    const reply = yield* step.infer(prompt)
    lastText = reply.text
    if (reply.calls.length === 0) {
      return yield* step.finish("completed", reply.text)
    }
    yield* step.executeTools(reply.calls, { concurrency: 1 })
    if (topology.drainSteers && (i < topology.maxSteps || Option.isSome(topology.stepCapNote))) {
      yield* step.drainSteers()
    }
  }
  if (Option.isSome(topology.stepCapNote)) {
    const closingPrompt = yield* step.assemblePrompt({ extraTailNote: topology.stepCapNote.value })
    const closing = yield* step.infer(closingPrompt, { toolChoice: "none" })
    return yield* step.finish("step-cap", closing.text.length > 0 ? closing.text : lastText)
  }
  return yield* step.finish("step-cap", lastText)
}

function* lowerReadWriteTopology<State>(
  topology: Extract<LoopTopology<State, never>, { readonly _tag: "ReadWriteTopology" }>,
  step: StepDsl<State>,
): Generator<StepProgramPacket<State, never>, TurnExit, unknown> {
  const readSet = new Set(topology.readTools)
  let lastText = ""
  for (let i = 1; i <= topology.maxSteps; i += 1) {
    const prompt = yield* step.assemblePrompt()
    const reply = yield* step.infer(prompt)
    lastText = reply.text
    if (reply.calls.length === 0) {
      return yield* step.finish("completed", reply.text)
    }
    const reads = reply.calls.filter((c) => readSet.has(c.name))
    const writes = reply.calls.filter((c) => !readSet.has(c.name))
    if (reads.length > 0) {
      yield* step.executeTools(reads, { concurrency: topology.readConcurrency })
    }
    if (writes.length > 0) {
      yield* step.executeTools(writes, { concurrency: 1 })
      if (Option.isSome(topology.writeView)) {
        yield* step.emitView({
          kind: "view",
          id: topology.writeView.value.id,
          view: {
            _tag: "Card",
            title: topology.writeView.value.title,
            body: `Applied ${writes.length} update${writes.length === 1 ? "" : "s"}.`,
          },
        })
      }
    }
    if (topology.drainSteers && (i < topology.maxSteps || Option.isSome(topology.stepCapNote))) {
      yield* step.drainSteers()
    }
  }
  if (Option.isSome(topology.stepCapNote)) {
    const closingPrompt = yield* step.assemblePrompt({ extraTailNote: topology.stepCapNote.value })
    const closing = yield* step.infer(closingPrompt, { toolChoice: "none" })
    return yield* step.finish("step-cap", closing.text.length > 0 ? closing.text : lastText)
  }
  return yield* step.finish("step-cap", lastText)
}

function* lowerStateGraphTopology<State>(
  topology: Extract<LoopTopology<State, never>, { readonly _tag: "StateGraphTopology" }>,
  step: StepDsl<State>,
): Generator<StepProgramPacket<State, never>, TurnExit, unknown> {
  let current = topology.initialState
  let inferStepCount = 0
  let lastReply = Option.none<StepInferReply>()
  let lastOutcomes: ReadonlyArray<StepToolOutcome> = []
  let lastSteersCount = 0

  for (let transition = 0; transition < topology.maxTransitions; transition += 1) {
    const node = topology.states[current]
    if (node === undefined) {
      return yield* step.finish("step-cap", Option.match(lastReply, { onNone: () => "", onSome: (r) => r.text }))
    }
    const kind = Match.valueTags(node, {
      TerminalNode: (n) => ({ op: "terminal" as const, outcome: n.outcome }),
      InferStepNode: (n) => ({ op: "infer" as const, node: n }),
      ExecuteToolsNode: (n) => ({ op: "tools" as const, node: n }),
      DrainSteersNode: (n) => ({ op: "steers" as const, node: n }),
    })

    if (kind.op === "terminal") {
      return yield* step.finish(kind.outcome, Option.match(lastReply, { onNone: () => "", onSome: (r) => r.text }))
    }
    if (kind.op === "infer") {
      inferStepCount += 1
      const prompt = yield* step.assemblePrompt(
        kind.node.extraTailNote === undefined ? {} : { extraTailNote: kind.node.extraTailNote },
      )
      const reply = yield* step.infer(
        prompt,
        kind.node.toolChoice === undefined ? {} : { toolChoice: kind.node.toolChoice },
      )
      lastReply = Option.some(reply)
      const matched = kind.node.transitions.find((edge) =>
        guardMatches(edge.when, { stepIndex: inferStepCount, lastReply, lastOutcomes, lastSteersCount }))
      current = matched === undefined ? kind.node.fallbackTo : matched.to
      continue
    }
    if (kind.op === "tools") {
      const calls = Option.match(lastReply, { onNone: () => [], onSome: (r) => r.calls })
      lastOutcomes = calls.length > 0
        ? yield* step.executeTools(calls, { concurrency: kind.node.concurrency ?? 1 })
        : []
      const matched = (kind.node.transitions ?? []).find((edge) =>
        guardMatches(edge.when, { stepIndex: inferStepCount, lastReply, lastOutcomes, lastSteersCount }))
      current = matched === undefined ? kind.node.to : matched.to
      continue
    }
    const drained = yield* step.drainSteers()
    lastSteersCount = drained.length
    const matched = (kind.node.transitions ?? []).find((edge) =>
      guardMatches(edge.when, { stepIndex: inferStepCount, lastReply, lastOutcomes, lastSteersCount }))
    current = matched === undefined ? kind.node.to : matched.to
  }
  return yield* step.finish("step-cap", Option.match(lastReply, { onNone: () => "", onSome: (r) => r.text }))
}

/**
 * Homomorphic lowering (`Law H1`): compiles any closed `LoopTopology` (`ReactTopology`, `ReadWriteTopology`,
 * `StateGraphTopology`) or `CustomLoopTopology` into the single canonical `StepProgramPacket` generator stream.
 *
 * @public
 */
export function* lowerTopology<State, Req>(
  topology: LoopTopology<State, Req>,
  step: StepDsl<State>,
): Generator<StepProgramPacket<State, Req>, TurnExit, unknown> {
  return yield* Match.valueTags(topology, {
    CustomLoopTopology: (t) => t.build(step),
    ReactTopology: (t) => lowerReactTopology(t, step),
    ReadWriteTopology: (t) => lowerReadWriteTopology(t, step),
    StateGraphTopology: (t) => lowerStateGraphTopology(t, step),
  })
}

/** @public */
export interface SealedFloorInternal<EnforcedReq = never> {
  readonly policyId: string
  readonly hardMaxSteps: Option.Option<number>
  readonly maxTurnSpendUsd: Option.Option<number>
  readonly criticalToolApproval: boolean
  readonly untaggedToolRisk: Option.Option<ToolRiskLevel>
  readonly systemParts: ReadonlyArray<string>
  readonly promptPartSources: ReadonlyArray<PromptPartSource>
  readonly capabilities: ReadonlyArray<AnyCapability>
  readonly observers: ReadonlyArray<AgentObserverEntry<EnforcedReq>>
  readonly promptInterceptors: ReadonlyArray<PromptInterceptorEntry<any, EnforcedReq>>
  readonly inferInterceptors: ReadonlyArray<InferInterceptorEntry<any, EnforcedReq>>
  readonly toolInterceptors: ReadonlyArray<ToolInterceptorEntry<any, EnforcedReq>>
}

/** @public */
export interface BuilderDefaultsSlice<DefaultReq = never> {
  readonly systemParts: ReadonlyArray<string>
  readonly promptPartSources: ReadonlyArray<PromptPartSource>
  readonly capabilities: ReadonlyArray<AnyCapability>
  readonly facets: Readonly<Record<string, unknown>>
  readonly observers: ReadonlyArray<AgentObserverEntry<DefaultReq>>
  readonly promptInterceptors: ReadonlyArray<PromptInterceptorEntry<any, DefaultReq>>
  readonly inferInterceptors: ReadonlyArray<InferInterceptorEntry<any, DefaultReq>>
  readonly toolInterceptors: ReadonlyArray<ToolInterceptorEntry<any, DefaultReq>>
}

interface BuilderInternalState<Tools extends Record<string, Tool.Any>, State, Req> {
  readonly name: string
  readonly sdkBrand: string
  readonly systemParts: ReadonlyArray<string>
  readonly promptPartSources: ReadonlyArray<PromptPartSource>
  readonly binding: AgentToolBinding<any, Req>
  readonly setup: Option.Option<(input: AgentSetupInput) => Generator<RunEffectPacket<Req>, State, unknown>>
  readonly capabilities: ReadonlyArray<AnyCapability>
  readonly facets: Readonly<Record<string, unknown>>
  readonly outputSchema: Option.Option<Schema.Top>
  readonly defaultsSlice: Option.Option<BuilderDefaultsSlice<any>>
  readonly enforcedFloor: Option.Option<SealedFloorInternal<any>>
  readonly observers: ReadonlyArray<AgentObserverEntry<Req>>
  readonly promptInterceptors: ReadonlyArray<PromptInterceptorEntry<any, Req>>
  readonly inferInterceptors: ReadonlyArray<InferInterceptorEntry<any, Req>>
  readonly toolInterceptors: ReadonlyArray<ToolInterceptorEntry<any, Req>>
  readonly toolsPhantom?: (_: Tools) => void
}

const isRunEffect = (value: unknown): value is RunEffectPacket<never> =>
  Predicate.isTagged(value, "RunEffect") && Predicate.hasProperty(value, "run")

const runSetupGenerator = Effect.fnUntraced(function* <State, Req>(
  setupOpt: Option.Option<(input: AgentSetupInput) => Generator<RunEffectPacket<Req>, State, unknown>>,
  input: AgentSetupInput,
  ambient: Context.Context<Req>,
): Effect.fn.Return<State, AgentEngineError> {
  if (Option.isNone(setupOpt)) {
    return undefined as State
  }
  const iterator = setupOpt.value(input)
  for (;;) {
    const step = iterator.next()
    if (step.done === true) {
      return step.value
    }
    const packet: unknown = step.value
    if (isRunEffect(packet)) {
      const provided = Effect.provide(packet.run(Option.none()), ambient)
      const outcome = yield* Effect.result(provided)
      if (Result.isFailure(outcome)) {
        return yield* Effect.fail(
          new AgentEngineError({
            reason: "ExecutionFailed",
            message: "agent init setup failed while calling a port",
            cause: outcome.failure,
          }),
        )
      }
    }
  }
})

const bindInterceptorAmbient = <State, Req>(
  ambient: Context.Context<Req>,
  packet: MiddlewarePacket<State, Req>,
): MiddlewarePacket<State, never> =>
  packet._tag === "StateOp"
    ? packet
    : {
      _tag: "RunEffect",
      label: packet.label,
      run: (turnOpt) => Effect.provide(packet.run(turnOpt), ambient),
    }

function* mapGeneratorAmbient<State, Req, Out>(
  gen: Generator<MiddlewarePacket<State, Req>, Out, unknown>,
  ambient: Context.Context<Req>,
): Generator<MiddlewarePacket<State, never>, Out, unknown> {
  for (;;) {
    const next = gen.next()
    if (next.done === true) {
      return next.value
    }
    yield bindInterceptorAmbient(ambient, next.value)
  }
}

function* mapProgramAmbient<State, Req>(
  gen: Generator<StepProgramPacket<State, Req>, TurnExit, unknown>,
  ambient: Context.Context<Req>,
): Generator<StepProgramPacket<State, never>, TurnExit, unknown> {
  for (;;) {
    const next = gen.next()
    if (next.done === true) {
      return next.value
    }
    const mapped: StepProgramPacket<State, never> = Match.valueTags(next.value, {
      StateOp: (p) => p,
      RunEffect: (p) => ({
        _tag: "RunEffect" as const,
        label: p.label,
        run: (turnOpt: Option.Option<RunningTurn>) => Effect.provide(p.run(turnOpt), ambient),
      }),
      StepOp: (p) => ({
        _tag: "StepOp" as const,
        op: p.op,
        execute: (interp: StepOpInterpreter<State>) => Effect.provide(p.execute(interp), ambient),
      }),
    })
    yield mapped
  }
}

const mergeErasedToolkits = (
  first: Toolkit.WithHandler<Record<string, BoundErasedTool>>,
  second: Toolkit.WithHandler<Record<string, BoundErasedTool>>,
): Toolkit.WithHandler<Record<string, BoundErasedTool>> => ({
  tools: { ...first.tools, ...second.tools },
  handle: (name, params, toolCallId, options) =>
    Object.hasOwn(first.tools, name)
      ? first.handle(name, params, toolCallId, options)
      : second.handle(name, params, toolCallId, options),
})

const appendFreerToolsToBinding = <Req>(
  binding: AgentToolBinding<any, Req>,
  added: ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>,
): AgentToolBinding<any, Req> => {
  if (added.length === 0) {
    return binding
  }
  const addedResolve = materializeFreerToolkit(added) as Effect.Effect<
    Toolkit.WithHandler<Record<string, BoundErasedTool>>,
    never,
    Req
  >
  return Match.valueTags(binding, {
    None: (): AgentToolBinding<any, Req> => ({
      _tag: "FreerTools",
      tools: added,
      allToolkit: Toolkit.make(...added.map((t): Tool.Any => t.tool)),
      resolve: addedResolve,
    }),
    FreerTools: ({ tools }): AgentToolBinding<any, Req> => {
      const combined = [...tools, ...added]
      return {
        _tag: "FreerTools",
        tools: combined,
        allToolkit: Toolkit.make(...combined.map((t): Tool.Any => t.tool)),
        resolve: materializeFreerToolkit(combined) as Effect.Effect<
          Toolkit.WithHandler<Record<string, BoundErasedTool>>,
          never,
          Req
        >,
      }
    },
    EffectToolkit: ({ toolkit, resolve }): AgentToolBinding<any, Req> => ({
      _tag: "FreerAndEffectToolkit",
      baseNames: [
        ...Object.keys(toolkit.tools),
        ...added.map((t) => t.name).filter((n) => !Object.hasOwn(toolkit.tools, n)),
      ],
      resolve: Effect.flatMap(resolve, (baseKit) =>
        Effect.map(addedResolve, (extraKit) => mergeErasedToolkits(baseKit, extraKit))),
    }),
    FreerAndEffectToolkit: ({ baseNames, resolve }): AgentToolBinding<any, Req> => ({
      _tag: "FreerAndEffectToolkit",
      baseNames: [...baseNames, ...added.map((t) => t.name).filter((n) => !baseNames.includes(n))],
      resolve: Effect.flatMap(resolve, (baseKit) =>
        Effect.map(addedResolve, (extraKit) => mergeErasedToolkits(baseKit, extraKit))),
    }),
    EffectSkills: ({ skills, allToolkit, resolveOffered }): AgentToolBinding<any, Req> => ({
      _tag: "EffectSkills",
      skills,
      allToolkit,
      resolveOffered: (records) =>
        Effect.flatMap(resolveOffered(records), (baseKit) =>
          Effect.map(addedResolve, (extraKit) => mergeErasedToolkits(baseKit, extraKit))),
    }),
    FreerSkills: ({ skills, resolveOffered }): AgentToolBinding<any, Req> => ({
      _tag: "FreerSkills",
      skills: {
        ...skills,
        baseToolNames: [
          ...skills.baseToolNames,
          ...added.map((t) => t.name).filter((n) => !skills.baseToolNames.includes(n)),
        ],
      },
      resolveOffered: (records) =>
        Effect.flatMap(resolveOffered(records), (baseKit) =>
          Effect.map(addedResolve, (extraKit) => mergeErasedToolkits(baseKit, extraKit))),
    }),
  })
}

const clampTopologySteps = <State, Req>(
  topology: LoopTopology<State, Req>,
  hardCapOpt: Option.Option<number>,
): LoopTopology<State, Req> =>
  Option.match(hardCapOpt, {
    onNone: () => topology,
    onSome: (cap) =>
      Match.valueTags(topology, {
        ReactTopology: (t): LoopTopology<State, Req> => ({ ...t, maxSteps: Math.min(t.maxSteps, cap) }),
        ReadWriteTopology: (t): LoopTopology<State, Req> => ({ ...t, maxSteps: Math.min(t.maxSteps, cap) }),
        StateGraphTopology: (t): LoopTopology<State, Req> => ({
          ...t,
          maxTransitions: Math.min(t.maxTransitions, cap),
        }),
        CustomLoopTopology: (t): LoopTopology<State, Req> => ({ ...t, maxSteps: Math.min(t.maxSteps, cap) }),
      }),
  })

interface FlowGraphMeta {
  readonly maxTotalModelSteps: number
  readonly states: ReadonlyArray<string>
  readonly edges: ReadonlyArray<InspectedGraphEdge>
}

const FlowGraphSymbol: unique symbol = Symbol.for("@xandreed/sdk/FlowGraphMeta")

interface FacetedSpecCarrier {
  readonly [FlowGraphSymbol]?: Option.Option<FlowGraphMeta>
}

const isFacetedAgentSpec = (spec: AnyAgentSpec<any>): spec is FacetedAgentSpec<any, any, any, any, any, any> =>
  Predicate.hasProperty(spec, "sdkBrand") &&
  Predicate.hasProperty(spec, "capabilities") &&
  Predicate.hasProperty(spec, "enforcedFloor") &&
  Predicate.hasProperty(spec, "outputSchema")

const isFlowTopologyCarrier = (
  input: unknown,
): input is FlowTopologyCarrier<Record<never, never>, unknown, unknown> =>
  Predicate.isTagged(input, "FlowSpec") && Predicate.hasProperty(input, "toTopology")

const makeCriticalToolApprovalInterceptor = <State>(
  untaggedRisk: Option.Option<ToolRiskLevel>,
): ToolInterceptorEntry<State, any> => ({
  label: Option.some("enforced.critical-tool-approval"),
  targetNames: Option.none(),
  run: function* (call, next, ctx) {
    const effectiveRisk = Option.orElse(ctx.toolRisk, () => untaggedRisk)
    if (Option.contains(effectiveRisk, "critical")) {
      const serialized = JSON.stringify(call.params)
      const detail =
        typeof serialized === "string" && serialized.length > 0
          ? `${call.name}(${serialized})`
          : call.name
      const decision = yield* ctx.approve({
        action: call.name,
        detail,
      })
      if (decision._tag === "Refused") {
        return ctx.refuse(decision.message)
      }
    }
    return yield* next()
  },
})

const sealSpec = <
  Tools extends Record<string, Tool.Any>,
  State,
  Req,
  Facets extends Readonly<Record<string, unknown>> = Record<never, never>,
  Out = string,
  SdkBrand extends string = "@xandreed/sdk",
>(
  internal: BuilderInternalState<Tools, State, Req>,
  rawTopology: LoopTopology<State, Req>,
  flowGraphMeta: Option.Option<FlowGraphMeta> = Option.none(),
): FacetedAgentSpec<Tools, State, Req, Facets, Out, SdkBrand> => {
  const defaults = internal.defaultsSlice
  const enforced = internal.enforcedFloor

  const defaultCaps = Option.match(defaults, { onNone: () => [], onSome: (d) => d.capabilities })
  const enforcedCaps = Option.match(enforced, { onNone: () => [], onSome: (e) => e.capabilities })
  const allCapabilities: ReadonlyArray<AnyCapability> = [
    ...defaultCaps,
    ...internal.capabilities,
    ...enforcedCaps,
  ]

  const allSystemParts: ReadonlyArray<string> = [
    ...Option.match(defaults, { onNone: () => [], onSome: (d) => d.systemParts }),
    ...defaultCaps.flatMap((c) => (c.system === undefined ? [] : [c.system])),
    ...internal.systemParts,
    ...internal.capabilities.flatMap((c) => (c.system === undefined ? [] : [c.system])),
    ...Option.match(enforced, { onNone: () => [], onSome: (e) => e.systemParts }),
    ...enforcedCaps.flatMap((c) => (c.system === undefined ? [] : [c.system])),
  ]
    .map((s) => s.trim())
    .filter((s) => s.length > 0)

  const system = allSystemParts.length === 0 ? Option.none<string>() : Option.some(allSystemParts.join("\n\n"))

  const allPromptPartSources: ReadonlyArray<PromptPartSource> = [
    ...Option.match(defaults, { onNone: () => [], onSome: (d) => d.promptPartSources }),
    ...defaultCaps.flatMap((c) => (c.promptParts === undefined ? [] : [c.promptParts])),
    ...internal.promptPartSources,
    ...internal.capabilities.flatMap((c) => (c.promptParts === undefined ? [] : [c.promptParts])),
    ...Option.match(enforced, { onNone: () => [], onSome: (e) => e.promptPartSources }),
    ...enforcedCaps.flatMap((c) => (c.promptParts === undefined ? [] : [c.promptParts])),
  ]
  const promptParts = mergePromptPartSources(allPromptPartSources)

  const extraCapTools = allCapabilities.flatMap((c) => c.tools ?? [])
  const effectiveBinding = appendFreerToolsToBinding(internal.binding, extraCapTools)

  const skillCatalogue = Match.valueTags(effectiveBinding, {
    None: () => Option.none<string>(),
    FreerTools: () => Option.none<string>(),
    EffectToolkit: () => Option.none<string>(),
    FreerAndEffectToolkit: () => Option.none<string>(),
    EffectSkills: ({ skills }) => Option.some(skills.catalogue),
    FreerSkills: ({ skills }) => Option.some(skills.catalogue),
  })
  const skillIds: ReadonlyArray<SkillId> = Match.valueTags(effectiveBinding, {
    None: () => [],
    FreerTools: () => [],
    EffectToolkit: () => [],
    FreerAndEffectToolkit: () => [],
    EffectSkills: ({ skills }) => skills.skillIds ?? [],
    FreerSkills: ({ skills }) => skills.skillIds,
  })
  const baseToolNames: ReadonlyArray<string> = Match.valueTags(effectiveBinding, {
    None: () => [],
    FreerTools: ({ tools }) => tools.map((t) => t.name),
    EffectToolkit: ({ toolkit }) => Object.keys(toolkit.tools),
    FreerAndEffectToolkit: ({ baseNames }) => baseNames,
    EffectSkills: ({ skills }) => Object.keys(skills.offered([]).tools),
    FreerSkills: ({ skills }) => skills.baseToolNames,
  })
  const usesSkills = effectiveBinding._tag === "EffectSkills" || effectiveBinding._tag === "FreerSkills"

  const hardMaxStepsOpt = Option.flatMap(enforced, (e) => e.hardMaxSteps)
  const topology = clampTopologySteps(rawTopology, hardMaxStepsOpt)

  const criticalApprovalInterceptors: ReadonlyArray<ToolInterceptorEntry<State, Req>> = Option.match(enforced, {
    onNone: () => [],
    onSome: (e) => (e.criticalToolApproval ? [makeCriticalToolApprovalInterceptor<State>(e.untaggedToolRisk)] : []),
  })

  const allObservers: ReadonlyArray<AgentObserverEntry<Req>> = [
    ...Option.match(defaults, { onNone: () => [], onSome: (d) => d.observers }),
    ...defaultCaps.flatMap((c) => c.observers ?? []),
    ...internal.observers,
    ...internal.capabilities.flatMap((c) => c.observers ?? []),
    ...Option.match(enforced, { onNone: () => [], onSome: (e) => e.observers }),
    ...enforcedCaps.flatMap((c) => c.observers ?? []),
  ]

  const instantiate = Effect.fnUntraced(function* (setupInput: AgentSetupInput): Effect.fn.Return<
    InstantiatedSpecSession<State>,
    AgentEngineError,
    Req
  > {
    const ambient = yield* Effect.context<Req>()
    const initialState = yield* runSetupGenerator(internal.setup, setupInput, ambient)
    const emptyResolved = eraseToolkitWithHandler(yield* Toolkit.empty)

    const instantiateCapSlice = (caps: ReadonlyArray<AnyCapability>) =>
      Effect.forEach(
        caps,
        (cap) =>
          Effect.mapError(
            Effect.provide(cap.instantiateInterceptors(setupInput), ambient),
            (cause) =>
              Predicate.isTagged(cause, "AgentEngineError")
                ? (cause as AgentEngineError)
                : new AgentEngineError({
                  reason: "ExecutionFailed",
                  message: `capability "${cap.id}" failed during turn setup`,
                  cause,
                }),
          ),
        { concurrency: 1 },
      )

    const boundDefaultCaps = yield* instantiateCapSlice(defaultCaps)
    const boundAppCaps = yield* instantiateCapSlice(internal.capabilities)
    const boundEnforcedCaps = yield* instantiateCapSlice(enforcedCaps)

    const offeredTools: InstantiatedSpecSession<State>["offeredTools"] = (records: ReadonlyArray<StoredEvent>) =>
      Match.valueTags(effectiveBinding, {
        None: () =>
          Effect.succeed({
            toolkit: emptyResolved,
            names: [],
          }),
        FreerTools: ({ resolve }) =>
          Effect.map(Effect.provide(resolve, ambient), (kit) => ({
            toolkit: kit,
            names: Object.keys(kit.tools),
          })),
        EffectToolkit: ({ resolve }) =>
          Effect.map(Effect.provide(resolve, ambient), (kit) => ({
            toolkit: kit,
            names: Object.keys(kit.tools),
          })),
        FreerAndEffectToolkit: ({ resolve }) =>
          Effect.map(Effect.provide(resolve, ambient), (kit) => ({
            toolkit: kit,
            names: Object.keys(kit.tools),
          })),
        EffectSkills: ({ resolveOffered }) =>
          Effect.map(Effect.provide(resolveOffered(records), ambient), (kit) => ({
            toolkit: kit,
            names: Object.keys(kit.tools),
          })),
        FreerSkills: ({ resolveOffered }) =>
          Effect.map(Effect.provide(resolveOffered(records), ambient), (kit) => ({
            toolkit: kit,
            names: Object.keys(kit.tools),
          })),
      })

    const bindPromptList = (entries: ReadonlyArray<PromptInterceptorEntry<any, Req>>) =>
      entries.map(
        (entry): PromptInterceptorEntry<State, never> => ({
          label: entry.label,
          run: (prompt, next, ctx) => mapGeneratorAmbient(entry.run(prompt, next, ctx), ambient),
        }),
      )

    const bindInferList = (entries: ReadonlyArray<InferInterceptorEntry<any, Req>>) =>
      entries.map(
        (entry): InferInterceptorEntry<State, never> => ({
          label: entry.label,
          run: (req, next, ctx) => mapGeneratorAmbient(entry.run(req, next, ctx), ambient),
        }),
      )

    const bindToolList = (entries: ReadonlyArray<ToolInterceptorEntry<any, Req>>) =>
      entries.map(
        (entry): ToolInterceptorEntry<State, never> => ({
          label: entry.label,
          targetNames: entry.targetNames,
          run: (call, next, ctx) => mapGeneratorAmbient(entry.run(call, next, ctx), ambient),
        }),
      )

    // Order in array: [defaults, app, enforced] -> compose*Chain wraps later entries OUTSIDE earlier entries!
    const promptInterceptors: ReadonlyArray<PromptInterceptorEntry<State, never>> = [
      ...bindPromptList(Option.match(defaults, { onNone: () => [], onSome: (d) => d.promptInterceptors })),
      ...boundDefaultCaps.flatMap((b) => b.promptInterceptors),
      ...bindPromptList(internal.promptInterceptors),
      ...boundAppCaps.flatMap((b) => b.promptInterceptors),
      ...bindPromptList(Option.match(enforced, { onNone: () => [], onSome: (e) => e.promptInterceptors })),
      ...boundEnforcedCaps.flatMap((b) => b.promptInterceptors),
    ]

    const inferInterceptors: ReadonlyArray<InferInterceptorEntry<State, never>> = [
      ...bindInferList(Option.match(defaults, { onNone: () => [], onSome: (d) => d.inferInterceptors })),
      ...boundDefaultCaps.flatMap((b) => b.inferInterceptors),
      ...bindInferList(internal.inferInterceptors),
      ...boundAppCaps.flatMap((b) => b.inferInterceptors),
      ...bindInferList(Option.match(enforced, { onNone: () => [], onSome: (e) => e.inferInterceptors })),
      ...boundEnforcedCaps.flatMap((b) => b.inferInterceptors),
    ]

    const toolInterceptors: ReadonlyArray<ToolInterceptorEntry<State, never>> = [
      ...bindToolList(Option.match(defaults, { onNone: () => [], onSome: (d) => d.toolInterceptors })),
      ...boundDefaultCaps.flatMap((b) => b.toolInterceptors),
      ...bindToolList(internal.toolInterceptors),
      ...boundAppCaps.flatMap((b) => b.toolInterceptors),
      ...bindToolList(Option.match(enforced, { onNone: () => [], onSome: (e) => e.toolInterceptors })),
      ...boundEnforcedCaps.flatMap((b) => b.toolInterceptors),
      ...bindToolList(criticalApprovalInterceptors),
    ]

    const stepDsl = makeStepDsl<State>()

    return {
      initialState,
      offeredTools,
      promptInterceptors,
      inferInterceptors,
      toolInterceptors,
      runTopology: () => mapProgramAmbient(lowerTopology(topology, stepDsl), ambient),
    }
  })

  const promptLabelsOf = (entries: ReadonlyArray<PromptInterceptorEntry<any, any>>, prefix: string) =>
    entries.map((entry, idx) => Option.getOrElse(entry.label, () => `${prefix}.aroundPrompt[${idx}]`))
  const inferLabelsOf = (entries: ReadonlyArray<InferInterceptorEntry<any, any>>, prefix: string) =>
    entries.map((entry, idx) => Option.getOrElse(entry.label, () => `${prefix}.aroundInfer[${idx}]`))
  const toolLabelsOf = (entries: ReadonlyArray<ToolInterceptorEntry<any, any>>, prefix: string) =>
    entries.map((entry, idx) =>
      Option.getOrElse(entry.label, () =>
        Option.match(entry.targetNames, {
          onNone: () => `${prefix}.aroundTool[${idx}]`,
          onSome: (names) => `${prefix}.aroundTool(${names.join(",")})`,
        })))

  const enforcedInterceptorLabels = Option.match(enforced, {
    onNone: () => ({ prompt: [] as ReadonlyArray<string>, infer: [] as ReadonlyArray<string>, tool: [] as ReadonlyArray<string> }),
    onSome: (e) => ({
      prompt: [
        ...promptLabelsOf(e.promptInterceptors, "enforced"),
        ...enforcedCaps.flatMap((c) => c.interceptorLabels.prompt),
      ],
      infer: [
        ...inferLabelsOf(e.inferInterceptors, "enforced"),
        ...enforcedCaps.flatMap((c) => c.interceptorLabels.infer),
      ],
      tool: [
        ...toolLabelsOf(e.toolInterceptors, "enforced"),
        ...enforcedCaps.flatMap((c) => c.interceptorLabels.tool),
        ...(e.criticalToolApproval ? ["enforced.critical-tool-approval"] : []),
      ],
    }),
  })

  const interceptorLabels = {
    prompt: [
      ...Option.match(defaults, { onNone: () => [], onSome: (d) => promptLabelsOf(d.promptInterceptors, "defaults") }),
      ...defaultCaps.flatMap((c) => c.interceptorLabels.prompt),
      ...internal.promptInterceptors.map((entry, idx) => Option.getOrElse(entry.label, () => `aroundPrompt[${idx}]`)),
      ...internal.capabilities.flatMap((c) => c.interceptorLabels.prompt),
      ...enforcedInterceptorLabels.prompt,
    ],
    infer: [
      ...Option.match(defaults, { onNone: () => [], onSome: (d) => inferLabelsOf(d.inferInterceptors, "defaults") }),
      ...defaultCaps.flatMap((c) => c.interceptorLabels.infer),
      ...internal.inferInterceptors.map((entry, idx) => Option.getOrElse(entry.label, () => `aroundInfer[${idx}]`)),
      ...internal.capabilities.flatMap((c) => c.interceptorLabels.infer),
      ...enforcedInterceptorLabels.infer,
    ],
    tool: [
      ...Option.match(defaults, { onNone: () => [], onSome: (d) => toolLabelsOf(d.toolInterceptors, "defaults") }),
      ...defaultCaps.flatMap((c) => c.interceptorLabels.tool),
      ...internal.toolInterceptors.map((entry, idx) =>
        Option.getOrElse(entry.label, () =>
          Option.match(entry.targetNames, {
            onNone: () => `aroundTool[${idx}]`,
            onSome: (names) => `aroundTool(${names.join(",")})`,
          }))),
      ...internal.capabilities.flatMap((c) => c.interceptorLabels.tool),
      ...enforcedInterceptorLabels.tool,
    ],
  }

  const mergedFacets = {
    ...Option.match(defaults, { onNone: () => ({}), onSome: (d) => d.facets }),
    ...internal.facets,
  } as Facets

  const capabilitiesInfo: ReadonlyArray<InspectedCapabilityInfo> = allCapabilities.map((c) => c.toInspectionInfo())

  const enforcedFloorInfo: Option.Option<InspectedEnforcedFloor> = Option.map(enforced, (e) => ({
    sdkNamespace: internal.sdkBrand,
    policyId: e.policyId,
    hardMaxSteps: e.hardMaxSteps,
    maxTurnSpendUsd: e.maxTurnSpendUsd,
    criticalToolApproval: e.criticalToolApproval,
    interceptorLabels: enforcedInterceptorLabels,
  }))

  const decodeOutput = (rawText: string): Effect.Effect<Out, AgentEngineError> =>
    Option.match(internal.outputSchema, {
      onNone: () => Effect.succeed(rawText as Out),
      onSome: (schema) => {
        const jsonSchema = Schema.fromJsonString(schema as Schema.Codec<Out, unknown, never, never>)
        return Effect.mapError(Schema.decodeUnknownEffect(jsonSchema)(rawText), (cause) =>
          new AgentEngineError({
            reason: "ExecutionFailed",
            message: `Agent "${internal.name}" output failed schema validation`,
            cause,
          }))
      },
    })

  return Object.assign(Object.create(Pipeable.Prototype), {
    _tag: "AgentSpec" as const,
    sdkBrand: internal.sdkBrand as SdkBrand,
    name: internal.name,
    system,
    promptParts,
    skillCatalogue,
    skillIds,
    baseToolNames,
    usesSkills,
    facets: mergedFacets,
    capabilities: capabilitiesInfo,
    enforcedFloor: enforcedFloorInfo,
    outputSchema: internal.outputSchema,
    decodeOutput,
    observers: allObservers,
    interceptorLabels,
    topology,
    instantiate,
    [FlowGraphSymbol]: flowGraphMeta,
    on: <K extends AgentLifecycleEventName, ObsE = never, ObsR = never>(
      event: K,
      handler: (payload: AgentLifecycleEvents[K]) => void | Effect.Effect<void, ObsE, ObsR>,
    ): FacetedAgentSpec<Tools, State, Req | ObsR, Facets, Out, SdkBrand> => {
      const invoke: (payload: unknown) => void | Effect.Effect<void, ObsE, ObsR> =
        handler as (payload: unknown) => void | Effect.Effect<void, ObsE, ObsR>
      const nextObserver: AgentObserverEntry<Req | ObsR> = {
        event,
        handle: (_ev, payload) => {
          const out = invoke(payload)
          return Effect.isEffect(out) ? Effect.asVoid(out) : Effect.void
        },
      }
      return sealSpec<Tools, State, Req | ObsR, Facets, Out, SdkBrand>(
        {
          ...internal,
          observers: [...internal.observers, nextObserver],
        },
        rawTopology,
        flowGraphMeta,
      )
    },
  })
}

const makeInitializedBuilder = <
  Tools extends Record<string, Tool.Any>,
  State,
  Req,
  Facets extends Readonly<Record<string, unknown>> = Record<never, never>,
  RequiredFacets extends string = never,
  Out = string,
  SdkBrand extends string = "@xandreed/sdk",
  DefaultReq = never,
  EnforcedReq = never,
>(
  internal: BuilderInternalState<Tools, State, Req>,
): InitializedAgentBuilder<Tools, State, Req, Facets, RequiredFacets, Out, SdkBrand, DefaultReq, EnforcedReq> => {
  type CurrentBuilder = InitializedAgentBuilder<
    Tools,
    State,
    Req,
    Facets,
    RequiredFacets,
    Out,
    SdkBrand,
    DefaultReq,
    EnforcedReq
  >

  const aroundTool: CurrentBuilder["aroundTool"] = ((
    first:
      | string
      | ReadonlyArray<string>
      | ((
        call: InterceptedToolCall<Tools, keyof Tools & string>,
        next: (call?: InterceptedToolCall<Tools, keyof Tools & string>) => FreerOp<RunEffectPacket<never>, StepToolOutcome>,
        ctx: ToolMiddlewareContext<State>,
      ) => Generator<MiddlewarePacket<State, never>, StepToolOutcome, unknown>),
    second?:
      | { readonly label?: string }
      | ((
        call: InterceptedToolCall<Tools, keyof Tools & string>,
        next: (call?: InterceptedToolCall<Tools, keyof Tools & string>) => FreerOp<RunEffectPacket<never>, StepToolOutcome>,
        ctx: ToolMiddlewareContext<State>,
      ) => Generator<MiddlewarePacket<State, never>, StepToolOutcome, unknown>),
    third?: { readonly label?: string },
  ) => {
    const isGlobal = typeof first === "function"
    const targetNames = isGlobal
      ? Option.none<ReadonlyArray<string>>()
      : Option.some(typeof first === "string" ? [first] : [...first])
    const fn = (isGlobal ? first : second) as ToolInterceptorEntry<State, Req>["run"]
    const opts = isGlobal ? (typeof second === "object" ? second : undefined) : third

    const entry: ToolInterceptorEntry<State, Req> = {
      label: Option.fromNullishOr(opts?.label),
      targetNames,
      run: fn,
    }
    return makeInitializedBuilder<Tools, State, Req, Facets, RequiredFacets, Out, SdkBrand, DefaultReq, EnforcedReq>({
      ...internal,
      toolInterceptors: [...internal.toolInterceptors, entry],
    })
  }) as CurrentBuilder["aroundTool"]

  const sealFromFlowOrTopology = (target: unknown) => {
    if (isFlowTopologyCarrier(target)) {
      const flowTopo = target.toTopology() as LoopTopology<State, Req>
      const graphMeta: Option.Option<FlowGraphMeta> =
        target.inspectGraph === undefined ? Option.none() : Option.some(target.inspectGraph())
      return sealSpec(internal, flowTopo, graphMeta)
    }
    return sealSpec(internal, target as LoopTopology<State, Req>, Option.none())
  }

  return Object.assign(Object.create(Pipeable.Prototype), {
    name: internal.name,
    system: (prompt: string) =>
      makeInitializedBuilder<Tools, State, Req, Facets, RequiredFacets, Out, SdkBrand, DefaultReq, EnforcedReq>({
        ...internal,
        systemParts: [...internal.systemParts, prompt],
      }),
    promptParts: (parts: PromptPartSource) =>
      makeInitializedBuilder<Tools, State, Req, Facets, RequiredFacets, Out, SdkBrand, DefaultReq, EnforcedReq>({
        ...internal,
        promptPartSources: [...internal.promptPartSources, parts],
      }),
    tools: <const List extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>>(
      list: List & DisjointTools<Tools, FreerToolsMap<List>>,
    ) =>
      makeInitializedBuilder<
        SimplifyTools<Tools & FreerToolsMap<List>>,
        State,
        Req | FreerToolsReq<List>,
        Facets,
        RequiredFacets,
        Out,
        SdkBrand,
        DefaultReq,
        EnforcedReq
      >({
        ...internal,
        binding: appendFreerToolsToBinding(internal.binding, list),
      } as BuilderInternalState<SimplifyTools<Tools & FreerToolsMap<List>>, State, Req | FreerToolsReq<List>>),
    skills: <SkillTools extends Record<string, Tool.Any>, SkillReq = never>(
      source: AgentFreerSkillSource<SkillTools, SkillReq> & DisjointTools<Tools, SkillTools>,
    ) =>
      makeInitializedBuilder<
        SimplifyTools<Tools & SkillTools>,
        State,
        Req | SkillReq,
        Facets,
        RequiredFacets,
        Out,
        SdkBrand,
        DefaultReq,
        EnforcedReq
      >({
        ...internal,
        binding: {
          _tag: "FreerSkills",
          skills: source,
          resolveOffered: (records: ReadonlyArray<StoredEvent>) => source.resolveOffered(records),
        },
      } as BuilderInternalState<SimplifyTools<Tools & SkillTools>, State, Req | SkillReq>),
    with: <const Caps extends ReadonlyArray<AnyCapability>>(
      ...capabilities: Caps & DisjointTools<Tools, ToolsOfTuple<Caps>>
    ) => {
      const nextFacets: Record<string, unknown> = { ...internal.facets }
      for (const cap of capabilities) {
        nextFacets[cap.id] = cap.meta
      }
      return makeInitializedBuilder<
        SimplifyTools<Tools & ToolsOfTuple<Caps>>,
        State,
        Req | ReqOfTuple<Caps>,
        SimplifyRecord<Facets & FacetsOfTuple<Caps>>,
        RequiredFacets,
        Out,
        SdkBrand,
        DefaultReq,
        EnforcedReq
      >({
        ...internal,
        capabilities: [...internal.capabilities, ...capabilities],
        facets: nextFacets,
      } as BuilderInternalState<SimplifyTools<Tools & ToolsOfTuple<Caps>>, State, Req | ReqOfTuple<Caps>>)
    },
    output: <OutSchema extends Schema.Codec<any, any, never, never>>(schema: OutSchema) =>
      makeInitializedBuilder<
        Tools,
        State,
        Req,
        Facets,
        RequiredFacets,
        OutSchema["Type"],
        SdkBrand,
        DefaultReq,
        EnforcedReq
      >({
        ...internal,
        outputSchema: Option.some(schema),
      }),
    replaceDefaults: () =>
      makeInitializedBuilder<Tools, State, Req, Facets, RequiredFacets, Out, SdkBrand, never, EnforcedReq>({
        ...internal,
        defaultsSlice: Option.none(),
      }),
    on: (event: AgentLifecycleEventName, handler: (payload: any) => unknown) => {
      const invoke = handler as (p: unknown) => void | Effect.Effect<void, unknown, Req>
      const obs: AgentObserverEntry<Req> = {
        event,
        handle: (_ev, payload) => {
          const res = invoke(payload)
          return Effect.isEffect(res) ? Effect.asVoid(res) : Effect.void
        },
      }
      return makeInitializedBuilder<Tools, State, Req, Facets, RequiredFacets, Out, SdkBrand, DefaultReq, EnforcedReq>({
        ...internal,
        observers: [...internal.observers, obs],
      })
    },
    aroundPrompt: (fn: PromptInterceptorEntry<State, Req>["run"], options?: { readonly label?: string }) => {
      const entry: PromptInterceptorEntry<State, Req> = {
        label: Option.fromNullishOr(options?.label),
        run: fn,
      }
      return makeInitializedBuilder<Tools, State, Req, Facets, RequiredFacets, Out, SdkBrand, DefaultReq, EnforcedReq>({
        ...internal,
        promptInterceptors: [...internal.promptInterceptors, entry],
      })
    },
    aroundInfer: (fn: InferInterceptorEntry<State, Req>["run"], options?: { readonly label?: string }) => {
      const entry: InferInterceptorEntry<State, Req> = {
        label: Option.fromNullishOr(options?.label),
        run: fn,
      }
      return makeInitializedBuilder<Tools, State, Req, Facets, RequiredFacets, Out, SdkBrand, DefaultReq, EnforcedReq>({
        ...internal,
        inferInterceptors: [...internal.inferInterceptors, entry],
      })
    },
    aroundTool,
    use: sealFromFlowOrTopology as CurrentBuilder["use"],
    loop: sealFromFlowOrTopology as CurrentBuilder["loop"],
  })
}

interface RawInitConfig<InitReq> {
  readonly tools?: ReadonlyArray<DefinedFreerTool<string, any, any, any, any>> | undefined
  readonly toolkit?: Toolkit.Toolkit<Record<string, Tool.Any>> | undefined
  readonly skills?:
    | AgentSkillSource<Record<string, Tool.Any>>
    | AgentFreerSkillSource<Record<string, Tool.Any>, InitReq>
    | undefined
  readonly prompts?: AgentPromptsConfig | undefined
  readonly setup?: ((input: AgentSetupInput, ctx: typeof freerPortOps) => Generator<RunEffectPacket<InitReq>, unknown, unknown>) | undefined
}

const buildRawInitialized = <
  DefaultTools extends Record<string, Tool.Any> = Record<never, never>,
  DefaultFacets extends Readonly<Record<string, unknown>> = Record<never, never>,
  RequiredFacets extends string = never,
  SdkBrand extends string = "@xandreed/sdk",
  DefaultReq = never,
  EnforcedReq = never,
  InitReq = never,
>(
  baseInternal: BuilderInternalState<DefaultTools, void, never>,
  config?: RawInitConfig<InitReq>,
): InitializedAgentBuilder<
  DefaultTools,
  unknown,
  InitReq,
  DefaultFacets,
  RequiredFacets,
  string,
  SdkBrand,
  DefaultReq,
  EnforcedReq
> => {
  const prompts: AgentPromptsConfig = config?.prompts ?? {}
  const setupFn = config?.setup
  const setup = setupFn === undefined
    ? Option.none<(input: AgentSetupInput) => Generator<RunEffectPacket<InitReq>, unknown, unknown>>()
    : Option.some((input: AgentSetupInput) => setupFn(input, freerPortOps))

  const initBinding: AgentToolBinding<Record<string, Tool.Any>, InitReq> =
    config?.tools !== undefined && config?.toolkit !== undefined
      ? {
        _tag: "FreerAndEffectToolkit",
        baseNames: [
          ...config.tools.map((t) => t.name),
          ...Object.keys(config.toolkit.tools).filter((k) => !config.tools!.some((t) => t.name === k)),
        ],
        resolve: Effect.flatMap(Effect.context<InitReq>(), (amb) =>
          Effect.flatMap(materializeFreerToolkit(config.tools!), (freerKit) =>
            Effect.map(config.toolkit!, (extraKit) =>
              mergeErasedToolkits(freerKit, eraseToolkitWithHandler(extraKit, amb))))) as Effect.Effect<
          Toolkit.WithHandler<Record<string, BoundErasedTool>>,
          never,
          InitReq
        >,
      }
      : config?.tools !== undefined
      ? {
        _tag: "FreerTools",
        tools: config.tools,
        allToolkit: Toolkit.make(...config.tools.map((t): Tool.Any => t.tool)),
        resolve: materializeFreerToolkit(config.tools) as Effect.Effect<
          Toolkit.WithHandler<Record<string, BoundErasedTool>>,
          never,
          InitReq
        >,
      }
      : config?.toolkit !== undefined
        ? {
          _tag: "EffectToolkit",
          toolkit: config.toolkit,
          resolve: Effect.flatMap(Effect.context<InitReq>(), (amb) =>
            Effect.map(config.toolkit!, (kit) => eraseToolkitWithHandler(kit, amb))) as Effect.Effect<
            Toolkit.WithHandler<Record<string, BoundErasedTool>>,
            never,
            InitReq
          >,
        }
        : config?.skills !== undefined
          ? Predicate.isTagged(config.skills, "FreerSkillSet")
            ? (() => {
              const freerSkillSet = config.skills
              return {
                _tag: "FreerSkills" as const,
                skills: freerSkillSet,
                resolveOffered: (records: ReadonlyArray<StoredEvent>) => freerSkillSet.resolveOffered(records),
              }
            })()
            : {
              _tag: "EffectSkills",
              skills: config.skills,
              allToolkit: config.skills.toolkit ?? config.skills.offered([]),
              resolveOffered: (records) => {
                const effectSkills = config.skills as AgentSkillSource<Record<string, Tool.Any>>
                return Effect.flatMap(Effect.context<InitReq>(), (amb) =>
                  Effect.map(effectSkills.offered(records), (kit) =>
                    eraseToolkitWithHandler(kit, amb))) as Effect.Effect<
                  Toolkit.WithHandler<Record<string, BoundErasedTool>>,
                  never,
                  InitReq
                >
              },
            }
          : (baseInternal.binding as AgentToolBinding<Record<string, Tool.Any>, InitReq>)

  return makeInitializedBuilder({
    ...baseInternal,
    systemParts: [
      ...baseInternal.systemParts,
      ...(prompts.system === undefined ? [] : [prompts.system]),
    ],
    promptPartSources: [
      ...baseInternal.promptPartSources,
      ...(prompts.parts === undefined ? [] : [prompts.parts]),
    ],
    binding: initBinding,
    setup,
    observers: [...baseInternal.observers],
    promptInterceptors: [...baseInternal.promptInterceptors],
    inferInterceptors: [...baseInternal.inferInterceptors],
    toolInterceptors: [...baseInternal.toolInterceptors],
  })
}

/**
 * Construct an `UninitializedAgentBuilder` seeded with optional SDK `defaults` and non-bypassable `enforced` floor
 * policies (`createAgentSdk`).
 *
 * @public
 */
export const makeGovernedAgentBuilder = <
  DefaultTools extends Record<string, Tool.Any> = Record<never, never>,
  DefaultFacets extends Readonly<Record<string, unknown>> = Record<never, never>,
  RequiredFacets extends string = never,
  SdkBrand extends string = "@xandreed/sdk",
  DefaultReq = never,
  EnforcedReq = never,
>(options: {
  readonly name: string
  readonly sdkBrand: SdkBrand
  readonly defaultTools?: ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>
  readonly defaultsSlice?: Option.Option<BuilderDefaultsSlice<DefaultReq>>
  readonly enforcedFloor?: Option.Option<SealedFloorInternal<EnforcedReq>>
}): UninitializedAgentBuilder<
  DefaultTools,
  DefaultFacets,
  RequiredFacets,
  SdkBrand,
  DefaultReq,
  EnforcedReq
> => {
  const trimmed = options.name.trim()
  if (trimmed.length === 0) {
    return Result.getOrThrowWith(
      Result.fail("agent(name) requires a non-empty agent name"),
      (problem) => new Error(problem),
    )
  }

  const seedBinding = appendFreerToolsToBinding(
    { _tag: "None" },
    options.defaultTools ?? [],
  ) as AgentToolBinding<DefaultTools, never>

  const baseInternal: BuilderInternalState<DefaultTools, void, never> = {
    name: trimmed,
    sdkBrand: options.sdkBrand,
    systemParts: [],
    promptPartSources: [],
    binding: seedBinding,
    setup: Option.none(),
    capabilities: [],
    facets: {},
    outputSchema: Option.none(),
    defaultsSlice: options.defaultsSlice ?? Option.none(),
    enforcedFloor: options.enforcedFloor ?? Option.none(),
    observers: [],
    promptInterceptors: [],
    inferInterceptors: [],
    toolInterceptors: [],
  }

  const initializedBase = makeInitializedBuilder<
    DefaultTools,
    void,
    never,
    DefaultFacets,
    RequiredFacets,
    string,
    SdkBrand,
    DefaultReq,
    EnforcedReq
  >(baseInternal)

  function initImpl<InitReq = never>(config?: RawInitConfig<InitReq>) {
    return buildRawInitialized<
      DefaultTools,
      DefaultFacets,
      RequiredFacets,
      SdkBrand,
      DefaultReq,
      EnforcedReq,
      InitReq
    >(baseInternal, config)
  }

  return Object.assign(Object.create(Pipeable.Prototype), initializedBase, {
    name: trimmed,
    init: initImpl as UninitializedAgentBuilder<
      DefaultTools,
      DefaultFacets,
      RequiredFacets,
      SdkBrand,
      DefaultReq,
      EnforcedReq
    >["init"],
  })
}

/**
 * Start defining a disconnected Tier 1 Free-Algebra `AgentSpec` (`agent("tutor").system(...).with(...).use(flow)` or
 * `agent("studio-canvas").init(...).loop(...)`).
 *
 * @public
 */
export const agent = (name: string): UninitializedAgentBuilder =>
  makeGovernedAgentBuilder({
    name,
    sdkBrand: "@xandreed/sdk",
  })

const guardLabelOf = (guard: StateGraphGuard): string =>
  Match.valueTags(guard, {
    NoToolCalls: () => "calls == 0",
    HasToolCalls: () => "calls > 0",
    StepAtLeast: ({ bound }) => `step >= ${bound}`,
    ToolSucceeded: ({ toolName }) => `succeeded(${toolName})`,
    SteersDrained: () => "steers > 0",
  })

/**
 * Pure zero-IO static inspection of any Tier 1 `AgentSpec` (`inspectAgent(spec)`): extracts topology kind, step/subturn
 * bounds, tool/skill/prompt-part inventories, attached `Capability` facets, `enforcedFloor` policies, `.on()`
 * subscriptions, `.around*()` interceptor labels, and state-machine graph nodes/edges without touching any backend or
 * spending a token.
 *
 * @public
 */
export const inspectAgent = <Tools extends Record<string, Tool.Any>, State, Req>(
  spec: AgentSpec<Tools, State, Req>,
): AgentInspection => {
  const promptParts = Option.match(spec.promptParts, {
    onNone: () => [],
    onSome: (src) =>
      src.parts.map((p) => ({
        id: p.id,
        summary: p.summary,
        autoMatch: Option.isSome(p.match),
      })),
  })

  const observers = Array.from(new Set(spec.observers.map((o) => o.event)))
  const flowCarrier = spec as AgentSpec<Tools, State, Req> & FacetedSpecCarrier
  const attachedFlowGraph = flowCarrier[FlowGraphSymbol] ?? Option.none()

  const topologyProfile = Option.match(attachedFlowGraph, {
    onSome: (fg) => ({
      topologyKind: "flow" as const,
      maxSteps: fg.maxTotalModelSteps,
      maxSubturns: 0,
      graphStates: fg.states,
      graphEdges: fg.edges,
    }),
    onNone: () =>
      Match.valueTags(spec.topology, {
        ReactTopology: (t) => ({
          topologyKind: "react" as const,
          maxSteps: t.maxSteps,
          maxSubturns: 0,
          graphStates: t.drainSteers
            ? ["assemble_infer", "execute_tools", "drain_steers", "completed", "step_cap"]
            : ["assemble_infer", "execute_tools", "completed", "step_cap"],
          graphEdges: [
            { from: "assemble_infer", to: "completed", guard: "calls == 0" },
            { from: "assemble_infer", to: "step_cap", guard: `step > ${t.maxSteps}` },
            { from: "assemble_infer", to: "execute_tools", guard: "calls > 0" },
            ...(t.drainSteers
              ? [
                { from: "execute_tools", to: "drain_steers", guard: "paired" },
                { from: "drain_steers", to: "assemble_infer", guard: "next_step" },
              ]
              : [{ from: "execute_tools", to: "assemble_infer", guard: "next_step" }]),
          ] satisfies ReadonlyArray<InspectedGraphEdge>,
        }),
        ReadWriteTopology: (t) => ({
          topologyKind: "read-write" as const,
          maxSteps: t.maxSteps,
          maxSubturns: 0,
          graphStates: [
            "assemble_infer",
            "parallel_reads",
            "sequential_writes",
            ...(t.drainSteers ? ["drain_steers"] : []),
            "completed",
            "step_cap",
          ],
          graphEdges: [
            { from: "assemble_infer", to: "completed", guard: "calls == 0" },
            { from: "assemble_infer", to: "parallel_reads", guard: "reads > 0" },
            { from: "parallel_reads", to: "sequential_writes", guard: "writes > 0" },
            { from: "sequential_writes", to: t.drainSteers ? "drain_steers" : "assemble_infer", guard: "committed" },
            ...(t.drainSteers ? [{ from: "drain_steers", to: "assemble_infer", guard: "next_step" }] : []),
          ] satisfies ReadonlyArray<InspectedGraphEdge>,
        }),
        StateGraphTopology: (t) => {
          const states = Object.keys(t.states)
          const edges: Array<InspectedGraphEdge> = []
          for (const [stateName, node] of Object.entries(t.states)) {
            if (node._tag === "InferStepNode") {
              for (const tr of node.transitions) {
                edges.push({ from: stateName, to: tr.to, guard: guardLabelOf(tr.when) })
              }
              edges.push({ from: stateName, to: node.fallbackTo, guard: "fallback" })
            } else if (node._tag === "ExecuteToolsNode" || node._tag === "DrainSteersNode") {
              for (const tr of node.transitions ?? []) {
                edges.push({ from: stateName, to: tr.to, guard: guardLabelOf(tr.when) })
              }
              edges.push({ from: stateName, to: node.to, guard: "default" })
            }
          }
          return {
            topologyKind: "state-graph" as const,
            maxSteps: t.maxTransitions,
            maxSubturns: 0,
            graphStates: states,
            graphEdges: edges,
          }
        },
        CustomLoopTopology: (t) => ({
          topologyKind: "custom" as const,
          maxSteps: t.maxSteps,
          maxSubturns: t.maxSubturns,
          graphStates: ["custom_loop_entry", "custom_loop_exit"],
          graphEdges: [{ from: "custom_loop_entry", to: "custom_loop_exit", guard: `steps <= ${t.maxSteps}` }],
        }),
      }),
  })

  const faceted = isFacetedAgentSpec(spec)

  return {
    name: spec.name,
    sdkBrand: faceted ? spec.sdkBrand : "@xandreed/sdk",
    ...topologyProfile,
    baseTools: spec.baseToolNames,
    usesSkills: spec.usesSkills,
    hasOutputSchema: faceted ? Option.isSome(spec.outputSchema) : false,
    capabilities: faceted ? spec.capabilities : [],
    enforcedFloor: faceted ? spec.enforcedFloor : Option.none(),
    promptParts,
    observers,
    interceptors: spec.interceptorLabels,
  }
}

/**
 * Helper to create a `ToolMiddlewareContext<State>` for `.aroundTool` execution.
 *
 * @public
 */
export const makeToolMiddlewareContext = <State>(
  callId: string,
  toolName: string,
  annotations?: Context.Context<never>,
): ToolMiddlewareContext<State> => ({
  ...freerPortOps,
  state: makeFreerStateOps<State>(),
  toolRisk: annotations === undefined ? Option.none() : Context.getOption(annotations, ToolRisk),
  toolAnnotation: <Id, S>(service: Context.Service<Id, S>) =>
    annotations === undefined ? Option.none() : Context.getOption(annotations, service),
  refuse: (message: string): StepToolOutcome => ({
    _tag: "Refused",
    callId,
    name: toolName,
    message,
  }),
  approve: freerApproveOp,
  emitView: (id, view) =>
    liftTurnEffectOp("CurrentTurn.showView", (turn) => turn.append(showView(id, view)).pipe(Effect.asVoid)),
})
