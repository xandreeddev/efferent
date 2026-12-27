---
title: "Core interfaces: capabilities, flows, governance & IR"
description: "An anatomical reference to every core interface powering Efferent's Enterprise Agent SDK Builder — exact TypeScript signatures, type parameters and variance channels, structural invariants, .d.ts compilation guarantees, and subsystem interactions."
---

Efferent's Enterprise Agent SDK Builder ([ADR 0054](/docs/decisions/), walked hands-on in the [Enterprise Agent SDK tutorial](/docs/concepts/sdk-tutorial/)) works because **eight small sets of interfaces** lock together cleanly across TypeScript's type checker and Effect 4.0.7's runtime.

This reference explains **how all the interfaces connect**, followed by a dedicated section for each subsystem and an **in-depth breakdown of every core interface**: its exact signature, every type parameter and variance modifier, its fields and methods, and the compile-time and runtime invariants it upholds.

---

## How the core interfaces lock together

```text
┌──────────────────────────────────────────────────────────────────────────────────────────┐
│ 1. TOOL RISK & REFLECTION      ToolRisk ("read"|"write"|"critical") ──► ctx.toolRisk    │
├──────────────────────────────────────────────────────────────────────────────────────────┤
│ 2. CAPABILITY FACET ALGEBRA    CapabilityDef ──(config)──► Capability<Id,Meta,Tools,Req> │
│                                DisjointTools · RequireFacets · withCap · facetOf         │
├──────────────────────────────────────────────────────────────────────────────────────────┤
│ 3. PIPEABLE AGENT BUILDER      UninitializedAgentBuilder ──► InitializedAgentBuilder     │
│                                      │ .use(flow) / .loop(topology)                      │
│                                      ▼                                                   │
│                                FacetedAgentSpec<Tools, State, Req, Facets, Out, Brand>   │
├──────────────────────────────────────────────────────────────────────────────────────────┤
│ 4. DUAL-CARRIER PATTERNS       PatternGuard<In, Matched, Excluded> + PatternAst (P.*)    │
│                                NarrowPattern · SubtractPattern · StageNotExhaustive      │
├──────────────────────────────────────────────────────────────────────────────────────────┤
│ 5. STAGED FLOW STATECHARTS     StagedFlowBuilder ──► StagePatternBuilder ──► FlowSpec    │
│                                FlowOp (defineOp) · FlowSlot (flowSlot) · FlowCursor      │
├──────────────────────────────────────────────────────────────────────────────────────────┤
│ 6. ENTERPRISE SDK & GOVERNANCE EnterpriseAgentSdk (createAgentSdk)                       │
│                                SdkDefaultsConfig vs EnforcedFloorConfig (SealedFloor)    │
│                                withEnforcedStepBackend · CatalogUpperBoundReq            │
├──────────────────────────────────────────────────────────────────────────────────────────┤
│ 7. CANONICAL SCHEMA IR         AgentIr · FlowIr · FlowNodeIr · MatchPatternIr            │
│                                projectStatechart · verifyFlowIr · lowerFlowIr · bindIr   │
├──────────────────────────────────────────────────────────────────────────────────────────┤
│ 8. CONFORMANCE KITS            capabilityConformance · opConformance · flowConformance   │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

Four cross-cutting design choices shape every interface below:

1. **`Vocab`-free `.d.ts` hygiene (`TS2742`-safe):** Neither `InitializedAgentBuilder` nor `FacetedAgentSpec` carries an organization catalog dictionary (`Vocab`) in its type parameters. Published packages emit compact, portable `.d.ts` declarations that never leak internal capability tables across workspace boundaries.
2. **Covariant `FreerReqCarrier<Req>` service accumulation:** `Capability`, `FlowOp`, `CompiledFlowStage`, `FlowSpec`, and `FacetedAgentSpec` carry Effect `Context.Service` requirements in a covariant `out Req = never` channel — zero `unknown` in `R`, zero `Layer` instances inside Tier 1.
3. **`Record<never, never>` empty tool maps:** Empty tool maps default to `Record<never, never>` rather than `Record<string, never>`. In TypeScript, `keyof Record<string, never>` is `string` (which collapses intersected tool maps to `never`), whereas `keyof Record<never, never>` is `never`, preserving exact `Tool.Parameters<Tools[Name]>` inference in `.aroundTool`.
4. **Disjoint `DefaultReq` vs. `EnforcedReq` channels:** The builder tracks overridable defaults and non-bypassable governance in separate type parameters and separate runtime slots so `.replaceDefaults()` resets `DefaultReq` to `never` without ever touching `EnforcedReq` or `SealedFloor`.

---

## Section 1: Tool risk and middleware reflection

Tools declare **what kind of side effect they perform** once, as an open Effect `Context.Service` annotation, without coupling the tool definition to a particular approval UI, scheduler, or compliance rule.

### `ToolRisk` and `ToolRiskLevel`

```ts
export const ToolRiskLevel = Schema.Literals(["read", "write", "critical"])
export type ToolRiskLevel = typeof ToolRiskLevel.Type

