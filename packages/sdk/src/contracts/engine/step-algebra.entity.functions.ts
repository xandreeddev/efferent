import { Context, Effect, Match, Option, Predicate, Result } from "effect"
import { Toolkit } from "effect/ai"
import type { Tool } from "effect/ai"
import type { ModelSpend, StoredEvent } from "@xandreed/core"
import { showView } from "../render/render.entity.functions.js"
import type { SkillId } from "../skill/skill.entity.js"
import { AgentEngineError, DEFAULT_MAX_STEPS } from "./engine.entity.js"
import type { AgentFreerSkillSource, AgentOutcome, AgentSkillSource } from "./engine.entity.js"
import {
  eraseToolkitWithHandler,
  freerApproveOp,
  freerPortOps,
  liftTurnEffectOp,
  makeFreerStateOps,
  materializeFreerToolkit,
} from "./freer.entity.functions.js"
import type { RunningTurn } from "../turn/current-turn.port.js"
import type { BoundErasedTool, DefinedFreerTool, FreerOp, ReqOfPacket, RunEffectPacket } from "./freer.entity.js"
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

interface BuilderInternalState<Tools extends Record<string, Tool.Any>, State, Req> {
  readonly name: string
  readonly prompts: AgentPromptsConfig
  readonly binding: AgentToolBinding<Tools, Req>
  readonly setup: Option.Option<(input: AgentSetupInput) => Generator<RunEffectPacket<Req>, State, unknown>>
  readonly observers: ReadonlyArray<AgentObserverEntry<Req>>
  readonly promptInterceptors: ReadonlyArray<PromptInterceptorEntry<State, Req>>
  readonly inferInterceptors: ReadonlyArray<InferInterceptorEntry<State, Req>>
  readonly toolInterceptors: ReadonlyArray<ToolInterceptorEntry<State, Req>>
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

const sealSpec = <Tools extends Record<string, Tool.Any>, State, Req>(
  internal: BuilderInternalState<Tools, State, Req>,
  topology: LoopTopology<State, Req>,
): AgentSpec<Tools, State, Req> => {
  const system = Option.fromNullishOr(internal.prompts.system).pipe(
    Option.map((s) => s.trim()),
    Option.filter((s) => s.length > 0),
  )
  const promptParts = Option.fromNullishOr(internal.prompts.parts)
  const skillCatalogue = Match.valueTags(internal.binding, {
    None: () => Option.none<string>(),
    FreerTools: () => Option.none<string>(),
    EffectToolkit: () => Option.none<string>(),
    FreerAndEffectToolkit: () => Option.none<string>(),
    EffectSkills: ({ skills }) => Option.some(skills.catalogue),
    FreerSkills: ({ skills }) => Option.some(skills.catalogue),
  })
  const skillIds: ReadonlyArray<SkillId> = Match.valueTags(internal.binding, {
    None: () => [],
    FreerTools: () => [],
    EffectToolkit: () => [],
    FreerAndEffectToolkit: () => [],
    EffectSkills: ({ skills }) => skills.skillIds ?? [],
    FreerSkills: ({ skills }) => skills.skillIds,
  })
  const baseToolNames: ReadonlyArray<string> = Match.valueTags(internal.binding, {
    None: () => [],
    FreerTools: ({ tools }) => tools.map((t) => t.name),
    EffectToolkit: ({ toolkit }) => Object.keys(toolkit.tools),
    FreerAndEffectToolkit: ({ baseNames }) => baseNames,
    EffectSkills: ({ skills }) => Object.keys(skills.offered([]).tools),
    FreerSkills: ({ skills }) => skills.baseToolNames,
  })
  const usesSkills = internal.binding._tag === "EffectSkills" || internal.binding._tag === "FreerSkills"

  const instantiate = Effect.fnUntraced(function* (setupInput: AgentSetupInput): Effect.fn.Return<
    InstantiatedSpecSession<State>,
    AgentEngineError,
    Req
  > {
    const ambient = yield* Effect.context<Req>()
    const initialState = yield* runSetupGenerator(internal.setup, setupInput, ambient)
    const emptyResolved = eraseToolkitWithHandler(yield* Toolkit.empty)

    const offeredTools: InstantiatedSpecSession<State>["offeredTools"] = (records: ReadonlyArray<StoredEvent>) =>
      Match.valueTags(internal.binding, {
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

    const promptInterceptors: ReadonlyArray<PromptInterceptorEntry<State, never>> = internal.promptInterceptors.map(
      (entry) => ({
        label: entry.label,
        run: (prompt, next, ctx) => mapGeneratorAmbient(entry.run(prompt, next, ctx), ambient),
      }),
    )

    const inferInterceptors: ReadonlyArray<InferInterceptorEntry<State, never>> = internal.inferInterceptors.map(
      (entry) => ({
        label: entry.label,
        run: (req, next, ctx) => mapGeneratorAmbient(entry.run(req, next, ctx), ambient),
      }),
    )

    const toolInterceptors: ReadonlyArray<ToolInterceptorEntry<State, never>> = internal.toolInterceptors.map(
      (entry) => ({
        label: entry.label,
        targetNames: entry.targetNames,
        run: (call, next, ctx) => mapGeneratorAmbient(entry.run(call, next, ctx), ambient),
      }),
    )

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

  const interceptorLabels = {
    prompt: internal.promptInterceptors.map((entry, idx) =>
      Option.getOrElse(entry.label, () => `aroundPrompt[${idx}]`)),
    infer: internal.inferInterceptors.map((entry, idx) =>
      Option.getOrElse(entry.label, () => `aroundInfer[${idx}]`)),
    tool: internal.toolInterceptors.map((entry, idx) =>
      Option.getOrElse(entry.label, () =>
        Option.match(entry.targetNames, {
          onNone: () => `aroundTool[${idx}]`,
          onSome: (names) => `aroundTool(${names.join(",")})`,
        }))),
  }

  return {
    _tag: "AgentSpec",
    name: internal.name,
    system,
    promptParts,
    skillCatalogue,
    skillIds,
    baseToolNames,
    usesSkills,
    observers: internal.observers,
    interceptorLabels,
    topology,
    instantiate,
    on: <K extends AgentLifecycleEventName, ObsE = never, ObsR = never>(
      event: K,
      handler: (payload: AgentLifecycleEvents[K]) => void | Effect.Effect<void, ObsE, ObsR>,
    ): AgentSpec<Tools, State, Req | ObsR> => {
      const invoke: (payload: unknown) => void | Effect.Effect<void, ObsE, ObsR> =
        handler as (payload: unknown) => void | Effect.Effect<void, ObsE, ObsR>
      const nextObserver: AgentObserverEntry<Req | ObsR> = {
        event,
        handle: (_ev, payload) => {
          const out = invoke(payload)
          return Effect.isEffect(out) ? Effect.asVoid(out) : Effect.void
        },
      }
      return sealSpec<Tools, State, Req | ObsR>(
        {
          ...internal,
          observers: [...internal.observers, nextObserver],
        },
        topology,
      )
    },
  }
}

const makeInitializedBuilder = <Tools extends Record<string, Tool.Any>, State, Req>(
  internal: BuilderInternalState<Tools, State, Req>,
): InitializedAgentBuilder<Tools, State, Req> => {
  const aroundTool: InitializedAgentBuilder<Tools, State, Req>["aroundTool"] = ((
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
    return makeInitializedBuilder<Tools, State, Req>({
      ...internal,
      toolInterceptors: [...internal.toolInterceptors, entry],
    })
  }) as InitializedAgentBuilder<Tools, State, Req>["aroundTool"]

  return {
    name: internal.name,
    on: (event, handler) => {
      const invoke = handler as (p: unknown) => void | Effect.Effect<void, unknown, Req>
      const obs: AgentObserverEntry<Req> = {
        event,
        handle: (_ev, payload) => {
          const res = invoke(payload)
          return Effect.isEffect(res) ? Effect.asVoid(res) : Effect.void
        },
      }
      return makeInitializedBuilder({
        ...internal,
        observers: [...internal.observers, obs],
      })
    },
    aroundPrompt: (fn, options) => {
      const entry: PromptInterceptorEntry<State, Req> = {
        label: Option.fromNullishOr(options?.label),
        run: fn as PromptInterceptorEntry<State, Req>["run"],
      }
      return makeInitializedBuilder({
        ...internal,
        promptInterceptors: [...internal.promptInterceptors, entry],
      })
    },
    aroundInfer: (fn, options) => {
      const entry: InferInterceptorEntry<State, Req> = {
        label: Option.fromNullishOr(options?.label),
        run: fn as InferInterceptorEntry<State, Req>["run"],
      }
      return makeInitializedBuilder({
        ...internal,
        inferInterceptors: [...internal.inferInterceptors, entry],
      })
    },
    aroundTool,
    loop: <LoopReq = never>(topology: LoopTopology<State, LoopReq>) =>
      sealSpec<Tools, State, Req | LoopReq>(
        internal as BuilderInternalState<Tools, State, Req | LoopReq>,
        topology,
      ),
  }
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

const buildRawInitialized = <InitReq = never>(
  trimmed: string,
  config?: RawInitConfig<InitReq>,
): InitializedAgentBuilder<Record<string, Tool.Any>, unknown, InitReq> => {
  const prompts: AgentPromptsConfig = config?.prompts ?? {}
  const setupFn = config?.setup
  const setup = setupFn === undefined
    ? Option.none<(input: AgentSetupInput) => Generator<RunEffectPacket<InitReq>, unknown, unknown>>()
    : Option.some((input: AgentSetupInput) => setupFn(input, freerPortOps))

  const binding: AgentToolBinding<Record<string, Tool.Any>, InitReq> =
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
          : { _tag: "None" }

  return makeInitializedBuilder({
    name: trimmed,
    prompts,
    binding,
    setup,
    observers: [],
    promptInterceptors: [],
    inferInterceptors: [],
    toolInterceptors: [],
  })
}

/**
 * Start defining a disconnected Tier 1 Free-Algebra `AgentSpec` (`agent("studio-canvas").init(...).loop(...)`).
 *
 * @public
 */
export const agent = (name: string): UninitializedAgentBuilder => {
  const trimmed = name.trim()
  if (trimmed.length === 0) {
    return Result.getOrThrowWith(
      Result.fail("agent(name) requires a non-empty agent name"),
      (problem) => new Error(problem),
    )
  }

  function initImpl<InitReq = never>(config?: RawInitConfig<InitReq>) {
    return buildRawInitialized<InitReq>(trimmed, config)
  }

  return {
    name: trimmed,
    init: initImpl as UninitializedAgentBuilder["init"],
  }
}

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
 * bounds, tool/skill/prompt-part inventories, `.on()` subscriptions, `.around*()` interceptor labels, and state-machine
 * graph nodes/edges without touching any backend or spending a token.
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

  const topologyProfile = Match.valueTags(spec.topology, {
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
  })

  return {
    name: spec.name,
    ...topologyProfile,
    baseTools: spec.baseToolNames,
    usesSkills: spec.usesSkills,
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
export const makeToolMiddlewareContext = <State>(callId: string, toolName: string): ToolMiddlewareContext<State> => ({
  ...freerPortOps,
  state: makeFreerStateOps<State>(),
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
