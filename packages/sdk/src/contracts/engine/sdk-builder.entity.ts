import { Schema } from "effect"
import type { Effect } from "effect"
import type { Tool } from "effect/ai"
import type { Approval } from "../approval/approval.port.js"
import { ViewId } from "../render/render.entity.js"
import type { ToolRiskLevel } from "../turn/tool-risk.entity.js"
import { CapabilityId } from "./capability.entity.js"
import type {
  AnyCapability,
  CapabilityDef,
  FacetsOfTuple,
  ReqOfTuple,
  SimplifyRecord,
  SimplifyTools,
  ToolsOfTuple,
} from "./capability.entity.js"
import { AgentOutcome } from "./engine.entity.js"
import { FlowId, FlowOpId, PatternLiteral, StageId } from "./flow.entity.js"
import type { FlowOp, FlowSpec } from "./flow.entity.js"
import type {
  DefinedFreerTool,
  FreerOp,
  FreerToolsMap,
  FreerToolsReq,
  ReqOfGenerator,
  RunEffectPacket,
} from "./freer.entity.js"
import { PromptPartId } from "./prompt-part.entity.js"
import type { PromptPartSource } from "./prompt-part.entity.js"
import type {
  FacetedAgentSpec,
  InferMiddlewareContext,
  InspectedGraphEdge,
  PromptMiddlewareContext,
  PromptTicket,
  StepInferReply,
  StepInferRequest,
  StepToolOutcome,
  ToolMiddlewareContext,
  UninitializedAgentBuilder,
} from "./step-algebra.entity.js"

const Identifier = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(120))

/**
 * Branded identifier of an organization or product SDK namespace (`"@acme/agent-sdk"`).
 *
 * @public
 */
export const SdkNamespaceId = Identifier.pipe(Schema.brand("SdkNamespaceId"))
export type SdkNamespaceId = typeof SdkNamespaceId.Type

/**
 * Branded identifier of a serialized `AgentIr` blueprint (`"claims_triage"`).
 *
 * @public
 */
export const AgentIrId = Identifier.pipe(Schema.brand("AgentIrId"))
export type AgentIrId = typeof AgentIrId.Type

/**
 * Branded identifier referencing a registered tool inside an `EnterpriseAgentSdk` catalog (`"billing.issueRefund"`).
 *
 * @public
 */
export const ToolRefId = Identifier.pipe(Schema.brand("ToolRefId"))
export type ToolRefId = typeof ToolRefId.Type

/**
 * Branded governance policy identifier on a non-bypassable enterprise `SealedFloor` (`"acme-soc2-2027.1"`).
 *
 * @public
 */
export const FloorPolicyId = Identifier.pipe(Schema.brand("FloorPolicyId"))
export type FloorPolicyId = typeof FloorPolicyId.Type

/**
 * Leaf structural pattern inside `MatchPatternIr` (`_`, finite literal union, numeric comparison, or range).
 *
 * @public
 */
export const LeafPatternIr = Schema.Union([
  Schema.TaggedStruct("Wildcard", {}),
  Schema.TaggedStruct("LiteralSet", {
    values: Schema.Array(PatternLiteral).check(Schema.isMinLength(1)),
  }),
  Schema.TaggedStruct("NumberCmp", {
    op: Schema.Literals([">=", ">", "<=", "<"]),
    bound: Schema.Finite,
  }),
  Schema.TaggedStruct("NumberRange", {
    min: Schema.Finite,
    max: Schema.Finite,
  }),
]).pipe(Schema.toTaggedUnion("_tag"))
export type LeafPatternIr = typeof LeafPatternIr.Type

/**
 * Pure finite structural pattern IR shared across TypeScript `P.*` matchers, `.eflow` files, and Studio statecharts.
 *
 * @public
 */