export class ToolRisk extends Context.Service<ToolRisk, ToolRiskLevel>()(
  "@xandreed/sdk/ToolRisk",
) {}
```

- **Values:**
  - `"read"` — Side-effect-free observation safe to batch concurrently in read waves.
  - `"write"` — State-mutating action serialized behind read waves.
  - `"critical"` — High-impact or irreversible action (refunds, production deploys, destructive deletes) subject to mandatory `Approval` gates when `EnforcedFloorConfig.criticalToolApproval` is enabled.
- **How it attaches:** Pass `risk: "critical"` directly to `defineTool(name, { ..., risk })`, or call `.annotate(ToolRisk, "critical")` on a raw `effect/ai` `Tool.make(...)`.
- **Service key stability:** `"@xandreed/sdk/ToolRisk"` is a frozen service key (`AGENTS.md`), readable across versions and packages.

### `ToolMiddlewareContext`

```ts
export interface ToolMiddlewareContext<State> extends FreerPortOps {
  readonly state: FreerStateOps<State>
  readonly toolRisk: Option.Option<ToolRiskLevel>
  readonly toolAnnotation: <Id, S>(service: Context.Service<Id, S>) => Option.Option<S>
  readonly refuse: (message: string) => StepToolOutcome
  readonly approve: (request: ApprovalRequest) => FreerOp<RunEffectPacket<Approval>, FreerApprovalOutcome>
  readonly emitView: (id: ViewId, view: View) => FreerOp<RunEffectPacket<never>, void>
}
```

- **Type parameter `State`:** Inside an agent's own `.aroundTool(...)`, `State` is the agent's turn-local `setup` state. Inside `defineCapability({ build })`, `State` is that capability's private `CapState` — completely isolated from the host agent's `State`!
- **Key members:**
  - `toolRisk`: Pre-resolved `Option<ToolRiskLevel>` read off the target tool (`Option.none()` when untagged).
  - `toolAnnotation(service)`: Generic reflection reader for *any* `Context.Service` annotation (`SentWhole`, `ToolRisk`, or custom organization tags like `PiiClassification`) attached to the invoked tool.
  - `refuse(message)`: Pure value constructor returning `{ _tag: "Refused", callId, name, message }`. Never throws; Tier 2 persists an `isFailure: true` `ToolResult` record so the model can self-correct on the next step.
  - `approve(request)`: Checks standing journal grants (`grantsOf`) first and asks `Approval` under `CurrentTurn` if needed, automatically lifting `Approval` into `Req`.
  - `emitView(id, view)`: Appends or replaces an out-of-band `plugin.render.view` (`ui`-tagged, 0 prompt tokens).
  - `port(Service)` / `effect(eff)` (inherited from `FreerPortOps`): Yields arbitrary Effect services inside `function*` middleware generators while tracking `R` in `Req`.

### `InterceptedToolCall`

```ts
export interface InterceptedToolCall<
  Tools extends Record<string, Tool.Any> = Record<string, Tool.Any>,
  Name extends keyof Tools & string = keyof Tools & string,
> {
  readonly id: string
  readonly name: Name
  readonly params: [keyof Tools] extends [never] ? unknown : Tool.Parameters<Tools[Name]>
}
```

- **Why it matters:** When `.aroundTool("issueRefund", function* (call, next, ctx) { ... })` targets one or more literal tool names, `Name` narrows to `"issueRefund"` and `call.params` narrows statically to the decoded `Schema` type `{ readonly chargeToken: string; readonly cents: number }` — because Tier 2 runs `.aroundTool` *after* schema decoding and *skips* middleware on unoffered or schema-invalid calls.

---

## Section 2: Open capability facet algebra

Capabilities package prompts, progressive `promptParts`, tools, turn-local state, Kleisli interceptors, and lifecycle observers into shareable, schema-validated units that compose without central registries.

### `Capability` and `CapabilityDef`

```ts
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
```

- **Type parameters & variance:**
  - `out Id extends string`: Literal capability ID (e.g., `"acme.pci-audit"`), branded with `CapabilityId` (`/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/`, max 80 chars). Becomes the key in `FacetedAgentSpec["facets"]`.
  - `out Meta`: Static metadata exposed to `facetOf(spec, def)` and `inspectAgent(spec).capabilities` with zero IO.
  - `Tools`: Effect AI tool map contributed by `tools`, merged into the host agent's `Tools` via `ToolsOfTuple<Caps>`.
  - `out Req`: Union of every Effect `Context.Service` required by the capability's `tools`, `setup`, `aroundPrompt`, `aroundInfer`, `aroundTool`, and `on` handlers (`CapabilityBuildReq`).
- **Per-turn `CapState` isolation (`instantiateInterceptors`):** Notice `CapState` does **not** appear in `Capability`'s public type parameters! At turn start (`AgentSpec.instantiate`), `instantiateInterceptors` runs the capability's `setup` generator once, allocates a private `Ref.Ref<CapState>` for that turn, and binds every `ctx.state` operation inside the capability's `.around*` generators to that private `Ref`. Five capabilities on one agent can each maintain complex per-turn state with zero type friction and zero state collision.
- **Dual TypeScript + IR entrypoints on `CapabilityDef`:**
  - In TypeScript, call `pciAudit({ blockRawPan: true })` directly with full static typechecking.
  - From `.eflow` or Studio JSON (`AgentIr`), call `yield* pciAudit.decode(rawJson)` to validate `rawJson` through `ConfigSchema` (`CapabilityDecodeError` on `"InvalidConfig"`).

### `CapabilityBuildResult`

```ts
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
  readonly setup?: (input: AgentSetupInput, ctx: FreerPortOps) => Generator<SetupYield, CapState, unknown>
  readonly aroundPrompt?: PromptFn | ReadonlyArray<{ readonly label?: string; readonly run: PromptFn }>
  readonly aroundInfer?: InferFn | ReadonlyArray<{ readonly label?: string; readonly run: InferFn }>
  readonly aroundTool?: ToolFn | ReadonlyArray<CapabilityToolInterceptorSpec<CapState, ToolYield>>
  readonly on?: ReadonlyArray<CapabilityObserverSpec<any, any, ObsR>>
}
```

- **Cache-stability rule:** Anything placed in `system` joins Zone 0 (frozen across turns, verified by `capabilityConformance`'s `cache-prefix-stability` check). Dynamic per-request guidance belongs in `promptParts` (`match: ({ history, request }) => ...`) or `aroundPrompt` (`tailNotes`).
- **Passive observer safety:** Every entry in `on` is checked by `ForbidCurrentTurn<ObsR>` at compile time so passive observers can never mutate the active turn journal or crash a turn if telemetry sinks fail.

### `withCap` and `facetOf`

```ts
export interface WithCapCombinator {
  <const Cap extends AnyCapability>(
    capability: Cap,
  ): <
    Tools extends Record<string, Tool.Any>,
    State,
    Req,
    Facets extends Readonly<Record<string, unknown>>,
    RequiredFacets extends string,
    Out,
    SdkBrand extends string,
    DefaultReq,
    EnforcedReq,
  >(
    builder: InitializedAgentBuilder<
      Tools, State, Req, Facets, RequiredFacets, Out, SdkBrand, DefaultReq, EnforcedReq
    > & DisjointTools<Tools, ToolsOfTuple<readonly [Cap]>>,
  ) => InitializedAgentBuilder<
    SimplifyTools<Tools & ToolsOfTuple<readonly [Cap]>>,
    State,
    Req | ReqOfTuple<readonly [Cap]>,
    SimplifyRecord<Facets & FacetsOfTuple<readonly [Cap]>>,
    RequiredFacets,
    Out,
    SdkBrand,
    DefaultReq,
    EnforcedReq
  >
}

