import { Schema } from "effect"
import type { Effect } from "effect"
import type { Tool } from "effect/ai"
import type {
  DefinedFreerTool,
  FreerOp,
  FreerPortOps,
  FreerReqCarrier,
  FreerToolsMap,
  FreerToolsReq,
  ReqOfGenerator,
  RunEffectPacket,
} from "./freer.entity.js"
import type { PromptPartSource } from "./prompt-part.entity.js"
import type {
  AgentFreerSkillSource,
  InspectedCapabilityInfo,
} from "./engine.entity.js"
import type {
  AgentLifecycleEventName,
  AgentLifecycleEvents,
  AgentObserverEntry,
  AgentSetupInput,
  ForbidCurrentTurn,
  InferInterceptorEntry,
  InferMiddlewareContext,
  PromptInterceptorEntry,
  PromptMiddlewareContext,
  PromptTicket,
  StepInferReply,
  StepInferRequest,
  StepToolOutcome,
  ToolInterceptorEntry,
  ToolMiddlewareContext,
} from "./step-algebra.entity.js"

/**
 * Branded identifier of a shareable Tier-1 `Capability` facet (for example `"acme.pci-audit"` or `"pedagogy.tiers"`).
 *
 * @public
 */
export const CapabilityId = Schema.Trimmed.check(
  Schema.isPattern(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/),
  Schema.isMaxLength(80),
).pipe(Schema.brand("CapabilityId"))
export type CapabilityId = typeof CapabilityId.Type

/**
 * Why decoding a capability configuration from an external blueprint (`.eflow` or JSON `AgentIr`) failed.
 *
 * @public
 */
export const CapabilityDecodeErrorReason = Schema.Literals([
  "UnknownCapability",
  "InvalidConfig",
])
export type CapabilityDecodeErrorReason = typeof CapabilityDecodeErrorReason.Type

/**
 * Typed failure raised when decoding an external capability node against a `CapabilityDef` or `EnterpriseAgentSdk`.
 *
 * @public
 */
