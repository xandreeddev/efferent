import { Effect, Match, Option, Predicate, Result, Schema } from "effect"
import type { AnyCapability, CapabilityDef } from "./capability.entity.js"
import { AgentEngineError } from "./engine.entity.js"
import type { FlowOp, FlowSpec } from "./flow.entity.js"
import type { DefinedFreerTool } from "./freer.entity.js"
import { promptPartsProblem } from "./prompt-part.entity.functions.js"
import type { PromptPartSource } from "./prompt-part.entity.js"
import {
  FloorPolicyId,
  OrgIrBindError,
  SdkNamespaceId,
} from "./sdk-builder.entity.js"
import type {
  AgentIr,
  CatalogUpperBoundReq,
  EnforcedBackendPolicy,
  EnforcedFloorConfig,
  EnforcedFloorReq,
  EnterpriseAgentSdk,
  FlowIr,
  FlowNodeIr,
  LeafPatternIr,
  MatchPatternIr,
  MergedDefaultFacets,
  MergedDefaultReq,
  MergedDefaultTools,
  SdkDefaultsConfig,
  StatechartProjection,
  ValueSourceIr,
} from "./sdk-builder.entity.js"
import {
  customLoop,
  makeGovernedAgentBuilder,
} from "./step-algebra.entity.functions.js"
import type {
  BuilderDefaultsSlice,
  SealedFloorInternal,
} from "./step-algebra.entity.functions.js"
import type {
  FacetedAgentSpec,
  InferInterceptorEntry,
  InspectedGraphEdge,
  LoopTopology,
  PromptInterceptorEntry,
  StepDsl,
  StepInferReply,
  StepProgramPacket,
  ToolInterceptorEntry,
  TurnExit,
} from "./step-algebra.entity.js"

const formatLeafIr = (leaf: LeafPatternIr): string =>
  Match.valueTags(leaf, {
    Wildcard: () => "_",
    LiteralSet: ({ values }) => values.map((v) => JSON.stringify(v)).join(" | "),
    NumberCmp: ({ op, bound }) => `${op} ${bound}`,
    NumberRange: ({ min, max }) => `${min}..${max}`,
  })

/**
 * Format a `MatchPatternIr` into a canonical human-readable guard label for visual statecharts and diagnostics.
 *
 * @public
 */
export const formatMatchPatternIr = (pattern: MatchPatternIr): string =>
  Match.valueTags(pattern, {
    WildcardPat: () => "_",
    LeafPat: ({ leaf }) => formatLeafIr(leaf),
    StructPat: ({ fields }) => {
      const entries = Object.entries(fields)
      return entries.length === 0
        ? "_"
        : `{ ${entries.map(([k, v]) => `${k}: ${formatLeafIr(v)}`).join(", ")} }`
    },
    TagPat: ({ tag, fields }) => {
      const entries = Object.entries(fields)
      return entries.length === 0
        ? tag
        : `${tag} { ${entries.map(([k, v]) => `${k}: ${formatLeafIr(v)}`).join(", ")} }`
    },
  })

const evalLeafPattern = (leaf: LeafPatternIr, value: unknown): boolean =>
  Match.valueTags(leaf, {
    Wildcard: () => true,
    LiteralSet: ({ values }) => values.some((v) => v === value),
    NumberCmp: ({ op, bound }) => {
      if (typeof value !== "number") return false
      if (op === ">=") return value >= bound
      if (op === ">") return value > bound
      if (op === "<=") return value <= bound
      return value < bound
    },
    NumberRange: ({ min, max }) => typeof value === "number" && value >= min && value <= max,
  })

const readDottedPath = (root: unknown, dotted: string): unknown => {
  const segments = dotted.split(".")
  let cursor: unknown = root
  for (const seg of segments) {
    if (!Predicate.isObject(cursor)) return undefined
    cursor = cursor[seg]
  }
  return cursor
}