export const facetOf: <
  Id extends string,
  Meta,
  Facets extends Readonly<Record<string, unknown>>,
>(
  spec: FacetedAgentSpec<any, any, any, Facets, any, any>,
  capability: { readonly id: Id; (config: never): Capability<Id, Meta, any, any> },
) => Option.Option<Id extends keyof Facets ? Facets[Id] : Meta>
```

- **`withCap`:** Data-last pipeable combinator identical in type and runtime semantics to `builder.with(capability)`, letting teams compose reusable capability pipelines with Effect's `pipe(...)` (`agent("x").pipe(withStandardSecurity, withCap(pciAudit(...)))`).
- **`facetOf`:** Pure `O(1)` lookup over `spec.facets[capability.id]` returning `Option<Meta>` — ideal for CI governance tests, evals, and deployment admission hooks.

### `DisjointTools` and `RequireFacets`

```ts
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

export type RequireFacets<Facets, Required extends string> =
  string extends keyof Facets
    ? unknown
    : [Exclude<Required, keyof Facets & string>] extends [never]
      ? unknown
      : `Cannot seal agent: missing required organization capability "${Exclude<Required, keyof Facets & string>}"`
```

- **Graceful open-index fallback:** When `Tools` or `Facets` are statically known literal keys (normal TypeScript authoring), collisions and missing required capabilities fail `tsc` with exact diagnostic strings. When bound dynamically from runtime `AgentIr` (`Record<string, Tool.Any>`), `string extends keyof Existing` defers gracefully to `verifyIr` / `bindIr`'s runtime validation.

---

## Section 3: Pipeable faceted agent builder and sealed spec

### `InitializedAgentBuilder`

```ts
export interface InitializedAgentBuilder<
  Tools extends Record<string, Tool.Any>,
  State,
  out Req = never,
  Facets extends Readonly<Record<string, unknown>> = Record<never, never>,
  RequiredFacets extends string = never,
  Out = string,
  SdkBrand extends string = "@xandreed/sdk",
  out DefaultReq = never,
  out EnforcedReq = never,
> extends Pipeable.Pipeable {
  readonly name: string
  readonly system: (prompt: string) => InitializedAgentBuilder<...>
  readonly promptParts: (parts: PromptPartSource) => InitializedAgentBuilder<...>
  readonly tools: <const List extends ReadonlyArray<DefinedFreerTool<...>>>(
    list: List & DisjointTools<Tools, FreerToolsMap<List>>,
  ) => InitializedAgentBuilder<SimplifyTools<Tools & FreerToolsMap<List>>, State, Req | FreerToolsReq<List>, ...>
  readonly skills: <SkillTools extends Record<string, Tool.Any>, SkillReq = never>(
    source: AgentFreerSkillSource<SkillTools, SkillReq> & DisjointTools<Tools, SkillTools>,
  ) => InitializedAgentBuilder<SimplifyTools<Tools & SkillTools>, State, Req | SkillReq, ...>
  readonly with: <const Caps extends ReadonlyArray<AnyCapability>>(
    ...capabilities: Caps & DisjointTools<Tools, ToolsOfTuple<Caps>>
  ) => InitializedAgentBuilder<
    SimplifyTools<Tools & ToolsOfTuple<Caps>>,
    State,
    Req | ReqOfTuple<Caps>,
    SimplifyRecord<Facets & FacetsOfTuple<Caps>>,
    RequiredFacets, Out, SdkBrand, DefaultReq, EnforcedReq
  >
  readonly output: <OutSchema extends Schema.Codec<any, any, never, never>>(
    schema: OutSchema,
  ) => InitializedAgentBuilder<Tools, State, Req, Facets, RequiredFacets, OutSchema["Type"], ...>
  readonly replaceDefaults: () => InitializedAgentBuilder<
    Tools, State, Req, Facets, RequiredFacets, Out, SdkBrand, never, EnforcedReq
  >
  readonly on: <K extends AgentLifecycleEventName, ObsE = never, ObsR = never>(...) => ...
  readonly aroundPrompt: <Yielded = never>(...) => ...
  readonly aroundInfer: <Yielded = never>(...) => ...
  readonly aroundTool: { /* global and target-narrowed overloads */ }
  readonly use: { /* accepts FlowTopologyCarrier or LoopTopology; checks RequireFacets & RequireAllSlotsBound */ }
  readonly loop: { /* accepts LoopTopology or FlowTopologyCarrier; checks RequireFacets & RequireAllSlotsBound */ }
}
```

- **9 focused type channels (and zero `Vocab`):**
  1. `Tools`: Accumulated map of tools (`SimplifyTools` flattens intersections for clean IDE tooltips and `.d.ts` files).
  2. `State`: Host agent's turn-local `setup` state (`void` when `.init({ setup })` is omitted).
  3. `out Req`: Services required by the agent's own tools, capabilities, middleware, and observers.
  4. `Facets`: Accumulated `{ readonly [CapId]: Meta }` map checked against `RequiredFacets`.
  5. `RequiredFacets`: Union of capability IDs mandated by an `EnterpriseAgentSdk` (`never` on open `agent(name)`).
  6. `Out`: Decoded output type (`string` by default, narrowed by `.output(Schema)` or `FlowSpec<..., FlowOut, ...>`).
  7. `SdkBrand`: Namespace brand (`"@xandreed/sdk"` or `"@acme/agent-sdk"`).
  8. `out DefaultReq`: Services required by overridable `createAgentSdk({ defaults })` — reset to `never` when `.replaceDefaults()` is called!
  9. `out EnforcedReq`: Services required by `createAgentSdk({ enforced })` — **preserved** across `.replaceDefaults()` and merged into `Req | DefaultReq | EnforcedReq | FlowReq` when `.use(...)` seals the spec.
- **Immutability invariant:** Every builder method returns a fresh immutable value; sharing a partial builder base across two agents never leaks mutations between them.

### `UninitializedAgentBuilder`

`agent(name)` and `enterpriseSdk.agent(name)` return `UninitializedAgentBuilder`, which **extends `InitializedAgentBuilder`** while adding the 7 `.init(...)` overloads (for mixing `defineTool` arrays with raw `effect/ai` `Toolkit`s, `skills(...)`, or per-turn `setup` state). Agents that don't need custom turn `State` or raw `Toolkit`s skip `.init(...)` completely: `agent("bot").system(...).tools([...]).with(...).use(flow)`.

### `FlowTopologyCarrier` and `RequireAllSlotsBound`

```ts
export type RequireAllSlotsBound<UnboundSlots> =
  [keyof UnboundSlots] extends [never]
    ? unknown
    : `Cannot seal agent: flow still has unbound slots (${Extract<keyof UnboundSlots, string>}); call flow.bind({...}) first`