export class CapabilityDecodeError extends Schema.TaggedError<CapabilityDecodeError>()(
  "CapabilityDecodeError",
  {
    reason: CapabilityDecodeErrorReason,
    target: Schema.String,
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

/**
 * Unique type brand identifying a Tier-1 `Capability` value.
 *
 * @public
 */
export declare const CapabilityTypeId: unique symbol

/**
 * Flatten an intersection of tool-map types into a single `Record<string, Tool.Any>` signature for `.d.ts` emit.
 *
 * @public
 */
export type SimplifyTools<T> = {
  readonly [K in keyof T & string]: T[K] extends Tool.Any ? T[K] : Tool.Any
}

/**
 * Flatten an intersection of record types into a single clean object signature for `.d.ts` declaration emit.
 *
 * @public
 */
export type SimplifyRecord<T> = { readonly [K in keyof T]: T[K] } & {}

/**
 * Compile-time disjointness check refusing duplicate literal tool names across `.tools(...)` and `.with(...capabilities)`.
 * When either tool map has an open `string` index signature (dynamic arrays or `AnyCapability`), static disjointness
 * defers to runtime assembly.
 *
 * @public
 */
export type DisjointTools<
  Existing extends Record<string, Tool.Any>,
  Added extends Record<string, Tool.Any>,
> = string extends keyof Existing
  ? unknown
  : string extends keyof Added
    ? unknown
    : [Extract<keyof Existing & string, keyof Added & string>] extends [never]
      ? unknown
      : `Duplicate tool "${Extract<keyof Existing & string, keyof Added & string>}" is already registered on this agent`

/**
 * Compile-time governance check verifying that every capability ID in `Required` has been attached to `Facets` before
 * sealing an agent with `.use(...)` or `.loop(...)`.
 *
 * @public
 */
export type RequireFacets<Facets, Required extends string> =
  string extends keyof Facets
    ? unknown
    : [Exclude<Required, keyof Facets & string>] extends [never]
      ? unknown
      : `Cannot seal agent: missing required organization capability "${Exclude<Required, keyof Facets & string>}"`

/**
 * Isolated per-turn capability bindings materialized during `AgentSpec.instantiate`: runs the capability's own
 * `setup` into a dedicated turn-local `Ref<CapState>` so sibling capabilities and the host agent never collide on
 * `State`.
 *
 * @public
 */
export interface BoundCapabilityInterceptors<out Req = never> {
  readonly promptInterceptors: ReadonlyArray<PromptInterceptorEntry<any, Req>>
  readonly inferInterceptors: ReadonlyArray<InferInterceptorEntry<any, Req>>
  readonly toolInterceptors: ReadonlyArray<ToolInterceptorEntry<any, Req>>
}

/**
 * Pure, portable Tier-1 capability specification facet (`defineCapability`).
 *
 * Carries static `meta: Meta` (for zero-IO `inspectAgent`, CI governance gates, and `.eflow` blueprints), cache-stable
 * `system` rules, progressive `promptParts`, portable `defineTool` tools or `freerSkills`, isolated per-turn `CapState`,
 * Kleisli `.around*` interceptors, and fault-isolated `.on` observers — while holding **zero** runtime `Layer`
 * instances and tracking every required Effect service covariantly in `Req`.
 *
 * @public
 */
export interface Capability<
  out Id extends string = string,
  out Meta = unknown,
  Tools extends Record<string, Tool.Any> = Record<never, never>,
  out Req = never,
> extends FreerReqCarrier<Req> {
  readonly _tag: "Capability"
  readonly [CapabilityTypeId]: typeof CapabilityTypeId
  readonly id: CapabilityId & Id
  readonly description: string
  readonly meta: Meta
  readonly system?: string
  readonly promptParts?: PromptPartSource
  readonly tools?: ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>
  readonly skills?: AgentFreerSkillSource<Record<string, Tool.Any>, Req>
  readonly observers?: ReadonlyArray<AgentObserverEntry<Req>>
  readonly interceptorLabels: {
    readonly prompt: ReadonlyArray<string>
    readonly infer: ReadonlyArray<string>
    readonly tool: ReadonlyArray<string>
  }
  readonly instantiateInterceptors: (
    setupInput: AgentSetupInput,
  ) => Effect.Effect<BoundCapabilityInterceptors<never>, unknown, Req>
  readonly toInspectionInfo: () => InspectedCapabilityInfo
  readonly toolsPhantom?: (_: Tools) => void
}

/**
 * Variance-erased capability constraint accepted by `.with(...capabilities)` and `withCap(capability)`.
 *
 * @public
 */
export type AnyCapability = Capability<string, unknown, any, any>

/**
 * Schema-backed capability definition produced by `defineCapability(...)`.
 *
 * Directly callable in TypeScript (`pciAudit({ blockPan: true })`) while carrying `.id`, `.description`, `.schema`, and
 * effectful `.decode(raw)` for `createAgentSdk` catalogs, `.eflow` compilers, and Studio blueprints.
 *
 * @public
 */
export interface CapabilityDef<
  Id extends string,
  ConfigSchema extends Schema.Top,
  Meta,
  Tools extends Record<string, Tool.Any> = Record<never, never>,
  out Req = never,
> {
  (config: ConfigSchema["Type"]): Capability<Id, Meta, Tools, Req>
  readonly id: CapabilityId & Id
  readonly description: string
  readonly schema: ConfigSchema
  readonly decode: (
    raw: unknown,
  ) => Effect.Effect<Capability<Id, Meta, Tools, Req>, CapabilityDecodeError, ConfigSchema["DecodingServices"]>
}

/**
 * Observer registration entry inside `defineCapability({ build })`.
 *
 * @public
 */
export interface CapabilityObserverSpec<
  K extends AgentLifecycleEventName = AgentLifecycleEventName,
  ObsE = unknown,
  ObsR = never,
> {
  readonly event: K
  readonly handle: (
    payload: AgentLifecycleEvents[K],
  ) => (void | Effect.Effect<void, ObsE, ObsR>) & ForbidCurrentTurn<ObsR>
}

/**
 * Targeted or global tool interceptor registration inside `defineCapability({ build })`.
 *
 * @public
 */
export interface CapabilityToolInterceptorSpec<CapState, ToolYield = never> {
  readonly label?: string
  readonly target?: string | ReadonlyArray<string>
  readonly run: (
    call: { readonly id: string; readonly name: string; readonly params: unknown },
    next: (
      call?: { readonly id: string; readonly name: string; readonly params: unknown },
    ) => FreerOp<RunEffectPacket<never>, StepToolOutcome>,
    ctx: ToolMiddlewareContext<CapState>,
  ) => Generator<ToolYield, StepToolOutcome, unknown>
}

/**
 * Declarative specification returned by `defineCapability({ id, description, schema, build })`'s `build(config)`
 * callback.
 *
 * @public
 */
export interface CapabilityBuildResult<
  Meta,
  List extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>> = readonly [],
  CapState = void,
  SetupYield = never,
  PromptYield = never,
  InferYield = never,
  ToolYield = never,
  ObsR = never,
> {
  readonly meta: Meta
  readonly system?: string
  readonly promptParts?: PromptPartSource
  readonly tools?: List
  readonly setup?: (
    input: AgentSetupInput,
    ctx: FreerPortOps,
  ) => Generator<SetupYield, CapState, unknown>
  readonly aroundPrompt?:
    | ((
      prompt: PromptTicket,
      next: (prompt?: PromptTicket) => FreerOp<RunEffectPacket<never>, PromptTicket>,
      ctx: PromptMiddlewareContext<CapState>,
    ) => Generator<PromptYield, PromptTicket, unknown>)
    | ReadonlyArray<{
      readonly label?: string
      readonly run: (
        prompt: PromptTicket,
        next: (prompt?: PromptTicket) => FreerOp<RunEffectPacket<never>, PromptTicket>,
        ctx: PromptMiddlewareContext<CapState>,
      ) => Generator<PromptYield, PromptTicket, unknown>
    }>
  readonly aroundInfer?:
    | ((
      request: StepInferRequest,
      next: (request?: StepInferRequest) => FreerOp<RunEffectPacket<never>, StepInferReply>,
      ctx: InferMiddlewareContext<CapState>,
    ) => Generator<InferYield, StepInferReply, unknown>)
    | ReadonlyArray<{
      readonly label?: string
      readonly run: (
        request: StepInferRequest,
        next: (request?: StepInferRequest) => FreerOp<RunEffectPacket<never>, StepInferReply>,
        ctx: InferMiddlewareContext<CapState>,
      ) => Generator<InferYield, StepInferReply, unknown>
    }>
  readonly aroundTool?:
    | ((
      call: { readonly id: string; readonly name: string; readonly params: unknown },
      next: (
        call?: { readonly id: string; readonly name: string; readonly params: unknown },
      ) => FreerOp<RunEffectPacket<never>, StepToolOutcome>,
      ctx: ToolMiddlewareContext<CapState>,
    ) => Generator<ToolYield, StepToolOutcome, unknown>)
    | ReadonlyArray<CapabilityToolInterceptorSpec<CapState, ToolYield>>
  readonly on?: ReadonlyArray<CapabilityObserverSpec<any, any, ObsR>>
}

/**
 * Compute the combined `Req` union required by a `CapabilityBuildResult`.
 *
 * @public
 */
export type CapabilityBuildReq<
  List extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>,
  CapState,
  SetupYield,
  PromptYield,
  InferYield,
  ToolYield,
  ObsR,
> =
  | FreerToolsReq<List>
  | ReqOfGenerator<Generator<SetupYield, CapState, unknown>>
  | ReqOfGenerator<Generator<PromptYield, PromptTicket, unknown>>
  | ReqOfGenerator<Generator<InferYield, StepInferReply, unknown>>
  | ReqOfGenerator<Generator<ToolYield, StepToolOutcome, unknown>>
  | ObsR

/**
 * Convert a union `U` into an intersection (used to merge disjoint `Facets` and `Tools` records from capability tuples).
 *
 * @public
 */
export type UnionToIntersection<U> =
  (U extends unknown ? (k: U) => void : never) extends (k: infer I) => void ? I : never

/**
 * Extract the merged `{ readonly [Id]: Meta }` facets record from a tuple of `Capability` values.
 *
 * @public
 */
export type FacetsOfTuple<Caps extends ReadonlyArray<AnyCapability>> = [Caps[number]] extends [never]
  ? Record<never, never>
  : SimplifyRecord<
      UnionToIntersection<
        Caps[number] extends infer C
          ? C extends Capability<infer Id, infer Meta, any, any>
            ? { readonly [K in Id]: Meta }
            : Record<never, never>
          : Record<never, never>
      >
    >

/**
 * Extract the merged Effect AI `Tools` map from a tuple of `Capability` values.
 *
 * @public
 */
export type ToolsOfTuple<Caps extends ReadonlyArray<AnyCapability>> = [Caps[number]] extends [never]
  ? Record<never, never>
  : SimplifyTools<
      UnionToIntersection<
        Caps[number] extends infer C
          ? C extends Capability<any, any, infer T, any>
            ? T
            : Record<never, never>
          : Record<never, never>
      >
    >

/**
 * Extract the union of Effect services `Req` required across a tuple of `Capability` values.
 *
 * @public
 */
export type ReqOfTuple<Caps extends ReadonlyArray<AnyCapability>> =
  Caps[number] extends infer C
    ? C extends Capability<any, any, any, infer R>
      ? R
      : never
    : never
