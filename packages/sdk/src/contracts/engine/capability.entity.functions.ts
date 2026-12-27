import { Context, Effect, Function, Option, Predicate, Ref, Result, Schema } from "effect"
import type { Tool } from "effect/ai"
import { AgentEngineError } from "./engine.entity.js"
import type { InspectedCapabilityInfo } from "./engine.entity.js"
import { applyStatePacket, freerPortOps } from "./freer.entity.functions.js"
import type { DefinedFreerTool, RunEffectPacket, StateOpPacket } from "./freer.entity.js"
import {
  CapabilityDecodeError,
  CapabilityId,
} from "./capability.entity.js"
import type {
  AnyCapability,
  BoundCapabilityInterceptors,
  Capability,
  CapabilityBuildReq,
  CapabilityBuildResult,
  CapabilityDef,
  CapabilityTypeId,
  DisjointTools,
  FacetsOfTuple,
  ReqOfTuple,
  SimplifyRecord,
  SimplifyTools,
  ToolsOfTuple,
} from "./capability.entity.js"
import type {
  AgentObserverEntry,
  AgentSetupInput,
  FacetedAgentSpec,
  InferInterceptorEntry,
  InitializedAgentBuilder,
  MiddlewarePacket,
  PromptInterceptorEntry,
  ToolInterceptorEntry,
} from "./step-algebra.entity.js"

const CapabilityBrandSymbol: typeof CapabilityTypeId = Symbol.for(
  "@xandreed/sdk/Capability",
) as typeof CapabilityTypeId

const isStatePacket = <S>(value: unknown): value is StateOpPacket<S> =>
  Predicate.isTagged(value, "StateOp") && Predicate.hasProperty(value, "apply")

const isRunEffectPacket = (value: unknown): value is RunEffectPacket<never> =>
  Predicate.isTagged(value, "RunEffect") && Predicate.hasProperty(value, "run")

const runCapabilitySetup = Effect.fnUntraced(function* <CapState, CapReq>(
  setupFn: ((input: AgentSetupInput, ctx: typeof freerPortOps) => Generator<unknown, CapState, unknown>) | undefined,
  input: AgentSetupInput,
  ambient: Context.Context<CapReq>,
): Effect.fn.Return<CapState, AgentEngineError> {
  if (setupFn === undefined) {
    return undefined as CapState
  }
  const iterator = setupFn(input, freerPortOps)
  for (;;) {
    const next = iterator.next()
    if (next.done === true) {
      return next.value
    }
    const packet: unknown = next.value
    if (isRunEffectPacket(packet)) {
      const provided = Effect.provide(packet.run(Option.none()), ambient)
      const ran = yield* Effect.result(provided)
      if (Result.isFailure(ran)) {
        return yield* Effect.fail(
          new AgentEngineError({
            reason: "ExecutionFailed",
            message: `capability setup failed during ${packet.label}`,
            cause: ran.failure,
          }),
        )
      }
    }
  }
})

function* isolateCapMiddlewareGenerator<CapState, CapReq, Out>(
  gen: Generator<unknown, Out, unknown>,
  capStateRef: Ref.Ref<CapState>,
  ambient: Context.Context<CapReq>,
): Generator<MiddlewarePacket<any, never>, Out, unknown> {
  for (;;) {
    const step = gen.next()
    if (step.done === true) {
      return step.value
    }
    const packet: unknown = step.value
    if (isStatePacket<CapState>(packet)) {
      const stateUpdatePacket: RunEffectPacket<never> = {
        _tag: "RunEffect",
        label: "capability.state",
        run: () => applyStatePacket(capStateRef, packet),
      }
      yield stateUpdatePacket
    } else if (isRunEffectPacket(packet)) {
      const effectPacket: RunEffectPacket<never> = {
        _tag: "RunEffect",
        label: packet.label,
        run: (turnOpt) => Effect.provide(packet.run(turnOpt), ambient),
      }
      yield effectPacket
    }
  }
}

/**
 * Define a shareable, schema-backed Tier-1 `Capability` facet (`defineCapability({ id, description, schema, build })`).
 *
 * Capabilities follow the Dual-Plane separation (`ADR 0001` + `ADR 0054`):
 * - **Plane 1 (Specification):** Pure AST metadata (`meta`), cache-stable `system` rules, progressive `promptParts`,
 *   `defineTool` tools, isolated per-turn `CapState`, Kleisli `.around*` interceptors, and `.on` observers.
 * - **Plane 2 (Provisioning):** Every Effect `Context.Service` yielded inside tools, `setup`, `.around*`, or `.on`
 *   accumulates covariantly in `Req`, satisfied at the host edge via standard Effect `Layer`s (`Layer.provideMerge`).
 *
 * @public
 */
export const defineCapability = <
  const Id extends string,
  ConfigSchema extends Schema.Top,
  Meta,
  const List extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>> = readonly [],
  CapState = void,
  SetupYield = never,
  PromptYield = never,
  InferYield = never,
  ToolYield = never,
  ObsR = never,