export interface FlowTopologyCarrier<
  UnboundSlots = Record<never, never>,
  out Out = string,
  out Req = never,
> extends FreerReqCarrier<Req> {
  readonly _tag: "FlowSpec"
  readonly id: string
  readonly toTopology: () => LoopTopology<any, Req>
  readonly inspectGraph?: () => {
    readonly maxTotalModelSteps: number
    readonly states: ReadonlyArray<string>
    readonly edges: ReadonlyArray<InspectedGraphEdge>
  }
  readonly unboundSlotsPhantom?: () => UnboundSlots
  readonly outPhantom?: () => Out
}
```

- **Why a structural carrier protocol:** `step-algebra.entity.ts` accepts any `FlowTopologyCarrier` in `.use(...)` and `.loop(...)` without importing `flow.entity.ts` circularly, while enforcing `RequireAllSlotsBound<UnboundSlots>` at the exact moment an agent binds a flow.

### `FacetedAgentSpec`

```ts
export interface FacetedAgentSpec<
  Tools extends Record<string, Tool.Any> = Record<never, never>,
  State = void,
  out Req = never,
  out Facets extends Readonly<Record<string, unknown>> = Record<never, never>,
  out Out = string,
  out SdkBrand extends string = "@xandreed/sdk",
> extends AgentSpec<Tools, State, Req>, Pipeable.Pipeable {
  readonly sdkBrand: SdkBrand
  readonly facets: Facets
  readonly capabilities: ReadonlyArray<InspectedCapabilityInfo>
  readonly enforcedFloor: Option.Option<InspectedEnforcedFloor>
  readonly outputSchema: Option.Option<Schema.Top>
  readonly decodeOutput: (rawText: string) => Effect.Effect<Out, AgentEngineError>
  readonly on: <K extends AgentLifecycleEventName, ObsE = never, ObsR = never>(
    event: K,
    handler: (
      payload: AgentLifecycleEvents[K],
    ) => (void | Effect.Effect<void, ObsE, ObsR>) & ForbidCurrentTurn<ObsR>,
  ) => FacetedAgentSpec<Tools, State, Req | ObsR, Facets, Out, SdkBrand>
}
```

- **100% drop-in `AgentSpec` compatibility:** Because `FacetedAgentSpec` extends `AgentSpec<Tools, State, Req>`, every existing interpreter (`interpretAgent`, `simulateAgent`, `step.subturn`), backend (`nativeStepBackend`, `durableReplayStepBackend`, `promiseForeignStepBackend`, `simulatorStepBackend`), and inspector (`inspectAgent`) works on `FacetedAgentSpec` with zero adapters.

### `AgentInspection`, `InspectedCapabilityInfo`, and `InspectedEnforcedFloor`

```ts
export interface InspectedCapabilityInfo {
  readonly id: string
  readonly description: string
  readonly meta: unknown
  readonly toolNames: ReadonlyArray<string>
  readonly promptPartIds: ReadonlyArray<PromptPartId>
}

export interface InspectedEnforcedFloor {
  readonly sdkNamespace: string
  readonly policyId: string
  readonly hardMaxSteps: Option.Option<number>
  readonly maxTurnSpendUsd: Option.Option<number>
  readonly criticalToolApproval: boolean
  readonly interceptorLabels: {
    readonly prompt: ReadonlyArray<string>
    readonly infer: ReadonlyArray<string>
    readonly tool: ReadonlyArray<string>
  }
}
```

`inspectAgent(spec)` extracts `sdkBrand`, `topologyKind` (`"react" | "read-write" | "state-graph" | "flow" | "custom"`), `maxSteps` (already clamped by `hardMaxSteps`), `capabilities`, `enforcedFloor`, `interceptors` (in exact execution ring order), `graphStates`, and `graphEdges` synchronously with zero IO.

---

## Section 4: Dual-carrier structural pattern algebra (`P.*`)

Plain JavaScript arrow predicates (`(ev) => ev.failedCount > 0`) are opaque closures: they cannot be serialized to `.eflow` / `FlowIr`, cannot label Mermaid statechart edges, and cannot subtract matched variants from a TypeScript union. Pure AST objects (`{ _tag: "Compare", op: ">", bound: 0 }`) solve inspection, but lose `Effect.Match` compatibility and ergonomic TypeScript narrowing.

`PatternGuard` unifies both in a **dual-carrier function object**.

### `PatternGuard` and `PatternAst`

```ts
export type PatternAst =
  | { readonly _tag: "Any" }
  | { readonly _tag: "Literal"; readonly value: PatternLiteral }
  | { readonly _tag: "OneOf"; readonly values: ReadonlyArray<PatternLiteral> }
  | { readonly _tag: "Compare"; readonly op: ">" | ">=" | "<" | "<="; readonly bound: number }
  | { readonly _tag: "Between"; readonly min: number; readonly max: number }
  | { readonly _tag: "StringGuard"; readonly op: "nonEmpty" | "startsWith" | "includes"; readonly arg?: string }
  | { readonly _tag: "Struct"; readonly fields: ReadonlyArray<{ readonly key: string; readonly pattern: PatternAst }> }
  | { readonly _tag: "Not"; readonly inner: PatternAst }
  | { readonly _tag: "NamedGuard"; readonly label: string }