export const MatchPatternIr = Schema.Union([
  Schema.TaggedStruct("WildcardPat", {}),
  Schema.TaggedStruct("LeafPat", { leaf: LeafPatternIr }),
  Schema.TaggedStruct("StructPat", {
    fields: Schema.Record(Identifier, LeafPatternIr),
  }),
  Schema.TaggedStruct("TagPat", {
    tag: Identifier,
    fields: Schema.Record(Identifier, LeafPatternIr),
  }),
]).pipe(Schema.toTaggedUnion("_tag"))
export type MatchPatternIr = typeof MatchPatternIr.Type

/**
 * One ordered transition arm (`pattern -> to`) in a `FlowNodeIr`.
 *
 * @public
 */
export const MatchArmIr = Schema.Struct({
  pattern: MatchPatternIr,
  to: StageId,
})
export type MatchArmIr = typeof MatchArmIr.Type

/**
 * Pure literal or turn-slot reference passed to an `OpNode` in `FlowIr`.
 *
 * @public
 */
export const ValueSourceIr = Schema.Union([
  Schema.TaggedStruct("Lit", { value: PatternLiteral }),
  Schema.TaggedStruct("Ref", { path: Schema.Array(Identifier).check(Schema.isMinLength(1)) }),
]).pipe(Schema.toTaggedUnion("_tag"))
export type ValueSourceIr = typeof ValueSourceIr.Type

/**
 * Finite statechart node in `FlowIr` (zero arbitrary expressions, zero Turing-complete loops, 100% decidable).
 *
 * @public
 */
export const FlowNodeIr = Schema.Union([
  Schema.TaggedStruct("InferNode", {
    toolChoice: Schema.optionalKey(Schema.Literals(["auto", "none"])),
    tailNote: Schema.optionalKey(Schema.String),
    arms: Schema.Array(MatchArmIr).check(Schema.isMinLength(1)),
  }),
  Schema.TaggedStruct("ExecuteToolsNode", {
    concurrency: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
    only: Schema.optionalKey(Schema.Array(Identifier)),
    to: StageId,
  }),
  Schema.TaggedStruct("DrainSteersNode", {
    to: StageId,
  }),
  Schema.TaggedStruct("OpNode", {
    opRef: FlowOpId,
    inputs: Schema.Record(Identifier, ValueSourceIr),
    saveAs: Schema.optionalKey(Identifier),
    arms: Schema.Array(MatchArmIr).check(Schema.isMinLength(1)),
  }),
  Schema.TaggedStruct("EmitViewNode", {
    viewRef: ViewId,
    title: Schema.String,
    to: StageId,
  }),
  Schema.TaggedStruct("ReleaseNode", {
    reason: Schema.String,
  }),
  Schema.TaggedStruct("FinishNode", {
    outcome: AgentOutcome,
  }),
]).pipe(Schema.toTaggedUnion("_tag"))
export type FlowNodeIr = typeof FlowNodeIr.Type

/**
 * Canonical Effect `Schema`-validated `FlowIr`: shared intermediate representation between TypeScript `flow()`,
 * `.eflow` custom-language files, and browser Studio statechart editors.
 *
 * @public
 */
export const FlowIr = Schema.Struct({
  flowRef: FlowId,
  entry: StageId,
  maxSteps: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 256 })),
  stateOrder: Schema.Array(StageId).check(Schema.isMinLength(1)),
  states: Schema.Record(StageId, FlowNodeIr),
}).check(
  Schema.makeFilter((f) =>
    Object.hasOwn(f.states, f.entry) ? true : `FlowIr entry "${f.entry}" does not exist in states`),
)
export type FlowIr = typeof FlowIr.Type

/**
 * Canonical Effect `Schema`-validated `AgentIr`: serializable agent & flow blueprint bound at build time via `.gen.ts`
 * or hot-bound at runtime via `enterpriseSdk.bindIr(ir)`.
 *
 * @public
 */
