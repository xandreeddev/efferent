import { Array as Arr, Effect, Match, Option, Order, Predicate, Result, Schema } from "effect"
import type { Tool } from "effect/ai"
import { makeScopedModelSpend, ModelSpend, SessionId, Sessions } from "@xandreed/core"
import type { InvalidSession, JournalStorageError, SessionRefused } from "@xandreed/core"
import { LOAD_SKILL } from "../skill/skill.entity.js"
import type { ToolWrapper } from "../turn/tool-call.entity.functions.js"
import { AgentEngineError } from "./engine.entity.js"
import type {
  AgentDefinition,
  AgentRunInput,
  AgentRunResult,
  AgentServices,
  OwnAgentTools,
} from "./engine.entity.js"
import { AgentEngine } from "./engine.port.js"
import type {
  AgentPlan,
  IsolationMode,
  PlanAst,
  PlanEnv,
  PlanInspection,
  PlanPromptPartInfo,
  PlanToolMiddleware,
  RunPlanOptions,
} from "./agent-plan.entity.js"
import type { PromptPartSource } from "./prompt-part.entity.js"

const optionalLabel = (label: string | undefined): Option.Option<string> => {
  if (label === undefined) return Option.none()
  const trimmed = label.trim()
  return trimmed.length === 0 ? Option.none() : Option.some(trimmed)
}

const promptPartInfosOf = (source: PromptPartSource | undefined): ReadonlyArray<PlanPromptPartInfo> =>
  source === undefined
    ? []
    : source.parts.map((part) => ({
      id: part.id,
      summary: part.summary,
      autoMatch: Option.isSome(part.match),
    }))

const composeMiddleware = (
  outer: Option.Option<PlanToolMiddleware>,
  inner: PlanToolMiddleware,
): PlanToolMiddleware =>
  Option.match(outer, {
    onNone: () => inner,
    onSome: (above) => (run, call) => above(inner(run, call), call),
  })

/**
 * Free Monad unit (`Pure`, `ADR 0053`): lifts a pure value into `AgentPlan<A>` with zero model calls or service needs.
 *
 * @public
 */
export const planPure = <A>(value: A): AgentPlan<A> => ({
  ast: { _tag: "Pure" },
  interpret: () => Effect.succeed(value),
})

/**
 * Primitive `Turn` constructor of the `AgentPlan` Free Algebra (`ADR 0053`): describes one bounded agent turn over
 * `agent` and `input`, inheriting ambient session context and `planAround` tool middleware when interpreted.
 *
 * @public
 */
export const planTurn = <Tools extends Record<string, Tool.Any>>(
  agent: AgentDefinition<Tools> & OwnAgentTools<Tools>,
  input: AgentRunInput<Tools>,
  meta: { readonly promptParts?: PromptPartSource; readonly maxSteps?: number } = {},
): AgentPlan<AgentRunResult, AgentServices<Tools>> => {
  const initialToolkit = agent.offered([])
  const rawNames = Object.keys(initialToolkit.tools)
  const baseTools = Arr.sort(rawNames.filter((name) => name !== LOAD_SKILL), Order.String)
  const maxSteps = meta.maxSteps !== undefined && Number.isInteger(meta.maxSteps) && meta.maxSteps >= 1
    ? Option.some(meta.maxSteps)
    : Option.none<number>()

  return {
    ast: {
      _tag: "Turn",
      agentName: agent.name,
      baseTools,
      hasSkills: Option.isSome(agent.catalogue),
      promptParts: promptPartInfosOf(meta.promptParts),
      maxSteps,
    },
    interpret: (env) => {
      const mergedAround: ToolWrapper<Tools> | undefined = Option.match(env.around, {
        onNone: () => input.around,
        onSome: (ambient): ToolWrapper<Tools> => {
          const innerAround = input.around
          return innerAround === undefined
            ? (run, call) => ambient(run, call)
            : (run, call) => ambient(innerAround(run, call), call)
        },
      })
      const sessionSpread = input.session !== undefined
        ? { session: input.session }
        : Option.match(env.session, { onNone: () => ({}), onSome: (session) => ({ session }) })
      const ownerSpread = input.owner !== undefined
        ? { owner: input.owner }
        : Option.match(env.owner, { onNone: () => ({}), onSome: (owner) => ({ owner }) })
      return env.engine.run(agent, {
        ...input,
        ...sessionSpread,
        ...ownerSpread,
        ...(mergedAround === undefined ? {} : { around: mergedAround }),
      })
    },
  }
}

/**
 * Functor `map` over an `AgentPlan` (`ADR 0053`): transforms the output of `plan` with a pure function `f`.
 *
 * @public
 */