export interface PatternGuard<in In, Matched = In, out Excluded = never> {
  (input: In): boolean
  readonly [PatternAstSymbol]: PatternAst
  readonly _matchedPhantom?: (_: Matched) => Matched
  readonly _excludedPhantom?: () => Excluded
}
```

- **The three type parameters of `PatternGuard<In, Matched, Excluded>`:**
  1. `in In`: Contravariant input type accepted by the callable predicate `(input: In) => boolean` (usable directly inside `Match.when(...)` from `effect/Match`!).
  2. `Matched`: Narrowed type handed to the `.when(pattern, (ev) => ...)` callback via `NarrowPattern<Events, Pat>`.
  3. `out Excluded`: Exhaustive subset that may safely be subtracted from the remaining unhandled `Events` union (`SubtractPattern<Events, Pat>`):

| `P.*` combinator | `Matched` | `Excluded` | Discharges `.exhaustive()`? |
| --- | --- | --- | --- |
| `P.any` | `unknown` | `unknown` | Yes (wildcard) |
| `P.eq(x)` / literal `x` | `typeof x` | `typeof x` | Yes, for literal `x` |
| `P.oneOf("a", "b")` | `"a" \| "b"` | `"a" \| "b"` | Yes, for `"a" \| "b"` |
| `P.boolean` | `boolean` | `boolean` | Yes, for both `true \| false` |
| `P.gt(n)` / `gte` / `lt` / `lte` / `between` | `number` | **`never`** | **No** — requires fallback arm |
| `P.nonEmpty` / `startsWith` / `includes` | `string` | **`never`** | **No** — requires fallback arm |
| `P.not(inner)` | `unknown` | **`never`** | **No** — requires fallback arm |
| `P.guard(label, pred)` | `In` | **`never`** | **No** — requires fallback arm |

### `NarrowPattern`, `SubtractPattern`, and `StageNotExhaustive`

```ts
export type NarrowPattern<U, Pat> = RefineMatchedMember<DistributedFor<U, Pat>, MatchedShape<Pat>>

export type SubtractPattern<U, Pat> = [ExcludedShape<Pat>] extends [never]
  ? U
  : Exclude<DistributedFor<U, Pat>, ExcludedShape<Pat>>

export interface StageNotExhaustive<Unhandled> {
  readonly _compileError: "Stage pattern matcher is not exhaustive — unhandled event shapes remain"
  readonly unhandled: Unhandled
}
```

- **Deep sub-property distribution (`DistributedFor`):** Standard TypeScript `Exclude<FlowStepEvent, { type: "tools.completed"; anyFailed: true }>` returns the *entire* `FlowStepEvent` unchanged because `anyFailed` on the `tools.completed` member has type `boolean`, and `{ anyFailed: boolean }` is not a subtype of `{ anyFailed: true }`! `DistributedFor` distributes single finite union fields (`boolean` -> `true | false`, literal unions -> individual variants) *before* subtracting `ExcludedShape<Pat>`, so matching `{ type: "tools.completed", anyFailed: true }` leaves `{ type: "tools.completed", anyFailed: false, ... }` in `Unhandled` and lets `.when({ type: "tools.completed", anyFailed: false }, ...)` discharge `.exhaustive()` cleanly.

---

## Section 5: Staged flow statechart, operations, slots, and durable suspension

### `FlowOp` and `FlowSlot`

```ts
export interface FlowOp<
  Name extends string = string,
  In = unknown,
  Out = unknown,
  out Req = never,
> extends FreerReqCarrier<Req> {
  readonly _tag: "FlowOp"
  readonly id: FlowOpId & Name
  readonly input: Schema.Codec<In, any, never, never>
  readonly output: Schema.Codec<Out, any, never, never>
  readonly run: (input: In) => Effect.Effect<Out, AgentEngineError, Req>
}

export interface FlowSlot<
  Name extends string = string,
  In = unknown,
  Out = unknown,
> {
  readonly _tag: "FlowSlot"
  readonly id: FlowSlotId & Name
  readonly input: Schema.Codec<In, any, never, never>
  readonly output: Schema.Codec<Out, any, never, never>
}
```

- **`defineOp(name, { input, output }, fn)` -> `FlowOp`:** Decodes caller input against `input` *before* running `fn`, executes `fn(decodedInput)` inside Effect (preserving all `Context.Service` dependencies in `Req`), and validates the returned value against `output` — wrapping any schema or execution failure in a typed `AgentEngineError({ reason: "ExecutionFailed", cause })`.
- **`flowSlot(name, { input, output })` -> `FlowSlot`:** Pure contract placeholder with zero runtime implementation attached, allowing framework teams to publish and visually inspect reusable `FlowSpec` skeletons while deferring concrete port bindings to `flowSpec.bind({ ... })`.

### `FlowStepEvent`

```ts
export type FlowStepEvent =
  | {
    readonly type: "tools.requested"
    readonly step: number
    readonly stageStep: number
    readonly text: string
    readonly calls: ReadonlyArray<ModelToolCall>
  }
  | {
    readonly type: "tools.completed"
    readonly step: number
    readonly stageStep: number
    readonly calls: ReadonlyArray<ModelToolCall>
    readonly outcomes: ReadonlyArray<StepToolOutcome>
    readonly failedCount: number
    readonly refusedCount: number
    readonly anyFailed: boolean
  }
  | {
    readonly type: "answer.ready"
    readonly step: number
    readonly stageStep: number
    readonly text: string
  }
  | {
    readonly type: "spend.refused"
    readonly step: number
    readonly stageStep: number
    readonly message: string
    readonly requestedUsd: number
    readonly committedUsd: number
    readonly capUsd: number
  }
  | {
    readonly type: "stage.cap"
    readonly step: number
    readonly stageStep: number
    readonly lastText: string
  }
```

- **Why all 5 events are explicit:** Every real production boundary — tool requests, partial/full tool batch failures, model final answers, soft `ModelSpendExceeded` budget refusals (`onSpendRefusal: "return"`), and stage step caps (`maxSteps`) — is represented in the union so `.exhaustive()` forces flow authors to decide deliberately how each boundary behaves.

### `StagePatternBuilder` and `StageCommandContext`

```ts
export interface StageToolBatchOptions {
  readonly concurrency?: number
  readonly only?: ReadonlyArray<string>
  readonly refuseSkippedMessage?: string
}