export const AgentIr = Schema.Struct({
  format: Schema.Literal(1),
  sdkNamespace: SdkNamespaceId,
  sdkVersion: Schema.optionalKey(Schema.String),
  agentName: AgentIrId,
  doc: Schema.optionalKey(Schema.String),
  prompts: Schema.Struct({
    system: Schema.optionalKey(Schema.String),
    partRefs: Schema.Array(PromptPartId),
  }),
  capabilities: Schema.Array(
    Schema.Struct({
      capabilityRef: CapabilityId,
      config: Schema.JsonObject,
    }),
  ),
  toolRefs: Schema.Array(ToolRefId),
  flow: FlowIr,
})
export type AgentIr = typeof AgentIr.Type

/**
 * Why `verifyAgentIr` or `enterpriseSdk.bindIr(ir)` rejected an external `AgentIr` blueprint.
 *
 * @public
 */
export const OrgIrBindErrorReason = Schema.Literals([
  "SdkMismatch",
  "UnknownCapability",
  "InvalidCapabilityConfig",
  "MissingRequiredCapability",
  "UnknownTool",
  "UnknownPromptPart",
  "UnknownOp",
  "InvalidFlowGraph",
  "NonExhaustiveMatch",
])
export type OrgIrBindErrorReason = typeof OrgIrBindErrorReason.Type

/**
 * Typed error raised when validating or binding an `AgentIr` blueprint against an `EnterpriseAgentSdk` catalog.
 *
 * @public
 */