export const planMap = <A, R, B>(
  plan: AgentPlan<A, R>,
  f: (value: A) => B,
  options: { readonly label?: string } = {},
): AgentPlan<B, R> => ({
  ast: { _tag: "Map", label: optionalLabel(options.label), inner: plan.ast },
  interpret: (env) => Effect.map(plan.interpret(env), f),
})

/**
 * Monadic bind (`Chain` / `flatMap`, `ADR 0053`): runs `first`, threads any newly created session forward when the
 * caller has no fixed session, and feeds the result into `next`. Pass `options.preview` to include the downstream stage
 * in static `inspectPlan` traversals.
 *
 * @public
 */
export const planChain = <A, R1, B, R2>(
  first: AgentPlan<A, R1>,
  next: (value: A) => AgentPlan<B, R2>,
  options: { readonly label?: string; readonly preview?: PlanAst } = {},
): AgentPlan<B, R1 | R2> => ({
  ast: {
    _tag: "Chain",
    label: optionalLabel(options.label),
    first: first.ast,
    next: Option.fromNullishOr(options.preview),
  },
  interpret: (env) =>
    Effect.flatMap(first.interpret(env), (value) => {
      const nextSession = Option.isSome(env.session)
        ? env.session
        : Predicate.isObject(value) && Predicate.hasProperty(value, "session") && Option.isOption(value.session)
          ? Option.flatMap(value.session, Schema.decodeUnknownOption(SessionId))
          : env.session
      return next(value).interpret({ ...env, session: nextSession })
    }),
})

/**
 * Two-stage pipeline combinator (`ADR 0053`): like `planChain`, and accepts a `preview` `AgentPlan` (or `PlanAst`) so
 * `inspectPlan` statically traverses both stages before any model call runs.
 *
 * @public
 */
export const planPipe = <A, R1, B, R2>(
  first: AgentPlan<A, R1>,
  next: (value: A) => AgentPlan<B, R2>,
  options: { readonly label?: string; readonly preview?: AgentPlan<B, R2> | PlanAst } = {},
): AgentPlan<B, R1 | R2> => {
  const previewAst = options.preview === undefined
    ? undefined
    : "_tag" in options.preview
      ? options.preview
      : options.preview.ast
  return planChain(first, next, {
    ...(options.label === undefined ? {} : { label: options.label }),
    ...(previewAst === undefined ? {} : { preview: previewAst }),
  })
}

/**
 * Static sequential composition (`first >> second`, `ADR 0053`) where `second` does not depend on `first`'s return
 * value, preserving the complete two-stage `PlanAst` automatically for `inspectPlan`.
 *
 * @public
 */
export const planSequence = <A, R1, B, R2>(
  first: AgentPlan<A, R1>,
  second: AgentPlan<B, R2>,
  options: { readonly label?: string } = {},
): AgentPlan<B, R1 | R2> =>
  planChain(first, () => second, {
    ...(options.label === undefined ? {} : { label: options.label }),
    preview: second.ast,
  })

/**
 * Applicative parallel fan-out (`All`, `ADR 0053`): runs `branches` with bounded `concurrency` (defaulting to
 * `Math.max(1, branches.length)`) and collects their outputs in order.
 *
 * @public
 */
export const planAll = <A, R>(
  branches: ReadonlyArray<AgentPlan<A, R>>,
  options: { readonly concurrency?: number } = {},
): AgentPlan<ReadonlyArray<A>, R> => {
  const requested = options.concurrency ?? Math.max(1, branches.length)
  const concurrency = Number.isInteger(requested) && requested >= 1
    ? requested
    : Result.getOrThrowWith(
      Result.fail(`planAll requires concurrency to be a whole number of 1 or more; got ${String(options.concurrency)}`),
      (msg) => new Error(msg),
    )
  return {
    ast: { _tag: "All", concurrency, branches: branches.map((b) => b.ast) },
    interpret: (env) =>
      Effect.forEach(branches, (branch) => branch.interpret(env), { concurrency }),
  }
}

/**
 * Binary parallel product (`planZip`, `ADR 0053`) preserving heterogeneous output types `[A, B]` across two concurrent
 * `AgentPlan` branches.
 *
 * @public
 */
export const planZip = <A, R1, B, R2>(
  left: AgentPlan<A, R1>,
  right: AgentPlan<B, R2>,
  options: { readonly concurrency?: 1 | 2 } = {},
): AgentPlan<readonly [A, B], R1 | R2> => {
  const concurrency = options.concurrency ?? 2
  return {
    ast: { _tag: "All", concurrency, branches: [left.ast, right.ast] },
    interpret: (env) =>
      Effect.all([left.interpret(env), right.interpret(env)] as const, { concurrency }),
  }
}