export interface StageCommandContext<
  Out = string,
  Slots extends Readonly<Record<string, FlowSlot<any, any, any>>> = Record<never, never>,
  StageInput = void,
> {
  readonly stageInput: StageInput
  readonly stagedCandidate: Option.Option<Out>
  readonly stageCandidate: (candidate: Out, summaryText?: string) => void
  readonly runTools: (calls: ReadonlyArray<ModelToolCall>, options?: StageToolBatchOptions) => StageTransition<Out>
  readonly continue: (options?: { readonly note?: string; readonly toolChoice?: "auto" | "none" }) => StageTransition<Out>
  readonly goto: (targetStage: string, options?: { readonly note?: string; readonly input?: unknown }) => StageTransition<Out>
  readonly deliverOnce: (output: Out, text?: string) => StageTransition<Out>
  readonly deliverStaged: (fallbackOutput: Out, fallbackText?: string) => StageTransition<Out>
  readonly release: (ticket: { readonly ticketId?: string; readonly reason: string; readonly payload?: Schema.Json }) => StageTransition<Out>
  readonly finishStepCap: (text?: string) => StageTransition<Out>
  readonly op: <Name extends string, In, OpOut, OpReq>(
    operation: FlowOp<Name, In, OpOut, OpReq>,
    input: In,
  ) => Effect.Effect<OpOut, AgentEngineError, OpReq>
  readonly slot: <Key extends keyof Slots & string>(
    slot: Slots[Key],
    input: Slots[Key] extends FlowSlot<any, infer In, any> ? In : never,
  ) => Effect.Effect<Slots[Key] extends FlowSlot<any, any, infer SlotOut> ? SlotOut : never, AgentEngineError>
}
```

- **Command reference:**
  - `runTools(calls, { concurrency?, only?, refuseSkippedMessage? })`: Executes requested tools and emits `tools.completed` back into the current stage's matcher. When `only` is set, prompt wire tool definitions stay untouched (100% KV-cache hit) while non-allowed calls record an `isFailure: true` `ToolResult` (`stageOnlyRefusalText(only)`) in exact index order `0..k-1`.
  - `continue({ note?, toolChoice? })`: Runs the next model step in the current stage (`note` injects a transient Zone-2 tail note for that step only).
  - `stageCandidate(candidate, summaryText?)` + `deliverStaged(fallback, text?)`: Stages an unverified candidate in turn-local memory across `goto("verify")` transitions and commits it atomically once verified.
  - `deliverOnce(output, text?)`: Commits `output` and terminates the turn with `outcome: "completed"`.
  - `goto(targetStage, { note?, input? })`: Transitions to `targetStage` (bounded by `targetStage`'s `maxVisits`).
  - `release({ ticketId?, reason, payload? })`: Appends `flowSuspendedEvent` (`plugin.engine.suspended`) and exits the turn fiber cleanly.
  - `finishStepCap(text?)`: Terminates the turn immediately with `outcome: "step-cap"`.
  - `op(operation, input)` & `slot(slotDecl, input)`: Execute schema-validated `Effect` operations inside `.when` or `actionStage.run`, lifting `OpReq` into the stage's `Req`.

### `StagedFlowBuilder`, `FlowSpec`, and `FlowInspection`

```ts
export interface FlowSpec<
  UnboundSlots extends Readonly<Record<string, FlowSlot<any, any, any>>> = Record<never, never>,
  Out = string,
  out Req = never,
> extends FlowTopologyCarrier<UnboundSlots, Out, Req> {
  readonly _tag: "FlowSpec"
  readonly id: FlowId
  readonly initialStage: StageId
  readonly stages: ReadonlyArray<CompiledFlowStage<Out, Req>>
  readonly declaredSlots: Readonly<Record<string, FlowSlot<any, any, any>>>
  readonly boundSlotKeys: ReadonlyArray<string>
  readonly bind: <Handlers extends ...>(handlers: Handlers) => FlowSpec<
    Omit<UnboundSlots, keyof Handlers>,
    Out,
    Req | HandlerReqs<Handlers>
  >
  readonly toTopology: () => LoopTopology<any, Req>
  readonly inspect: () => FlowInspection
}

export interface FlowInspection {
  readonly id: FlowId
  readonly initialStage: StageId
  readonly maxTotalModelSteps: number
  readonly stages: ReadonlyArray<{
    readonly id: StageId
    readonly kind: "model" | "action"
    readonly maxSteps: number
    readonly maxVisits: number
  }>
  readonly edges: ReadonlyArray<InspectedGraphEdge & { readonly pattern: PatternAst }>
  readonly unboundSlots: ReadonlyArray<string>
  readonly boundSlots: ReadonlyArray<string>
  readonly mermaid: string
}
```

- **Provable termination bound (`maxTotalModelSteps`):** Every model stage has finite `maxSteps >= 1` and `maxVisits >= 1`, and every action stage has finite `maxVisits >= 1`. `.finish()` verifies that all static `goto` targets exist and computes `maxTotalModelSteps = Σ (stage.maxSteps × stage.maxVisits)` over model stages, enforced at runtime and verified against adversarial infinite tool-call scripts by `flowConformance`.
- **Partial & incremental `.bind(...)`:** Calling `skeleton.bind({ SlotA: fnA })` removes `"SlotA"` from `UnboundSlots` (`Omit<UnboundSlots, keyof Handlers>`) and unions `fnA`'s `Effect` requirements into `Req`. Once `UnboundSlots` reaches `{}` (`keyof UnboundSlots = never`), `RequireAllSlotsBound` admits `agent("x").use(boundFlow)`.

### `FlowCursor`, `FlowSuspensionData`, and `flowSuspendedEvent`

```ts
export const FlowCursor = Schema.Struct({
  flowId: FlowId,
  stageId: StageId,
  visit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  step: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})

export const FlowSuspensionData = Schema.Struct({
  ticketId: SuspensionTicketId,
  cursor: FlowCursor,
  reason: Schema.String,
  payload: Schema.optionalKey(Schema.Json),
  stagedText: Schema.optionalKey(Schema.String),
})