/**
 * Evaluate a `MatchPatternIr` against a runtime subject value (`Infer` summary or `FlowOp` result).
 *
 * @public
 */
export const matchesPatternIr = (pattern: MatchPatternIr, subject: unknown): boolean =>
  Match.valueTags(pattern, {
    WildcardPat: () => true,
    LeafPat: ({ leaf }) => evalLeafPattern(leaf, subject),
    StructPat: ({ fields }) =>
      Predicate.isObject(subject) &&
      Object.entries(fields).every(([k, leaf]) => evalLeafPattern(leaf, readDottedPath(subject, k))),
    TagPat: ({ tag, fields }) => {
      if (!Predicate.isObject(subject)) return false
      const subjectTag = subject["_tag"] ?? subject["type"]
      if (subjectTag !== tag) return false
      return Object.entries(fields).every(([k, leaf]) => evalLeafPattern(leaf, readDottedPath(subject, k)))
    },
  })

/**
 * Project a canonical `FlowIr` into a visual `StatechartProjection` (nodes, ordered guard edges, and Mermaid
 * `stateDiagram-v2` source) with zero IO.
 *
 * @public
 */
export const projectStatechart = (ir: FlowIr): StatechartProjection => {
  const nodes: Array<{ readonly id: typeof ir.entry; readonly kind: FlowNodeIr["_tag"]; readonly label: string }> = []
  const edges: Array<InspectedGraphEdge> = []

  for (const stateId of ir.stateOrder) {
    const node = ir.states[stateId]
    if (node === undefined) continue
    const label = Match.valueTags(node, {
      InferNode: (n) => `infer(${n.toolChoice ?? "auto"})`,
      ExecuteToolsNode: (n) => `executeTools(concurrency: ${n.concurrency})`,
      DrainSteersNode: () => "drainSteers",
      OpNode: (n) => `op ${n.opRef}`,
      EmitViewNode: (n) => `emitView(${n.viewRef})`,
      ReleaseNode: (n) => `release(${n.reason})`,
      FinishNode: (n) => `finish(${n.outcome})`,
    })
    nodes.push({ id: stateId, kind: node._tag, label })

    Match.valueTags(node, {
      InferNode: (n) => {
        for (const arm of n.arms) {
          edges.push({ from: stateId, to: arm.to, guard: formatMatchPatternIr(arm.pattern) })
        }
      },
      OpNode: (n) => {
        for (const arm of n.arms) {
          edges.push({ from: stateId, to: arm.to, guard: formatMatchPatternIr(arm.pattern) })
        }
      },
      ExecuteToolsNode: (n) => {
        edges.push({ from: stateId, to: n.to, guard: "paired" })
      },
      DrainSteersNode: (n) => {
        edges.push({ from: stateId, to: n.to, guard: "next" })
      },
      EmitViewNode: (n) => {
        edges.push({ from: stateId, to: n.to, guard: "shown" })
      },
      ReleaseNode: () => {},
      FinishNode: () => {},
    })
  }

  const mermaidLines = ["stateDiagram-v2", `  [*] --> ${ir.entry}`]
  for (const edge of edges) {
    mermaidLines.push(`  ${edge.from} --> ${edge.to}: ${edge.guard.replaceAll("\"", "'")}`)
  }
  for (const stateId of ir.stateOrder) {
    const node = ir.states[stateId]
    if (node !== undefined && (node._tag === "FinishNode" || node._tag === "ReleaseNode")) {
      mermaidLines.push(`  ${stateId} --> [*]`)
    }
  }

  return {
    flowId: ir.flowRef,
    entry: ir.entry,
    maxSteps: ir.maxSteps,
    nodes,
    edges,
    mermaid: mermaidLines.join("\n"),
  }
}