export class OrgIrBindError extends Schema.TaggedError<OrgIrBindError>()("OrgIrBindError", {
  reason: OrgIrBindErrorReason,
  message: Schema.String,
  problems: Schema.Array(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/**
 * Visual statechart projection derived deterministically from `FlowIr` (`projectStatechart(ir)`).
 *
 * @public
 */
export interface StatechartProjection {
  readonly flowId: FlowId
  readonly entry: StageId
  readonly maxSteps: number
  readonly nodes: ReadonlyArray<{
    readonly id: StageId
    readonly kind: FlowNodeIr["_tag"]
    readonly label: string
  }>
  readonly edges: ReadonlyArray<InspectedGraphEdge>
  readonly mermaid: string
}

/**
 * Non-bypassable enterprise governance floor (`createAgentSdk({ enforced })`).
 *
 * Stored in a disjoint `SealedFloor` ring outside `BuilderInternalState`:
 * - Cannot be cleared by `.replaceDefaults()`, app `.around*` interceptors, or dynamic `AgentIr` / `.eflow` blueprints;
 * - Wraps **outermost** (`enforced(app(defaults(handler)))`), running first on inbound requests and last on outbound replies;
 * - Pairs with `withEnforcedStepBackend(enforced)(innerBackend)` at the `Layer` edge to enforce per-turn `ModelSpend`
 *   ceilings (`makeScopedModelSpend`) and hashed OTLP tenant attribution tags.
 *
 * @public
 */
export interface EnforcedFloorConfig<
  EnforcedCaps extends ReadonlyArray<AnyCapability> = readonly [],
  PromptYield = never,
  InferYield = never,
  ToolYield = never,
  CriticalApproval extends boolean = false,
> {
  readonly policyId: string
  readonly hardMaxSteps?: number
  readonly maxTurnSpendUsd?: number
  readonly tenantSpanAttribute?: string
  readonly criticalToolApproval?: CriticalApproval
  readonly untaggedToolRisk?: ToolRiskLevel
  readonly system?: string
  readonly promptParts?: PromptPartSource
  readonly capabilities?: EnforcedCaps
  readonly aroundPrompt?: ReadonlyArray<{
    readonly label: string
    readonly run: (
      prompt: PromptTicket,
      next: (prompt?: PromptTicket) => FreerOp<RunEffectPacket<never>, PromptTicket>,
      ctx: PromptMiddlewareContext<void>,
    ) => Generator<PromptYield, PromptTicket, unknown>
  }>
  readonly aroundInfer?: ReadonlyArray<{
    readonly label: string
    readonly run: (
      request: StepInferRequest,
      next: (request?: StepInferRequest) => FreerOp<RunEffectPacket<never>, StepInferReply>,
      ctx: InferMiddlewareContext<void>,
    ) => Generator<InferYield, StepInferReply, unknown>
  }>
  readonly aroundTool?: ReadonlyArray<{
    readonly label: string
    readonly target?: string | ReadonlyArray<string>
    readonly run: (
      call: { readonly id: string; readonly name: string; readonly params: unknown },
      next: (
        call?: { readonly id: string; readonly name: string; readonly params: unknown },
      ) => FreerOp<RunEffectPacket<never>, StepToolOutcome>,
      ctx: ToolMiddlewareContext<void>,
    ) => Generator<ToolYield, StepToolOutcome, unknown>
  }>
}

/**
 * Compute the union of Effect services required by an `EnforcedFloorConfig`.
 *
 * @public
 */
export type EnforcedFloorReq<
  EnforcedCaps extends ReadonlyArray<AnyCapability>,
  PromptYield,
  InferYield,
  ToolYield,
  CriticalApproval extends boolean,
> =
  | ReqOfTuple<EnforcedCaps>
  | ReqOfGenerator<Generator<PromptYield, PromptTicket, unknown>>
  | ReqOfGenerator<Generator<InferYield, StepInferReply, unknown>>
  | ReqOfGenerator<Generator<ToolYield, StepToolOutcome, unknown>>
  | (CriticalApproval extends true ? Approval : never)

/**
 * Overridable baseline defaults configured on `createAgentSdk({ defaults })` (replaceable per agent via
 * `.replaceDefaults()`).
 *
 * @public
 */
export interface SdkDefaultsConfig<
  DefaultTools extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>> = readonly [],
  DefaultCaps extends ReadonlyArray<AnyCapability> = readonly [],
> {
  readonly system?: string
  readonly promptParts?: PromptPartSource
  readonly tools?: DefaultTools
  readonly capabilities?: DefaultCaps
}

/**
 * Static upper bound of every Effect service `R` required across an `EnterpriseAgentSdk`'s registered `capabilities`,
 * `tools`, and `ops` catalogs.
 *
 * Enables `enterpriseSdk.bindIr(ir)` to hot-bind dynamic Studio or database-stored `AgentIr` blueprints at runtime with
 * **zero `unknown` in `R`** (`ADR 0036` + `ADR 0054`): once the host server provides `Layer<SdkCatalogReq>`, TypeScript
 * guarantees at compile time that every valid blueprint in the organization catalog can execute!
 *
 * @public
 */
export type CatalogUpperBoundReq<
  Capabilities extends Readonly<Record<string, CapabilityDef<any, any, any, any, any>>>,
  Tools extends Readonly<Record<string, DefinedFreerTool<string, any, any, any, any>>>,
  Ops extends Readonly<Record<string, FlowOp<any, any, any, any>>>,
> =
  | {
    [K in keyof Capabilities]: Capabilities[K] extends CapabilityDef<any, any, any, any, infer R>
      ? R | Capabilities[K]["schema"]["DecodingServices"]
      : never
  }[keyof Capabilities]
  | {
    [K in keyof Tools]: Tools[K] extends DefinedFreerTool<string, any, any, any, infer R> ? R : never
  }[keyof Tools]
  | {
    [K in keyof Ops]: Ops[K] extends FlowOp<any, any, any, infer R> ? R : never
  }[keyof Ops]

/**
 * Runtime governance policy parameters consumed by `withEnforcedStepBackend(policy)(innerBackend)`.
 *
 * @public
 */
export interface EnforcedBackendPolicy {
  readonly sdkNamespace: string
  readonly policyId: string
  readonly maxTurnSpendUsd?: number
  readonly tenantSpanAttribute?: string
}

/**
 * Organization or domain Agent SDK minted by `createAgentSdk(...)` (`ADR 0054`).
 *
 * Provides:
 * - Unmapped `cap`, `tools`, `ops`, `flows`, and `promptParts` catalogs (preserving 100% JSDoc, Go-To-Definition, and
 *   generic inference without polluting `AgentBuilder` or `.d.ts` files with `Vocab` parameters);
 * - `sdk.agent(name)` pre-seeded with overridable `defaults`, non-bypassable `enforced` (`SealedFloor`), and
 *   compile-time `RequiredFacets` checks;
 * - `sdk.verifyIr(ir)` and `sdk.bindIr(ir)` for Studio visual canvases, `.eflow` custom-language blueprints, and
 *   multi-tenant database playbooks with static `CatalogUpperBoundReq` Effect `Layer` safety.
 *
 * @public
 */
export interface EnterpriseAgentSdk<
  Namespace extends string,
  Capabilities extends Readonly<Record<string, CapabilityDef<any, any, any, any, any>>>,
  Tools extends Readonly<Record<string, DefinedFreerTool<string, any, any, any, any>>>,
  Ops extends Readonly<Record<string, FlowOp<any, any, any, any>>>,
  Flows extends Readonly<Record<string, FlowSpec<any, any, any>>>,
  DefaultToolsMap extends Record<string, Tool.Any> = Record<never, never>,
  DefaultFacets extends Readonly<Record<string, unknown>> = Record<never, never>,
  RequiredFacets extends string = never,
  out DefaultReq = never,
  out EnforcedReq = never,
> {
  readonly namespace: SdkNamespaceId & Namespace
  readonly cap: Capabilities
  readonly tools: Tools
  readonly ops: Ops
  readonly flows: Flows
  readonly requiredFacets: ReadonlyArray<RequiredFacets>
  readonly enforcedPolicy: EnforcedBackendPolicy | undefined

  /** Start a `Vocab`-free agent builder pre-seeded with org `defaults`, `enforced` floor, and `RequiredFacets`. */
  readonly agent: (
    name: string,
  ) => UninitializedAgentBuilder<
    DefaultToolsMap,
    DefaultFacets,
    RequiredFacets,
    Namespace,
    DefaultReq,
    EnforcedReq
  >

  /** Statically validate an `AgentIr` blueprint against this SDK's registered catalog and required capabilities. */
  readonly verifyIr: (ir: AgentIr) => ReadonlyArray<string>

  /**
   * Bind a validated `AgentIr` blueprint (from `.eflow`, Studio, or Postgres) into an executable `FacetedAgentSpec`
   * whose Effect `R` is statically bounded by `DefaultReq | EnforcedReq | CatalogUpperBoundReq<...>` (zero `unknown`!).
   */
  readonly bindIr: (
    ir: AgentIr,
  ) => Effect.Effect<
    FacetedAgentSpec<
      Record<string, Tool.Any>,
      Record<string, unknown>,
      DefaultReq | EnforcedReq | CatalogUpperBoundReq<Capabilities, Tools, Ops>,
      Readonly<Record<string, unknown>>,
      string,
      Namespace
    >,
    OrgIrBindError,
    Capabilities[keyof Capabilities]["schema"]["DecodingServices"]
  >
}

/** @public */
export type MergedDefaultTools<
  DefaultTools extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>,
  DefaultCaps extends ReadonlyArray<AnyCapability>,
> = SimplifyTools<FreerToolsMap<DefaultTools> & ToolsOfTuple<DefaultCaps>>

/** @public */
export type MergedDefaultFacets<DefaultCaps extends ReadonlyArray<AnyCapability>> = SimplifyRecord<
  FacetsOfTuple<DefaultCaps>
>

/** @public */
export type MergedDefaultReq<
  DefaultTools extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>,
  DefaultCaps extends ReadonlyArray<AnyCapability>,
> = FreerToolsReq<DefaultTools> | ReqOfTuple<DefaultCaps>