>(spec: {
  readonly id: Id
  readonly description: string
  readonly schema: ConfigSchema
  readonly build: (
    config: ConfigSchema["Type"],
  ) => CapabilityBuildResult<Meta, List, CapState, SetupYield, PromptYield, InferYield, ToolYield, ObsR>
}): CapabilityDef<
  Id,
  ConfigSchema,
  Meta,
  SimplifyTools<import("./freer.entity.js").FreerToolsMap<List>>,
  CapabilityBuildReq<List, CapState, SetupYield, PromptYield, InferYield, ToolYield, ObsR>
> => {
  const checkedId = Schema.decodeUnknownOption(CapabilityId)(spec.id)
  if (Option.isNone(checkedId)) {
    return Result.getOrThrowWith(
      Result.fail(
        `defineCapability id must match /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/ (<= 80 chars); received "${spec.id}"`,
      ),
      (msg) => new Error(msg),
    )
  }
  const brandedId = checkedId.value as CapabilityId & Id
  const trimmedDesc = spec.description.trim()
  if (trimmedDesc.length === 0) {
    return Result.getOrThrowWith(
      Result.fail(`defineCapability("${spec.id}") requires a non-empty description`),
      (msg) => new Error(msg),
    )
  }

  type CapTools = SimplifyTools<import("./freer.entity.js").FreerToolsMap<List>>
  type CapReq = CapabilityBuildReq<List, CapState, SetupYield, PromptYield, InferYield, ToolYield, ObsR>

  const instantiateCapability = (
    config: ConfigSchema["Type"],
  ): Capability<Id, Meta, CapTools, CapReq> => {
    const built = spec.build(config)

    const rawPrompts =
      built.aroundPrompt === undefined
        ? []
        : typeof built.aroundPrompt === "function"
          ? [{ label: `${brandedId}.aroundPrompt`, run: built.aroundPrompt }]
          : built.aroundPrompt

    const rawInfers =
      built.aroundInfer === undefined
        ? []
        : typeof built.aroundInfer === "function"
          ? [{ label: `${brandedId}.aroundInfer`, run: built.aroundInfer }]
          : built.aroundInfer

    const rawTools =
      built.aroundTool === undefined
        ? []
        : typeof built.aroundTool === "function"
          ? [{ label: `${brandedId}.aroundTool`, run: built.aroundTool }]
          : built.aroundTool

    const interceptorLabels = {
      prompt: rawPrompts.map((entry, idx) => entry.label ?? `${brandedId}.aroundPrompt[${idx}]`),
      infer: rawInfers.map((entry, idx) => entry.label ?? `${brandedId}.aroundInfer[${idx}]`),
      tool: rawTools.map((entry, idx) => entry.label ?? `${brandedId}.aroundTool[${idx}]`),
    }

    const observers: ReadonlyArray<AgentObserverEntry<CapReq>> = (built.on ?? []).map((entry) => ({
      event: entry.event,
      handle: (_ev, payload) => {
        const invoke = entry.handle as (p: unknown) => void | Effect.Effect<void, unknown, CapReq>
        const res = invoke(payload)
        return Effect.isEffect(res) ? Effect.asVoid(res) : Effect.void
      },
    }))

    const instantiateInterceptors = Effect.fnUntraced(function* (
      setupInput: AgentSetupInput,
    ): Effect.fn.Return<BoundCapabilityInterceptors<never>, AgentEngineError, CapReq> {
      const ambient = yield* Effect.context<CapReq>()
      const initialCapState = yield* runCapabilitySetup(built.setup, setupInput, ambient)
      const capStateRef = yield* Ref.make(initialCapState)

      const promptInterceptors: ReadonlyArray<PromptInterceptorEntry<any, never>> = rawPrompts.map((entry, idx) => ({
        label: Option.some(entry.label ?? `${brandedId}.aroundPrompt[${idx}]`),
        run: (prompt, next, ctx) =>
          isolateCapMiddlewareGenerator(entry.run(prompt, next, ctx), capStateRef, ambient),
      }))

      const inferInterceptors: ReadonlyArray<InferInterceptorEntry<any, never>> = rawInfers.map((entry, idx) => ({
        label: Option.some(entry.label ?? `${brandedId}.aroundInfer[${idx}]`),
        run: (req, next, ctx) =>
          isolateCapMiddlewareGenerator(entry.run(req, next, ctx), capStateRef, ambient),
      }))

      const toolInterceptors: ReadonlyArray<ToolInterceptorEntry<any, never>> = rawTools.map((entry, idx) => ({
        label: Option.some(entry.label ?? `${brandedId}.aroundTool[${idx}]`),
        targetNames:
          entry.target === undefined
            ? Option.none()
            : Option.some(typeof entry.target === "string" ? [entry.target] : [...entry.target]),
        run: (call, next, ctx) =>
          isolateCapMiddlewareGenerator(entry.run(call, next, ctx), capStateRef, ambient),
      }))

      return {
        promptInterceptors,
        inferInterceptors,
        toolInterceptors,
      }
    })

    const toolNames = (built.tools ?? []).map((t) => t.name)
    const promptPartIds = built.promptParts === undefined ? [] : built.promptParts.parts.map((p) => p.id)

    const toInspectionInfo = (): InspectedCapabilityInfo => ({
      id: brandedId,
      description: trimmedDesc,
      meta: built.meta,
      toolNames,
      promptPartIds,
    })

    return {
      _tag: "Capability",
      [CapabilityBrandSymbol]: CapabilityBrandSymbol,
      id: brandedId,
      description: trimmedDesc,
      meta: built.meta,
      ...(built.system === undefined ? {} : { system: built.system }),
      ...(built.promptParts === undefined ? {} : { promptParts: built.promptParts }),
      ...(built.tools === undefined ? {} : { tools: built.tools }),
      ...(observers.length === 0 ? {} : { observers }),
      interceptorLabels,
      instantiateInterceptors,
      toInspectionInfo,
    }
  }

  const decode = (
    raw: unknown,
  ): Effect.Effect<Capability<Id, Meta, CapTools, CapReq>, CapabilityDecodeError, ConfigSchema["DecodingServices"]> =>
    Effect.mapError(
      Effect.map(Schema.decodeUnknownEffect(spec.schema)(raw), (valid) => instantiateCapability(valid)),
      (cause) =>
        new CapabilityDecodeError({
          reason: "InvalidConfig",
          target: brandedId,
          message: `Invalid configuration for capability "${brandedId}"`,
          cause,
        }),
    )

  return Object.assign(instantiateCapability, {
    id: brandedId,
    description: trimmedDesc,
    schema: spec.schema,
    decode,
  }) as CapabilityDef<Id, ConfigSchema, Meta, CapTools, CapReq>
}