const resolveValueSource = (
  src: ValueSourceIr,
  env: { readonly request: string; readonly lastText: string; readonly slots: Readonly<Record<string, unknown>> },
): unknown =>
  Match.valueTags(src, {
    Lit: ({ value }) => value,
    Ref: ({ path }) => {
      if (path[0] === "turn" && path[1] === "request") return env.request
      if (path[0] === "turn" && path[1] === "lastText") return env.lastText
      const rootSlot = path[0] === undefined ? undefined : env.slots[path[0]]
      return path.length <= 1 ? rootSlot : readDottedPath(rootSlot, path.slice(1).join("."))
    },
  })

/**
 * Homomorphically lower a canonical `FlowIr` + bound `ops` dictionary into Efferent's 10-opcode `StepDsl` `LoopTopology`.
 *
 * Because `FlowIr` lowers directly to `StepDsl`, any `.eflow` or Studio-authored workflow executes identically across
 * `nativeStepBackend`, `durableReplayStepBackend`, `foreignStepBackend`, and `simulatorStepBackend`.
 *
 * @public
 */
export const lowerFlowIr = <OpReq = never>(
  ir: FlowIr,
  ops: Readonly<Record<string, FlowOp<any, any, any, OpReq>>>,
  requestText = "",
): LoopTopology<Record<string, unknown>, OpReq> =>
  customLoop<Record<string, unknown>, StepProgramPacket<Record<string, unknown>, OpReq>>(
    { maxSteps: ir.maxSteps },
    function* (step: StepDsl<Record<string, unknown>>): Generator<StepProgramPacket<Record<string, unknown>, OpReq>, TurnExit, unknown> {
      let current = ir.entry
      let transitions = 0
      let lastReplyOpt = Option.none<StepInferReply>()
      let lastText = ""
      const slots: Record<string, unknown> = {}

      while (transitions < ir.maxSteps * 4) {
        transitions += 1
        const node = ir.states[current]
        if (node === undefined) {
          return yield* step.effect(
            Effect.fail(
              new AgentEngineError({
                reason: "InvalidDefinition",
                message: `FlowIr "${ir.flowRef}" referenced missing state "${current}"`,
              }),
            ),
            `flow_ir.${ir.flowRef}.missing_state`,
          )
        }

        const stepKind = Match.valueTags(node, {
          FinishNode: (n) => ({ kind: "finish" as const, outcome: n.outcome }),
          ReleaseNode: () => ({ kind: "finish" as const, outcome: "completed" as const }),
          EmitViewNode: (n) => ({ kind: "view" as const, node: n }),
          DrainSteersNode: (n) => ({ kind: "drain" as const, to: n.to }),
          ExecuteToolsNode: (n) => ({ kind: "tools" as const, node: n }),
          OpNode: (n) => ({ kind: "op" as const, node: n }),
          InferNode: (n) => ({ kind: "infer" as const, node: n }),
        })

        if (stepKind.kind === "finish") {
          return yield* step.finish(stepKind.outcome, lastText)
        }

        if (stepKind.kind === "view") {
          yield* step.emitView({
            kind: "view",
            id: stepKind.node.viewRef,
            view: { _tag: "Card", title: stepKind.node.title, body: lastText },
          })
          current = stepKind.node.to
          continue
        }

        if (stepKind.kind === "drain") {
          yield* step.drainSteers()
          current = stepKind.to
          continue
        }

        if (stepKind.kind === "tools") {
          const calls = Option.match(lastReplyOpt, { onNone: () => [], onSome: (r) => r.calls })
          if (calls.length > 0) {
            const allowList = stepKind.node.only
            const filtered =
              allowList === undefined ? calls : calls.filter((c) => allowList.includes(c.name))
            if (filtered.length > 0) {
              yield* step.executeTools(filtered, { concurrency: stepKind.node.concurrency })
            }
          }
          current = stepKind.node.to
          continue
        }

        if (stepKind.kind === "op") {
          const opNode = stepKind.node
          const op = ops[opNode.opRef]
          if (op === undefined) {
            return yield* step.effect(
              Effect.fail(
                new AgentEngineError({
                  reason: "InvalidDefinition",
                  message: `FlowIr "${ir.flowRef}" referenced unregistered op "${opNode.opRef}"`,
                }),
              ),
              `flow_ir.${ir.flowRef}.unknown_op`,
            )
          }
          const builtInput: Record<string, unknown> = {}
          for (const [k, vSrc] of Object.entries(opNode.inputs)) {
            builtInput[k] = resolveValueSource(vSrc, { request: requestText, lastText, slots })
          }
          const opOut = yield* step.effect(op.run(builtInput), `flow_ir.op.${op.id}`)
          if (opNode.saveAs !== undefined) {
            slots[opNode.saveAs] = opOut
          }
          const matched = opNode.arms.find((arm) => matchesPatternIr(arm.pattern, opOut))
          if (matched === undefined) {
            const unmatchedOpMessage = `FlowIr state "${current}" matched no arm for operation output`
            return yield* step.effect(
              Effect.fail(
                new AgentEngineError({
                  reason: "ExecutionFailed",
                  message: unmatchedOpMessage,
                  cause: opOut,
                }),
              ),
              `flow_ir.${ir.flowRef}.unmatched_op`,
            )
          }
          current = matched.to
          continue
        }

        if (stepKind.kind === "infer") {
          const inferNode = stepKind.node
          const prompt = yield* step.assemblePrompt(
            inferNode.tailNote === undefined ? {} : { extraTailNote: inferNode.tailNote },
          )
          const reply = yield* step.infer(
            prompt,
            inferNode.toolChoice === undefined ? {} : { toolChoice: inferNode.toolChoice },
          )
          lastReplyOpt = Option.some(reply)
          if (reply.text.length > 0) {
            lastText = reply.text
          }
          const inferSubject =
            reply.calls.length > 0
              ? { _tag: "HasToolCalls" as const, count: reply.calls.length, text: reply.text }
              : { _tag: "NoToolCalls" as const, count: 0, text: reply.text }
          const matched = inferNode.arms.find((arm) => matchesPatternIr(arm.pattern, inferSubject))
          if (matched === undefined) {
            return yield* step.effect(
              Effect.fail(
                new AgentEngineError({
                  reason: "ExecutionFailed",
                  message: `FlowIr state "${current}" matched no arm after infer`,
                }),
              ),
              `flow_ir.${ir.flowRef}.unmatched_infer`,
            )
          }
          current = matched.to
        }
      }

      return yield* step.finish("step-cap", lastText)
    },
  )