/**
 * Resource-algebra sub-budget combinator (`WithBudget`, `ADR 0053`): scopes `inner` to a child `ModelSpend` account
 * capped at `totalUsd` that atomically reserves against and settles into the ambient `ModelSpend` ledger.
 *
 * @public
 */
export const planWithBudget = <A, R>(
  totalUsd: number,
  inner: AgentPlan<A, R>,
): AgentPlan<A, R | ModelSpend> => {
  if (!Number.isFinite(totalUsd) || totalUsd < 0) {
    return Result.getOrThrowWith(
      Result.fail(`planWithBudget requires a finite non-negative USD cap; got ${String(totalUsd)}`),
      (msg) => new Error(msg),
    )
  }
  return {
    ast: { _tag: "WithBudget", totalUsd, inner: inner.ast },
    interpret: Effect.fn("agent_plan.with_budget")(function* (env: PlanEnv) {
      const parent = yield* ModelSpend
      const child = yield* makeScopedModelSpend(parent, { total: totalUsd })
      return yield* Effect.provideService(inner.interpret(env), ModelSpend, child)
    }),
  }
}

/**
 * Timeline-isolation combinator (`Isolated`, `ADR 0053`): runs `inner` inside a fresh `child` session (`parent` linked
 * to the ambient session) or a `branch` forked at the ambient session's last closed turn (`Sessions.fork`), so
 * parallel or speculative sub-plans never interleave writes on the parent journal.
 *
 * @public
 */
export const planIsolated = <A, R>(
  mode: IsolationMode,
  inner: AgentPlan<A, R>,
): AgentPlan<A, R | Sessions> => ({
  ast: { _tag: "Isolated", mode, inner: inner.ast },
  interpret: Effect.fn("agent_plan.isolated")(function* (env: PlanEnv) {
    const allSessions = yield* Sessions
    const owner = Option.getOrElse(env.owner, () => "agent")
    const createIsolated = Option.match(env.session, {
      onNone: (): Effect.Effect<SessionId, InvalidSession | SessionRefused | JournalStorageError> =>
        allSessions.create({ owner }),
      onSome: (parentId): Effect.Effect<SessionId, InvalidSession | SessionRefused | JournalStorageError> =>
        mode === "branch"
          ? allSessions.fork(parentId)
          : allSessions.create({ owner, parent: parentId }),
    })
    const isolatedId = yield* Effect.mapError(
      createIsolated,
      (cause) =>
        new AgentEngineError({
          reason: "SessionFailed",
          message: cause.message,
          cause,
        }),
    )
    return yield* inner.interpret({ ...env, session: Option.some(isolatedId) })
  }),
})

/**
 * Kleisli middleware combinator (`AroundTools`, `ADR 0053`): distributes `middleware` outside-in across every `Turn`
 * node inside `inner` (across `Chain`, `All`, `WithBudget`, and `Isolated` subtrees).
 *
 * @public
 */
export const planAround = <A, R>(
  middleware: PlanToolMiddleware,
  inner: AgentPlan<A, R>,
  options: { readonly label?: string } = {},
): AgentPlan<A, R> => ({
  ast: { _tag: "AroundTools", label: optionalLabel(options.label), inner: inner.ast },
  interpret: (env) =>
    inner.interpret({
      ...env,
      around: Option.some(composeMiddleware(env.around, middleware)),
    }),
})

const addBounds = (
  left: Option.Option<number>,
  right: Option.Option<number>,
): Option.Option<number> =>
  Option.match(left, {
    onNone: () => Option.none(),
    onSome: (a) => Option.map(right, (b) => a + b),
  })

const dedupePromptParts = (
  items: ReadonlyArray<PlanPromptPartInfo>,
): ReadonlyArray<PlanPromptPartInfo> => {
  const byId = new Map<string, PlanPromptPartInfo>()
  for (const item of items) {
    const prev = byId.get(item.id)
    if (prev === undefined) {
      byId.set(item.id, item)
    } else if (item.autoMatch && !prev.autoMatch) {
      byId.set(item.id, item)
    }
  }
  return Array.from(byId.values())
}