export const flowSuspendedEvent = storedEvent("engine", "suspended", {
  data: FlowSuspensionData,
  skippable: true,
  tags: ["turn"],
})
```

- **Journal compatibility invariant:** `plugin.engine.suspended` is marked `skippable: true` and tagged `"turn"` (carrying zero `message`), so `JOURNAL_FORMAT = 2` stores (`inProcessJournal`, `webStorageJournal`, `directoryJournal`, `sqliteJournal`, `postgresJournal`) persist it verbatim while `Memory.context` never sends it to the LLM. `suspendedCursorOf(records)` folds the latest suspension ticket in `O(n)`.

---

## Section 6: Enterprise SDK builder and non-bypassable governance floor

### `SdkDefaultsConfig` and `EnforcedFloorConfig`

```ts
export interface SdkDefaultsConfig<
  DefaultTools extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>> = readonly [],
  DefaultCaps extends ReadonlyArray<AnyCapability> = readonly [],
> {
  readonly system?: string
  readonly promptParts?: PromptPartSource
  readonly tools?: DefaultTools
  readonly capabilities?: DefaultCaps
}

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
  readonly aroundPrompt?: ReadonlyArray<{ readonly label: string; readonly run: ... }>
  readonly aroundInfer?: ReadonlyArray<{ readonly label: string; readonly run: ... }>
  readonly aroundTool?: ReadonlyArray<{ readonly label: string; readonly target?: string | ReadonlyArray<string>; readonly run: ... }>
}
```

- **The 3-Ring Kleisli Ordering Law:** When a governed agent executes, Tier 2 composes interceptors outside-in so the **last element in the interceptor array wraps outermost**. `sealSpec` assembles every slice in strict `[...defaults, ...app, ...enforced]` order, yielding the runtime call tree:

```text
Inbound request / tool call
  └──► ENFORCED FLOOR (outermost — runs FIRST on input, LAST on output; non-bypassable!)
         └──► APPLICATION & CAPABILITIES (middle — team `.around*` & `.with(...)`)
                └──► SDK DEFAULTS (innermost — cleared cleanly by `.replaceDefaults()`)
                       └──► CORE STEP / TOOL HANDLER
```

- **`criticalToolApproval: true`:** Automatically injects the outermost `"enforced.critical-tool-approval"` tool interceptor (checking `Option.orElse(ctx.toolRisk, () => untaggedToolRisk)` for `"critical"` and invoking `ctx.approve(...)`), and conditionally adds `Approval` to `EnforcedFloorReq` (`CriticalApproval extends true ? Approval : never`) so missing `Approval` layers fail `tsc`!

### `EnforcedBackendPolicy` and `withEnforcedStepBackend`

```ts
export interface EnforcedBackendPolicy {
  readonly sdkNamespace: string
  readonly policyId: string
  readonly maxTurnSpendUsd?: number
  readonly tenantSpanAttribute?: string
}

export const withEnforcedStepBackend: (
  policy: EnforcedBackendPolicy,
) => <E, R>(
  inner: Layer.Layer<StepBackend, E, R>,
) => Layer.Layer<StepBackend, E, R | ModelSpend>
```

- **Per-turn `ModelSpend` ceiling without double-charging:** When `maxTurnSpendUsd` is configured, `withEnforcedStepBackend` allocates a scoped child budget (`makeScopedModelSpend(parentLedger, SpendAmount.make(maxTurnSpendUsd))`) per `openTurn`:
  - If the underlying backend's provider already charges `ModelSpend` (`turn.providerChargesSpend === true`, as on `@xandreed/sdk/node`'s `anthropicModel` and `openAiCompatibleModel`), `inferStep` runs under the child `ModelSpend` service so provider holds enforce *both* the per-turn ceiling and the parent session/tenant cap cleanly.
  - If the backend does not charge a provider directly (`simulatorStepBackend`, `promiseForeignStepBackend`, `scriptedModel`), `withEnforcedStepBackend` estimates worst-case step hold from the prompt + tool call bytes and settles against actual reported `Usage` (or the hold).
- **Non-PII OTLP tenant attribution:** Hashes `init.owner` with 32-bit FNV-1a (`tenant_<8-hex>`) on `efferent.sdk.namespace`, `efferent.policy.id`, and `policy.tenantSpanAttribute` (default `"efferent.tenant.hash"`) — never exporting raw customer emails or user IDs to OTLP collectors ([ADR 0030](/docs/decisions/)).

### `EnterpriseAgentSdk` and `CatalogUpperBoundReq`

```ts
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
  readonly agent: (
    name: string,
  ) => UninitializedAgentBuilder<
    DefaultToolsMap, DefaultFacets, RequiredFacets, Namespace, DefaultReq, EnforcedReq
  >
  readonly verifyIr: (ir: AgentIr) => ReadonlyArray<string>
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
```

- **Why `CatalogUpperBoundReq` is a breakthrough for dynamic Studio / DB agents:** Normally, loading an agent blueprint from JSON at runtime forces frameworks to erase dependencies to `any` or `unknown` (violating Foundry's `effect/no-unknown-requirements` and allowing missing runtime services to crash mid-turn). Because `bindIr` only resolves capabilities, tools, and ops registered in `acmeSdk`'s closed catalog, TypeScript computes `CatalogUpperBoundReq<Capabilities, Tools, Ops>` at compile time! Once your host server provides a `Layer` satisfying that finite union, **every valid `AgentIr` blueprint in your database is statically guaranteed to have all of its Effect services available**.

---

## Section 7: Canonical `Schema` IR (`AgentIr` and `FlowIr`)

### `MatchPatternIr` and `LeafPatternIr`

```ts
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