const isWildcardLeaf = (leaf: LeafPatternIr): boolean => leaf._tag === "Wildcard"

const isUnconditionalTagArm = (pattern: MatchPatternIr, expectedTag: string): boolean =>
  Match.valueTags(pattern, {
    WildcardPat: () => true,
    TagPat: ({ tag, fields }) => tag === expectedTag && Object.values(fields).every(isWildcardLeaf),
    LeafPat: () => false,
    StructPat: () => false,
  })

/**
 * Statically verify a `FlowIr`'s graph integrity and `InferNode` exhaustiveness (`HasToolCalls` + `NoToolCalls` or `_`),
 * returning all structural diagnostics with zero IO.
 *
 * @public
 */
export const verifyFlowIr = (
  ir: FlowIr,
  knownOpIds?: ReadonlySet<string>,
): ReadonlyArray<string> => {
  const problems: Array<string> = []
  if (!Object.hasOwn(ir.states, ir.entry)) {
    problems.push(`Flow "${ir.flowRef}" entry state "${ir.entry}" does not exist`)
  }
  for (const stateId of ir.stateOrder) {
    if (!Object.hasOwn(ir.states, stateId)) {
      problems.push(`Flow "${ir.flowRef}" stateOrder lists undefined state "${stateId}"`)
    }
  }
  for (const [stateId, node] of Object.entries(ir.states)) {
    const checkTarget = (target: string) => {
      if (!Object.hasOwn(ir.states, target)) {
        problems.push(`State "${stateId}" transitions to undefined state "${target}"`)
      }
    }
    Match.valueTags(node, {
      InferNode: (n) => {
        for (const arm of n.arms) checkTarget(arm.to)
        const coversTools = n.arms.some((a) => isUnconditionalTagArm(a.pattern, "HasToolCalls"))
        const coversNoTools = n.arms.some((a) => isUnconditionalTagArm(a.pattern, "NoToolCalls"))
        if (!coversTools || !coversNoTools) {
          problems.push(
            `InferNode "${stateId}" is non-exhaustive: must cover both HasToolCalls and NoToolCalls (or _) without numeric/filter guards`,
          )
        }
      },
      OpNode: (n) => {
        if (knownOpIds !== undefined && !knownOpIds.has(n.opRef)) {
          problems.push(`OpNode "${stateId}" references unknown operation "${n.opRef}"`)
        }
        for (const arm of n.arms) checkTarget(arm.to)
      },
      ExecuteToolsNode: (n) => checkTarget(n.to),
      DrainSteersNode: (n) => checkTarget(n.to),
      EmitViewNode: (n) => checkTarget(n.to),
      ReleaseNode: () => {},
      FinishNode: () => {},
    })
  }
  return problems
}