/** @public */
export interface WithCapCombinator {
  <Cap extends AnyCapability>(
    capability: Cap,
  ): <
    Tools extends Record<string, Tool.Any>,
    State,
    Req,
    Facets extends Readonly<Record<string, unknown>>,
    RequiredFacets extends string,
    Out,
    SdkBrand extends string,
  >(
    self: InitializedAgentBuilder<Tools, State, Req, Facets, RequiredFacets, Out, SdkBrand> &
      DisjointTools<Tools, ToolsOfTuple<readonly [Cap]>>,
  ) => InitializedAgentBuilder<
    SimplifyTools<Tools & ToolsOfTuple<readonly [Cap]>>,
    State,
    Req | ReqOfTuple<readonly [Cap]>,
    SimplifyRecord<Facets & FacetsOfTuple<readonly [Cap]>>,
    RequiredFacets,
    Out,
    SdkBrand
  >
  <
    Tools extends Record<string, Tool.Any>,
    State,
    Req,
    Facets extends Readonly<Record<string, unknown>>,
    RequiredFacets extends string,
    Out,
    SdkBrand extends string,
    Cap extends AnyCapability,
  >(
    self: InitializedAgentBuilder<Tools, State, Req, Facets, RequiredFacets, Out, SdkBrand> &
      DisjointTools<Tools, ToolsOfTuple<readonly [Cap]>>,
    capability: Cap,
  ): InitializedAgentBuilder<
    SimplifyTools<Tools & ToolsOfTuple<readonly [Cap]>>,
    State,
    Req | ReqOfTuple<readonly [Cap]>,
    SimplifyRecord<Facets & FacetsOfTuple<readonly [Cap]>>,
    RequiredFacets,
    Out,
    SdkBrand
  >
}

/**
 * Dual data-first and `Pipeable` combinator attaching a `Capability` facet to an agent builder
 * (`agent("billing").pipe(withCap(pciAudit({ blockPan: true })))` or `withCap(builder, pciAudit(...))`).
 *
 * @public
 */
export const withCap: WithCapCombinator = Function.dual(
  2,
  (
    self: { readonly with: (capability: AnyCapability) => unknown },
    capability: AnyCapability,
  ) => self.with(capability),
) as WithCapCombinator

/**
 * Read the static `Meta` facet recorded by a `CapabilityDef` on a sealed `FacetedAgentSpec` as an `Option<Meta>`
 * (returning `Option.none()` when the capability was not attached).
 *
 * @public
 */
export const facetOf = <Id extends string, ConfigSchema extends Schema.Top, Meta>(
  spec: FacetedAgentSpec<any, any, any, any, any, any>,
  definition: CapabilityDef<Id, ConfigSchema, Meta, any, any>,
): Option.Option<Meta> => {
  const facetsRecord: Readonly<Record<string, unknown>> = spec.facets
  const raw = Object.hasOwn(facetsRecord, definition.id) ? facetsRecord[definition.id] : undefined
  return Option.fromNullishOr(raw as Meta | undefined)
}