export const MatchPatternIr = Schema.Union([
  Schema.TaggedStruct("WildcardPat", {}),
  Schema.TaggedStruct("LeafPat", { leaf: LeafPatternIr }),
  Schema.TaggedStruct("StructPat", { fields: Schema.Record(Identifier, LeafPatternIr) }),
  Schema.TaggedStruct("TagPat", { tag: Identifier, fields: Schema.Record(Identifier, LeafPatternIr) }),
]).pipe(Schema.toTaggedUnion("_tag"))
```

- **Decidable & finite:** `MatchPatternIr` intentionally excludes regexes or arbitrary script expressions so Studio editors can render every transition guard (`formatMatchPatternIr`), `matchesPatternIr` evaluates deterministically in `O(fields)`, and `verifyFlowIr` checks target validity and wildcard/tag coverage statically.

### `FlowNodeIr`, `FlowIr`, and `AgentIr`

```ts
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
  Schema.TaggedStruct("DrainSteersNode", { to: StageId }),
  Schema.TaggedStruct("OpNode", {
    opRef: FlowOpId,
    inputs: Schema.Record(Identifier, ValueSourceIr),
    saveAs: Schema.optionalKey(Identifier),
    arms: Schema.Array(MatchArmIr).check(Schema.isMinLength(1)),
  }),
  Schema.TaggedStruct("EmitViewNode", { viewRef: ViewId, title: Schema.String, to: StageId }),
  Schema.TaggedStruct("ReleaseNode", { reason: Schema.String }),
  Schema.TaggedStruct("FinishNode", { outcome: AgentOutcome }),
]).pipe(Schema.toTaggedUnion("_tag"))

export const FlowIr = Schema.Struct({
  flowRef: FlowId,
  entry: StageId,
  maxSteps: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 256 })),
  stateOrder: Schema.Array(StageId).check(Schema.isMinLength(1)),
  states: Schema.Record(StageId, FlowNodeIr),
})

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
```

- **Pure helper suite:**
  - `projectStatechart(flowIr) -> StatechartProjection`: Deterministic projection producing `{ flowId, entry, maxSteps, nodes, edges, mermaid }` for visual Studio canvases.
  - `verifyFlowIr(flowIr, knownOpIds?) -> ReadonlyArray<string>`: Checks entry existence, target reachability, registered `OpNode.opRef` IDs, and presence of terminal `FinishNode` / `ReleaseNode` states.
  - `lowerFlowIr(flowIr, ops) -> LoopTopology`: Lowers `FlowIr` directly into Efferent's 10-opcode `CustomLoopTopology` (`AssemblePrompt`, `Infer`, `ExecuteTools`, `DrainSteers`, `EmitView`, `RecordNote`, `Finish`), including wire-invariant `ExecuteToolsNode.only` filtering and `ReleaseNode` `flowSuspendedEvent` persistence.

### `OrgIrBindError`

```ts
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

export class OrgIrBindError extends Schema.TaggedError<OrgIrBindError>()("OrgIrBindError", {
  reason: OrgIrBindErrorReason,
  message: Schema.String,
  problems: Schema.Array(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}
```

- Matchable by `_tag` via `Effect.catchTag("OrgIrBindError", ...)` and sub-dispatched via `Match.value(err.reason)`, carrying structured `problems` for Studio validation banners and underlying `Schema` decode errors as values in `cause`.

---

## Section 8: Runnable conformance kits

Every Tier-1 extensibility surface ships with a runnable `ConformanceCheck[]` kit in `@xandreed/sdk`, verified in CI against careless stubs that break one law at a time.

### `CapabilitySubject` and `capabilityConformance`

```ts
export interface CapabilitySubject<Req = never> {
  readonly name: string
  readonly build: () => AnyCapability
  readonly layer?: Layer.Layer<Req>
  readonly extraTools?: ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>
  readonly refusalCall?: {
    readonly toolName: string
    readonly params: unknown
  }
}

export const capabilityConformance: <Req = never>(
  subject: CapabilitySubject<Req>,
) => ReadonlyArray<ConformanceCheck>
```

| Check ID | Invariant verified |
| --- | --- |
| `static-inspection-purity` | `subject.build()` registers deterministic `InspectedCapabilityInfo` on `inspectAgent` across repeated builds with zero shared mutable state. |
| `cache-prefix-stability` | Zone-0 `PromptTicket.system` stays byte-identical across consecutive turns with different user requests. |
| `kleisli-outside-in-order` | Capability interceptors compose strictly between outer and inner rings while preserving the host agent's isolated `State`. |
| `value-refusal-no-throw` | *(When `refusalCall` is given)* Guardrail refusals store an `isFailure: true` `ToolResult` record via `ctx.refuse(...)` without throwing exceptions. |

### `FlowOpSubject` and `opConformance`

```ts
export interface FlowOpSubject<In = unknown, Out = unknown, Req = never> {
  readonly name: string
  readonly op: FlowOp<string, In, Out, Req>
  readonly validInput: In
  readonly invalidInput: unknown
  readonly checkOutput: (output: Out) => boolean
  readonly layer?: Layer.Layer<Req>
}

export const opConformance: <In = unknown, Out = unknown, Req = never>(
  subject: FlowOpSubject<In, Out, Req>,
) => ReadonlyArray<ConformanceCheck>
```

| Check ID | Invariant verified |
| --- | --- |
| `schema-input-rejection` | Malformed `invalidInput` fails cleanly with `AgentEngineError` (`reason: "ExecutionFailed"`). |
| `valid-execution-and-output-schema` | Valid input executes, passes output `Schema` validation, and satisfies `checkOutput`. |
| `deterministic-repeatability` | Repeated invocations leave `validInput` unmutated and produce consistent valid outputs. |

### `FlowSubject` and `flowConformance`

```ts
export interface FlowSubject<Out = unknown, Req = never> {
  readonly name: string
  readonly buildFlow: () => FlowSpec<Record<never, never>, Out, Req>
  readonly layer?: Layer.Layer<Req>
}

export const flowConformance: <Out = unknown, Req = never>(
  subject: FlowSubject<Out, Req>,
) => ReadonlyArray<ConformanceCheck>
```

| Check ID | Invariant verified |
| --- | --- |
| `static-graph-inspection` | `inspectFlow` reports `0` `unboundSlots`, `>= 1` stages, `maxTotalModelSteps >= 1`, and valid `stateDiagram-v2` Mermaid source. |
| `bounded-termination` | Under an adversarial endless tool-call stream (`maxTotalModelSteps + 6` steps), execution terminates within `maxTotalModelSteps`. |
| `tool-call-result-pairing` | Concurrent tool calls store `ToolResult` records paired 1-to-1 in exact `0..k-1` call index order ([ADR 0004](/docs/decisions/)). |