/**
 * Mint an organization or domain Agent SDK (`createAgentSdk({ namespace, capabilities, tools?, ops?, flows?, defaults?, enforced?, requiredFacets? })`).
 *
 * Separates overridable `defaults` from non-bypassable `enforced` (`SealedFloor`) governance policies, exposes unmapped
 * `cap` / `tools` / `ops` / `flows` catalogs (avoiding `TS2742` `.d.ts` leakage), checks `requiredFacets` at compile
 * time, and provides `bindIr(ir)` with static `CatalogUpperBoundReq` Effect `Layer` typing (`ADR 0054`).
 *
 * @public
 */
export const createAgentSdk = <
  const Namespace extends string,
  const Capabilities extends Readonly<Record<string, CapabilityDef<any, any, any, any, any>>> = Record<never, never>,
  const Tools extends Readonly<Record<string, DefinedFreerTool<string, any, any, any, any>>> = Record<never, never>,
  const Ops extends Readonly<Record<string, FlowOp<any, any, any, any>>> = Record<never, never>,
  const Flows extends Readonly<Record<string, FlowSpec<any, any, any>>> = Record<never, never>,
  const DefaultTools extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>> = readonly [],
  const DefaultCaps extends ReadonlyArray<AnyCapability> = readonly [],
  const EnforcedCaps extends ReadonlyArray<AnyCapability> = readonly [],
  const Required extends string = never,
  PromptYield = never,
  InferYield = never,
  ToolYield = never,
  CriticalApproval extends boolean = false,
>(config: {
  readonly namespace: Namespace
  readonly capabilities?: Capabilities
  readonly tools?: Tools
  readonly ops?: Ops
  readonly flows?: Flows
  readonly promptParts?: PromptPartSource
  readonly requiredFacets?: ReadonlyArray<Required>
  readonly defaults?: SdkDefaultsConfig<DefaultTools, DefaultCaps>
  readonly enforced?: EnforcedFloorConfig<EnforcedCaps, PromptYield, InferYield, ToolYield, CriticalApproval>
}): EnterpriseAgentSdk<
  Namespace,
  Capabilities,
  Tools,
  Ops,
  Flows,
  MergedDefaultTools<DefaultTools, DefaultCaps>,
  MergedDefaultFacets<DefaultCaps>,
  Required,
  MergedDefaultReq<DefaultTools, DefaultCaps>,
  EnforcedFloorReq<EnforcedCaps, PromptYield, InferYield, ToolYield, CriticalApproval>