const foldAst = (ast: PlanAst): PlanInspection =>
  Match.valueTags(ast, {
    Pure: (): PlanInspection => ({
      turnCount: 0,
      maxStepsBound: Option.some(0),
      maxParallelism: 1,
      budgetCapsUsd: [],
      rootBudgetUsd: Option.none(),
      baseTools: [],
      usesSkills: false,
      promptParts: [],
      isolations: [],
    }),
    Turn: (node): PlanInspection => ({
      turnCount: 1,
      maxStepsBound: node.maxSteps,
      maxParallelism: 1,
      budgetCapsUsd: [],
      rootBudgetUsd: Option.none(),
      baseTools: node.baseTools,
      usesSkills: node.hasSkills,
      promptParts: node.promptParts,
      isolations: [],
    }),
    Map: ({ inner }) => foldAst(inner),
    AroundTools: ({ inner }) => foldAst(inner),
    WithBudget: ({ totalUsd, inner }): PlanInspection => {
      const sub = foldAst(inner)
      const tightestRoot = Option.match(sub.rootBudgetUsd, {
        onNone: () => totalUsd,
        onSome: (innerRoot) => Math.min(totalUsd, innerRoot),
      })
      return {
        ...sub,
        budgetCapsUsd: [totalUsd, ...sub.budgetCapsUsd],
        rootBudgetUsd: Option.some(tightestRoot),
      }
    },
    Isolated: ({ mode, inner }): PlanInspection => {
      const sub = foldAst(inner)
      return {
        ...sub,
        isolations: [mode, ...sub.isolations],
      }
    },
    Chain: ({ first, next }): PlanInspection => {
      const left = foldAst(first)
      return Option.match(next, {
        onNone: () => ({
          ...left,
          maxStepsBound: Option.none(),
        }),
        onSome: (nextAst) => {
          const right = foldAst(nextAst)
          return {
            turnCount: left.turnCount + right.turnCount,
            maxStepsBound: addBounds(left.maxStepsBound, right.maxStepsBound),
            maxParallelism: Math.max(left.maxParallelism, right.maxParallelism),
            budgetCapsUsd: [...left.budgetCapsUsd, ...right.budgetCapsUsd],
            rootBudgetUsd: Option.none(),
            baseTools: Arr.sort(Array.from(new Set([...left.baseTools, ...right.baseTools])), Order.String),
            usesSkills: left.usesSkills || right.usesSkills,
            promptParts: dedupePromptParts([...left.promptParts, ...right.promptParts]),
            isolations: [...left.isolations, ...right.isolations],
          }
        },
      })
    },
    All: ({ concurrency, branches }): PlanInspection => {
      if (branches.length === 0) {
        return {
          turnCount: 0,
          maxStepsBound: Option.some(0),
          maxParallelism: 1,
          budgetCapsUsd: [],
          rootBudgetUsd: Option.none(),
          baseTools: [],
          usesSkills: false,
          promptParts: [],
          isolations: [],
        }
      }
      const folded = branches.map(foldAst)
      const activeLanes = Math.min(concurrency, branches.length)
      const deepestChild = Math.max(...folded.map((f) => f.maxParallelism))
      return {
        turnCount: folded.reduce((acc, f) => acc + f.turnCount, 0),
        maxStepsBound: folded.reduce<Option.Option<number>>(
          (acc, f) => addBounds(acc, f.maxStepsBound),
          Option.some(0),
        ),
        maxParallelism: Math.max(activeLanes, activeLanes * deepestChild),
        budgetCapsUsd: folded.flatMap((f) => f.budgetCapsUsd),
        rootBudgetUsd: Option.none(),
        baseTools: Arr.sort(Array.from(new Set(folded.flatMap((f) => f.baseTools))), Order.String),
        usesSkills: folded.some((f) => f.usesSkills),
        promptParts: dedupePromptParts(folded.flatMap((f) => f.promptParts)),
        isolations: folded.flatMap((f) => f.isolations),
      }
    },
  })

/**
 * Pure static catamorphism over an `AgentPlan` or `PlanAst` (`ADR 0053`): inspects turn count, worst-case step bounds,
 * peak parallelism, spend-cap hierarchy, session isolations, tools, and progressive prompt parts with zero IO.
 *
 * @public
 */
export const inspectPlan = (target: { readonly ast: PlanAst } | PlanAst): PlanInspection =>
  foldAst("_tag" in target ? target : target.ast)

/**
 * Interpret an `AgentPlan<A, R>` by folding its Free Algebra AST over the provided `AgentEngine` implementation
 * (`kernelEngine`, `engineFromStepDriver`, `promiseStepEngine`, or a custom host engine, `ADR 0053`).
 *
 * @public
 */
export const runPlan = Effect.fn("agent_plan.run")(function* <A, R>(
  plan: AgentPlan<A, R>,
  options: RunPlanOptions = {},
): Effect.fn.Return<A, AgentEngineError, R | AgentEngine> {
  const engine = yield* AgentEngine
  return yield* plan.interpret({
    engine,
    session: Option.fromNullishOr(options.session),
    owner: Option.fromNullishOr(options.owner),
    around: Option.none(),
  })
})