> => {
  const checkedNs = Schema.decodeUnknownOption(SdkNamespaceId)(config.namespace)
  if (Option.isNone(checkedNs)) {
    return Result.getOrThrowWith(
      Result.fail(`createAgentSdk namespace must be a non-empty string (<= 120 chars)`),
      (msg) => new Error(msg),
    )
  }
  const brandedNs = checkedNs.value as SdkNamespaceId & Namespace

  if (config.promptParts !== undefined) {
    Result.getOrThrowWith(promptPartsProblem(config.promptParts.parts), (msg) => new Error(msg))
  }

  const capabilities = (config.capabilities ?? {}) as Capabilities
  const tools = (config.tools ?? {}) as Tools
  const ops = (config.ops ?? {}) as Ops
  const flows = (config.flows ?? {}) as Flows
  const requiredFacets = config.requiredFacets ?? []

  type DReq = MergedDefaultReq<DefaultTools, DefaultCaps>
  type EReq = EnforcedFloorReq<EnforcedCaps, PromptYield, InferYield, ToolYield, CriticalApproval>

  const defaultsSlice: Option.Option<BuilderDefaultsSlice<DReq>> =
    config.defaults === undefined
      ? Option.none()
      : (() => {
        const defaultCaps = config.defaults.capabilities ?? []
        const facets: Record<string, unknown> = {}
        for (const cap of defaultCaps) {
          facets[cap.id] = cap.meta
        }
        return Option.some({
          systemParts: config.defaults.system === undefined ? [] : [config.defaults.system],
          promptPartSources: config.defaults.promptParts === undefined ? [] : [config.defaults.promptParts],
          capabilities: defaultCaps,
          facets,
          observers: [],
          promptInterceptors: [],
          inferInterceptors: [],
          toolInterceptors: [],
        })
      })()

  const enforcedFloor: Option.Option<SealedFloorInternal<EReq>> =
    config.enforced === undefined
      ? Option.none()
      : (() => {
        const checkedPolicy = Schema.decodeUnknownOption(FloorPolicyId)(config.enforced.policyId)
        if (Option.isNone(checkedPolicy)) {
          return Result.getOrThrowWith(
            Result.fail(`createAgentSdk enforced.policyId must be a non-empty string`),
            (msg) => new Error(msg),
          )
        }
        const promptInterceptors: ReadonlyArray<PromptInterceptorEntry<any, EReq>> = (
          config.enforced.aroundPrompt ?? []
        ).map((entry) => ({
          label: Option.some(entry.label),
          run: entry.run as PromptInterceptorEntry<any, EReq>["run"],
        }))
        const inferInterceptors: ReadonlyArray<InferInterceptorEntry<any, EReq>> = (
          config.enforced.aroundInfer ?? []
        ).map((entry) => ({
          label: Option.some(entry.label),
          run: entry.run as InferInterceptorEntry<any, EReq>["run"],
        }))
        const toolInterceptors: ReadonlyArray<ToolInterceptorEntry<any, EReq>> = (
          config.enforced.aroundTool ?? []
        ).map((entry) => ({
          label: Option.some(entry.label),
          targetNames:
            entry.target === undefined
              ? Option.none()
              : Option.some(typeof entry.target === "string" ? [entry.target] : [...entry.target]),
          run: entry.run as ToolInterceptorEntry<any, EReq>["run"],
        }))

        return Option.some({
          policyId: checkedPolicy.value,
          hardMaxSteps: Option.fromNullishOr(config.enforced.hardMaxSteps),
          maxTurnSpendUsd: Option.fromNullishOr(config.enforced.maxTurnSpendUsd),
          criticalToolApproval: config.enforced.criticalToolApproval === true,
          untaggedToolRisk: Option.fromNullishOr(config.enforced.untaggedToolRisk),
          systemParts: config.enforced.system === undefined ? [] : [config.enforced.system],
          promptPartSources: config.enforced.promptParts === undefined ? [] : [config.enforced.promptParts],
          capabilities: config.enforced.capabilities ?? [],
          observers: [],
          promptInterceptors,
          inferInterceptors,
          toolInterceptors,
        })
      })()

  const enforcedPolicy: EnforcedBackendPolicy | undefined =
    config.enforced === undefined
      ? undefined
      : {
        sdkNamespace: brandedNs,
        policyId: config.enforced.policyId,
        ...(config.enforced.maxTurnSpendUsd === undefined ? {} : { maxTurnSpendUsd: config.enforced.maxTurnSpendUsd }),
        ...(config.enforced.tenantSpanAttribute === undefined
          ? {}
          : { tenantSpanAttribute: config.enforced.tenantSpanAttribute }),
      }

  const capById = new Map<string, CapabilityDef<any, any, any, any, any>>()
  for (const [alias, def] of Object.entries(capabilities)) {
    capById.set(def.id, def)
    capById.set(alias, def)
  }

  const toolById = new Map<string, DefinedFreerTool<string, any, any, any, any>>()
  for (const [alias, toolDef] of Object.entries(tools)) {
    toolById.set(toolDef.name, toolDef)
    toolById.set(alias, toolDef)
  }

  const opMap: Record<string, FlowOp<any, any, any, any>> = {}
  const knownOpIds = new Set<string>()
  for (const [alias, opDef] of Object.entries(ops)) {
    opMap[opDef.id] = opDef
    opMap[alias] = opDef
    knownOpIds.add(opDef.id)
    knownOpIds.add(alias)
  }

  const verifyIr = (ir: AgentIr): ReadonlyArray<string> => {
    const problems: Array<string> = []
    if (ir.sdkNamespace !== brandedNs) {
      problems.push(`AgentIr sdkNamespace "${ir.sdkNamespace}" does not match SDK "${brandedNs}"`)
    }
    const attachedIds = new Set<string>(
      Option.match(defaultsSlice, {
        onNone: () => [],
        onSome: (d) => d.capabilities.map((c) => String(c.id)),
      }),
    )
    for (const capNode of ir.capabilities) {
      const def = capById.get(capNode.capabilityRef)
      if (def === undefined) {
        problems.push(`Unknown capability "${capNode.capabilityRef}"`)
      } else {
        attachedIds.add(def.id)
      }
    }
    for (const reqId of requiredFacets) {
      if (!attachedIds.has(reqId)) {
        problems.push(`Missing required organization capability "${reqId}"`)
      }
    }
    for (const tRef of ir.toolRefs) {
      if (!toolById.has(tRef)) {
        problems.push(`Unknown tool "${tRef}"`)
      }
    }
    if (ir.prompts.partRefs.length > 0) {
      const knownPartIds = new Set((config.promptParts?.parts ?? []).map((p) => String(p.id)))
      for (const pRef of ir.prompts.partRefs) {
        if (!knownPartIds.has(pRef)) {
          problems.push(`Unknown prompt part "${pRef}"`)
        }
      }
    }
    problems.push(...verifyFlowIr(ir.flow, knownOpIds))
    return problems
  }

  const startAgent = (name: string) =>
    makeGovernedAgentBuilder<
      MergedDefaultTools<DefaultTools, DefaultCaps>,
      MergedDefaultFacets<DefaultCaps>,
      Required,
      Namespace,
      DReq,
      EReq
    >({
      name,
      sdkBrand: brandedNs,
      ...(config.defaults?.tools === undefined ? {} : { defaultTools: config.defaults.tools }),
      defaultsSlice,
      enforcedFloor,
    })

  const bindIr: EnterpriseAgentSdk<
    Namespace,
    Capabilities,
    Tools,
    Ops,
    Flows,
    MergedDefaultTools<DefaultTools, DefaultCaps>,
    MergedDefaultFacets<DefaultCaps>,
    Required,
    DReq,
    EReq
  >["bindIr"] = Effect.fn("enterprise_sdk.bind_ir")(function* (ir: AgentIr) {
    if (ir.sdkNamespace !== brandedNs) {
      return yield* Effect.fail(
        new OrgIrBindError({
          reason: "SdkMismatch",
          message: `Blueprint targets SDK "${ir.sdkNamespace}", expected "${brandedNs}"`,
          problems: [`Expected sdkNamespace "${brandedNs}", received "${ir.sdkNamespace}"`],
        }),
      )
    }

    const staticProblems = verifyIr(ir)
    if (staticProblems.length > 0) {
      const first = staticProblems[0]!
      const reason = first.startsWith("Unknown capability")
        ? ("UnknownCapability" as const)
        : first.startsWith("Missing required")
          ? ("MissingRequiredCapability" as const)
          : first.startsWith("Unknown tool")
            ? ("UnknownTool" as const)
            : first.startsWith("Unknown prompt part")
              ? ("UnknownPromptPart" as const)
              : first.includes("unknown operation")
                ? ("UnknownOp" as const)
                : first.includes("non-exhaustive")
                  ? ("NonExhaustiveMatch" as const)
                  : ("InvalidFlowGraph" as const)
      return yield* Effect.fail(
        new OrgIrBindError({
          reason,
          message: `AgentIr "${ir.agentName}" failed catalog verification: ${first}`,
          problems: staticProblems,
        }),
      )
    }

    const decodedCaps = yield* Effect.forEach(
      ir.capabilities,
      (entry) => {
        const def = capById.get(entry.capabilityRef)!
        return Effect.mapError(def.decode(entry.config), (cause) =>
          new OrgIrBindError({
            reason: "InvalidCapabilityConfig",
            message: `Capability "${entry.capabilityRef}" rejected config in AgentIr "${ir.agentName}"`,
            problems: [cause.message],
            cause,
          }))
      },
      { concurrency: 1 },
    )

    const resolvedTools = ir.toolRefs.map((ref) => toolById.get(ref)!)

    interface IrRuntimeBuilder {
      readonly system: (prompt: string) => IrRuntimeBuilder
      readonly promptParts: (parts: PromptPartSource) => IrRuntimeBuilder
      readonly tools: (list: ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>) => IrRuntimeBuilder
      readonly with: (...caps: ReadonlyArray<AnyCapability>) => IrRuntimeBuilder
      readonly loop: (topo: LoopTopology<any, any>) => unknown
    }

    let builder: IrRuntimeBuilder = makeGovernedAgentBuilder({
      name: ir.agentName,
      sdkBrand: brandedNs,
      ...(config.defaults?.tools === undefined ? {} : { defaultTools: config.defaults.tools }),
      defaultsSlice,
      enforcedFloor,
    })
    if (ir.prompts.system !== undefined) {
      builder = builder.system(ir.prompts.system)
    }
    if (config.promptParts !== undefined && ir.prompts.partRefs.length > 0) {
      const selectedSet = new Set<string>(ir.prompts.partRefs)
      const selectedParts = config.promptParts.parts.filter((p) => selectedSet.has(p.id))
      if (selectedParts.length > 0) {
        builder = builder.promptParts({
          ...config.promptParts,
          parts: selectedParts,
        })
      }
    }
    if (resolvedTools.length > 0) {
      builder = builder.tools(resolvedTools)
    }
    if (decodedCaps.length > 0) {
      builder = builder.with(...decodedCaps)
    }

    const topology = lowerFlowIr(ir.flow, opMap)
    const sealed = builder.loop(topology)
    return sealed as FacetedAgentSpec<
      Record<string, import("effect/ai").Tool.Any>,
      Record<string, unknown>,
      DReq | EReq | CatalogUpperBoundReq<Capabilities, Tools, Ops>,
      Readonly<Record<string, unknown>>,
      string,
      Namespace
    >
  })

  return {
    namespace: brandedNs,
    cap: capabilities,
    tools,
    ops,
    flows,
    requiredFacets,
    enforcedPolicy,
    agent: startAgent,
    verifyIr,
    bindIr,
  }
}
