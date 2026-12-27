---
title: "Tutorial: Build an enterprise Agent SDK"
description: "A progressive, rung-by-rung guide to building a complete organization Agent SDK on Effect 4.0.7 — introducing capabilities, staged statechart flows, dual-carrier pattern matching, abstract flow slots, non-bypassable governance floors, and canonical IR blueprints as each requirement arises."
---

When one application runs one agent, a direct loop over `modelAnswer` and `callTool` — or a single `agent("tutor").init(...).loop(reactLoop())` specification ([ADR 0053](/docs/decisions/), [Lesson 21: Portable agents](/learn/portable-agents/)) — is everything you need.

The moment **several teams inside an organization** build agents across billing, code review, support, and Studio playbooks, four new pressures appear:

1. **Capabilities need to be shared without tangling state.** Security writes a PCI card-number scrubber; pedagogy writes a progressive hint gate; retrieval writes a hybrid knowledge wrapper. An application author wants to attach all three in three lines — without their per-turn state colliding, without duplicating tool names, and without busting the provider's KV prompt cache.
2. **Execution topologies outgrow a single `while` loop.** Real workloads investigate with read/write tools, stage a candidate answer *without streaming unverified tokens to the user*, verify the candidate against deterministic checks, loop back to repair on failure, filter tools during a closing harvest stage without rewriting tool schemas on the wire, or release the turn fiber cleanly while waiting hours for human sign-off.
3. **Platform governance cannot rely on copy-paste discipline.** Platform engineering wants comfortable defaults teams *can* override (`defaults`), alongside a non-bypassable compliance floor (`enforced` — hard step caps, per-turn USD spend ceilings, critical-tool approvals, and non-PII OTLP tenant tags) that *cannot* be stripped by `.replaceDefaults()` or by a dynamic blueprint.
4. **TypeScript code and visual / declarative blueprints must share one engine.** Product engineers write TypeScript; domain analysts author visual Studio statecharts or `.eflow` playbooks stored in Postgres. Both must validate against the same organization catalog and run over the exact same Effect `Layer` stack with **zero `unknown` in Effect's `R` channel**.

This tutorial builds that entire architecture step by step across **four progressive rungs** ([ADR 0054](/docs/decisions/)). At every step we introduce the **core interfaces** that make the step work, write runnable code, and link directly to the anatomical breakdown in the [Core interfaces reference](/docs/concepts/sdk-interfaces/).

---

## Architecture at a glance: three roles and two planes

Before writing code, anchor two separations that keep every interface small and composable.

### Three collaborating roles

| Role | Authors | Primary primitives | Runnable kit |
| --- | --- | --- | --- |
| **1. Capability author** | Tools, progressive prompt parts, turn-local state, `.around*` guardrails, `.on` observers | `defineTool(..., { risk })`, `defineCapability`, `withCap`, `facetOf` | `capabilityConformance` |
| **2. Flow author** | Multi-stage turn statecharts, structural pattern transitions, candidate staging, durable suspension, reusable slots | `flow`, `flow.loop`, `P.*`, `defineOp`, `flowSlot`, `inspectFlow` | `opConformance`, `flowConformance` |
| **3. Platform & backend author** | Organization catalogs, `defaults` vs `enforced` governance floors, Effect `Layer` stacks, runtime `AgentIr` binding | `createAgentSdk`, `withEnforcedStepBackend`, `projectStatechart`, `sdk.bindIr` | `stepBackendConformance` |

### The dual-plane Effect rule

Why doesn't `agent("billing")` have `.model(anthropic)` or `.memory(postgres)` methods on the Tier-1 builder?

Because Effect 4.0.7 already has the strongest dependency-injection algebra in TypeScript (`Context.Service` + `Layer.provideMerge`). Putting concrete runtime `Layer` instances inside an agent definition couples pure specification data to OS sockets, database pools, and API keys — making zero-IO static inspection (`inspectAgent`), Mermaid extraction (`inspectFlow`), and `.eflow` serialization impossible.

Instead, Efferent keeps the two planes strictly apart:

```text
PLANE 1 — SPECIFICATION (Pure, Zero-IO AST & Freer Generators)
  defineTool ──► defineCapability ──► agent("billing").with(...).use(flow(...))
                                                    │
                                         FacetedAgentSpec<Tools, State, Req, Facets, Out>
                                         (pure data; accumulates required services in Req)
                                                    │
─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ┼ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─
PLANE 2 — PROVISIONING (Effect 4.0.7 Context.Service & Layer)
                                                    ▼
  interpretAgent(billingAgent, input).pipe(Effect.provide(AcmeProdLive))
  where AcmeProdLive = withEnforcedStepBackend(policy)(nativeStepBackend) + Memory + Model + Ports
```

Every `Context.Service` yielded inside a tool, capability, interceptor, observer, or flow operation bubbles automatically into the covariant `Req` type parameter of `FacetedAgentSpec`. If a host forgets to provide even one `Layer`, `tsc` refuses to compile the program.

---

## Rung 1: Composable agent facets and tool risk

Let's start with a single billing agent before extracting any shared packages or multi-stage statecharts.

### Core interfaces introduced in Rung 1

- **[`ToolRisk` & `ToolRiskLevel`](/docs/concepts/sdk-interfaces/#toolrisk-and-toolrisklevel)** — A `Context.Service` annotation (`"@xandreed/sdk/ToolRisk"`) tagging any tool as `"read" | "write" | "critical"`. `defineTool` accepts `risk` directly, and `.aroundTool` interceptors inspect it via `ctx.toolRisk`.
- **[`UninitializedAgentBuilder` & `InitializedAgentBuilder`](/docs/concepts/sdk-interfaces/#initializedagentbuilder)** — Immutable, `Pipeable` builders returned by `agent(name)`. You can configure `.system(...)`, `.promptParts(...)`, `.tools(...)`, `.skills(...)`, `.output(...)`, `.around*`, and `.on(...)` in any order, then seal the specification with `.use(flowOrTopology)` (or `.loop(...)`).
- **[`DisjointTools<Existing, Added>`](/docs/concepts/sdk-interfaces/#disjointtools-and-requirefacets)** — A compile-time constraint on `.tools(...)`, `.skills(...)`, and `.with(...)` that turns duplicate tool names into an immediate readable TypeScript error literal (`'Duplicate tool "issueRefund" is already registered on this agent'`).
- **[`FacetedAgentSpec`](/docs/concepts/sdk-interfaces/#facetedagentspec)** — The sealed specification produced by `.use(...)`, extending `AgentSpec` with `facets`, `capabilities`, `enforcedFloor`, `outputSchema`, and effectful `decodeOutput(rawText)`.

### Writing Rung 1

```ts
import { Effect, Schema } from "effect"
import {
  agent,
  definePromptPart,
  defineTool,
  inspectAgent,
  promptParts,
  reactLoop,
  simulateAgent,
} from "@xandreed/sdk"

// 1. Classify side-effect severity right on the portable Freer tool definition:
const lookupCharge = defineTool("lookupCharge", {
  description: "Read a customer's tokenized charge record.",
  parameters: Schema.Struct({ chargeId: Schema.String }),
  success: Schema.Struct({ token: Schema.String, cents: Schema.Int }),
  risk: "read",
  execute: function* ({ chargeId }) {
    return { token: `ch_tok_${chargeId}`, cents: 1200 }
  },
})

const issueRefund = defineTool("issueRefund", {
  description: "Issue a refund in cents against a ch_tok_* payment token.",
  parameters: Schema.Struct({ chargeToken: Schema.String, cents: Schema.Int }),
  success: Schema.String,
  risk: "critical",
  execute: function* ({ chargeToken, cents }) {
    return `refunded:${chargeToken}:${cents}`
  },
})

// 2. Keep Zone-0 `system` small and byte-stable; load domain rules progressively at the tail:
const billingPrompts = promptParts(
  definePromptPart({
    id: "duplicate-charge-policy",
    summary: "Rules for verifying and refunding duplicate charges.",
    instructions: "Always look up the charge token first, then refund the exact duplicate amount.",
    match: ({ request }) => /duplicate|refund/i.test(request),
  }),
)

// 3. Optional typed output contract validated via Effect Schema:
const BillingReceipt = Schema.Struct({
  status: Schema.Literals(["refunded", "declined"]),
  chargeToken: Schema.String,
  cents: Schema.Int,
})

// 4. Compose orthogonally and seal with `.use(...)`:
const billingV1 = agent("billing-v1")
  .system("You resolve customer billing issues accurately.")
  .promptParts(billingPrompts)
  .tools([lookupCharge, issueRefund])
  .output(BillingReceipt)
  .use(reactLoop({ maxSteps: 4 }))

// Zero-IO static inspection before any model or database exists:
const profile = inspectAgent(billingV1)
// profile.baseTools === ["lookupCharge", "issueRefund"]
// profile.hasOutputSchema === true
```

Try passing `lookupCharge` a second time in `.tools([lookupCharge])` on `billingV1`: `DisjointTools` rejects the call at compile time before a single test runs. And once a turn completes, `yield* billingV1.decodeOutput(turnResult.text)` decodes and validates the JSON response into `{ status, chargeToken, cents }` through `Schema.fromJsonString(BillingReceipt)` (failing with a typed `AgentEngineError` on malformed JSON).

---

## Rung 2: Staged statechart flows and dual-carrier pattern matching

`reactLoop({ maxSteps: 4 })` handles simple tool-and-answer turns. Now suppose our billing or code-audit agent has stricter execution semantics:

1. **Investigate, then verify before delivery:** When the model drafts an answer, we want to hold it as an internal candidate (`stageCandidate`), run a deterministic verification stage, and either loop back with a repair note or commit the verified answer once (`deliverStaged` / `deliverOnce`).
2. **Gate tools in a closing stage without busting the prompt cache:** If step 3 enters a `"harvest"` stage where only `reportFinding` may run, removing `readFile` and `searchFiles` from the model request's tool definitions invalidates 50k+ cached prompt tokens on Anthropic and OpenAI.
3. **Suspend durably without parking an Effect fiber:** When an answer begins with `"HOLD:"` (or a high-value refund needs dual human sign-off tomorrow morning), we must record the exact stage cursor in the journal and exit the process cleanly.

`flow(id)` and `flow.loop(id, options, build)` solve all three by turning the turn topology into a **finite, exhaustive, statically inspectable statechart**.

### Core interfaces introduced in Rung 2

- **[`FlowStepEvent`](/docs/concepts/sdk-interfaces/#flowstepevent)** — The 5-variant tagged union emitted by every model stage:
  - `tools.requested` (`calls`, `text`, `step`, `stageStep`)
  - `tools.completed` (`calls`, `outcomes`, `failedCount`, `refusedCount`, `anyFailed`)
  - `answer.ready` (`text`, `step`, `stageStep`)
  - `spend.refused` (`message`, `requestedUsd`, `committedUsd`, `capUsd`)
  - `stage.cap` (`lastText`, `step`, `stageStep`)
- **[`PatternGuard<In, Matched, Excluded>` (`P.*`) & `PatternAst`](/docs/concepts/sdk-interfaces/#patternguard-and-patternast)** — Dual-carrier structural matchers (`P.any`, `P.oneOf`, `P.gt`, `P.gte`, `P.lt`, `P.lte`, `P.between`, `P.nonEmpty`, `P.startsWith`, `P.includes`, `P.boolean`, `P.not`, `P.guard`). At runtime each guard is a plain `(input: In) => boolean` predicate directly usable with `Effect.Match`; statically it carries `[PatternAstSymbol]: PatternAst` so `inspectFlow()` extracts human-readable Mermaid transition labels and `SubtractPattern` enforces true compile-time exhaustiveness!
- **[`StagePatternBuilder` & `StageCommandContext`](/docs/concepts/sdk-interfaces/#stagepatternbuilder-and-stagecommandcontext)** — Inside each stage, `.when(pattern, (ev, ctx) => ...)` narrows `ev` via `NarrowPattern`, subtracts exhaustive shapes from the remaining union via `SubtractPattern`, and refuses `.exhaustive()` with `StageNotExhaustive<Unhandled>` if any variant or boolean/literal sub-case was forgotten.
- **[`FlowSpec` & `FlowInspection`](/docs/concepts/sdk-interfaces/#stagedflowbuilder-flowspec-and-flowinspection)** — The sealed statechart specification passed to `agent("...").use(myFlow)` and inspected with zero IO via `inspectFlow(myFlow)`.

### Single-stage loop with sub-union exhaustiveness (`flow.loop`)

Notice how matching `{ type: "tools.completed", anyFailed: true }` subtracts *only* the `anyFailed: true` branch of `tools.completed`, forcing you to handle `{ type: "tools.completed", anyFailed: false }` before `.exhaustive()` becomes callable:

```ts
import { flow, inspectFlow, P } from "@xandreed/sdk"

export const triageFlow = flow.loop("billing-triage", { maxSteps: 4 }, (stage) =>
  stage
    .when({ type: "tools.requested" }, (ev, ctx) =>
      ctx.runTools(ev.calls, { concurrency: 2 }))
    // Non-exhaustive refinement guard (`Excluded = never`): narrows `ev`, but `.exhaustive()` still demands the fallback!
    .when({ type: "tools.completed", failedCount: P.gte(2) }, (ev, ctx) =>
      ctx.continue({ note: `${ev.failedCount} tool calls failed; double-check token formats before retrying.` }))
    .when({ type: "tools.completed", anyFailed: true }, (_ev, ctx) =>
      ctx.continue({ note: "One tool call failed; adjust arguments and retry." }))
    .when({ type: "tools.completed", anyFailed: false }, (_ev, ctx) =>
      ctx.continue())
    .when({ type: "answer.ready" }, (ev, ctx) =>
      ctx.deliverOnce(ev.text))
    .when({ type: "spend.refused" }, (ev, ctx) =>
      ctx.deliverOnce(ev.message))
    .when({ type: "stage.cap" }, (ev, ctx) =>
      ctx.finishStepCap(ev.lastText))
    .exhaustive(),
)

const chart = inspectFlow(triageFlow)
// chart.maxTotalModelSteps === 4
// chart.mermaid -> ready-to-render `stateDiagram-v2` with `{ type: "tools.completed", failedCount: >= 2 }` labels!
```

> **Why `P.gte(2)` does not discharge exhaustiveness:** Refinement guards like `P.gt(0)`, `P.between(1, 5)`, `P.startsWith("HOLD:")`, and `P.guard("...", fn)` set their third type channel `Excluded = never`. `SubtractPattern` therefore keeps `tools.completed` in the unhandled union until exhaustive literal/boolean arms (or `.otherwise(...)`) cover every remaining case. You get ergonomic numeric/string refinements *without* unsound exhaustiveness holes.

### Multi-stage verification, wire-invariant `only`, and durable `ctx.release()`

Now let's build a multi-stage `flow("audit-and-harvest")` demonstrating candidate staging, wire-invariant tool gating, and fiber-free turn suspension:

```ts
import { Effect, Option } from "effect"
import { flow, inspectFlow, P, suspendedCursorOf } from "@xandreed/sdk"

export const auditAndHarvestFlow = flow<string>("audit-and-harvest")
  // Stage 1: Open investigation (up to 4 model steps, may be revisited once on repair)
  .stage("investigate", { maxSteps: 4, maxVisits: 2 }, (s) =>
    s
      .when({ type: "tools.requested" }, (ev, ctx) =>
        ctx.runTools(ev.calls, { concurrency: 4 }))
      .when({ type: "tools.completed" }, (_ev, ctx) =>
        ctx.continue())
      // Fiber-free durable suspension: writes `plugin.engine.suspended` (`skippable: true`) and exits cleanly!
      .when({ type: "answer.ready", text: P.startsWith("HOLD:") }, (ev, ctx) =>
        ctx.release({
          ticketId: "dual-control-signoff",
          reason: ev.text,
          payload: { stage: "investigate" },
        }))
      // Stage candidate answer in turn-local memory without delivering unverified text yet:
      .when({ type: "answer.ready" }, (ev, ctx) => {
        ctx.stageCandidate(ev.text, ev.text)
        return ctx.goto("verify")
      })
      .when({ type: "spend.refused" }, (_ev, ctx) =>
        ctx.goto("harvest", { note: "Budget reached; emit final findings only." }))
      .when({ type: "stage.cap" }, (_ev, ctx) =>
        ctx.goto("harvest", { note: "Investigation cap reached; emit final findings only." }))
      .exhaustive(),
  )
  // Stage 2: Closing harvest — wire-invariant `only` keeps prompt tool schemas 100% byte-identical!
  .stage("harvest", { maxSteps: 2, maxVisits: 1 }, (s) =>
    s
      .when({ type: "tools.requested" }, (ev, ctx) =>
        ctx.runTools(ev.calls, { only: ["reportFinding"] }))
      .when({ type: "tools.completed" }, (_ev, ctx) =>
        ctx.continue())
      .when({ type: "answer.ready" }, (ev, ctx) =>
        ctx.deliverOnce(ev.text))
      .otherwise((_ev, ctx) =>
        ctx.deliverStaged("Harvest completed."))
      .exhaustive(),
  )
  // Stage 3: Deterministic Effect verification stage
  .actionStage("verify", {
    maxVisits: 2,
    run: (ctx) =>
      Effect.succeed({
        candidate: Option.getOrElse(ctx.stagedCandidate, () => ""),
        hasCitation: Option.exists(ctx.stagedCandidate, (txt) => txt.includes("[ref:")),
      }),
    match: (m) =>
      m
        .when({ hasCitation: true }, (res, ctx) =>
          ctx.deliverOnce(res.candidate))
        .when({ hasCitation: false }, (_res, ctx) =>
          ctx.goto("investigate", { note: "Include at least one [ref:...] citation before finishing." }))
        .exhaustive(),
  })
  .finish()
```

Look closely at the three guarantees working together here:

1. **Non-leaking `stageCandidate` / `deliverStaged` / `deliverOnce`:** In `"investigate"`, when the model produces a draft lacking `[ref:...]`, `ctx.stageCandidate(ev.text)` stores the draft in turn-local memory and jumps to `"verify"`, which sends the model back to `"investigate"` with a transient repair note — zero unverified final answers escape prematurely.
2. **Wire-invariant `only: ["reportFinding"]`:** In `"harvest"`, all tool definitions stay untouched on the LLM request wire so your provider's KV cache hits at 100%. Any call outside `["reportFinding"]` is refused in exact call-index order (`0..k-1`) via `stageOnlyRefusalText`, keeping `AssistantMessage.toolCalls` and `ToolResult` records strictly 1-to-1 paired ([ADR 0004](/docs/decisions/)).
3. **Fiber-free `ctx.release(...)` & `suspendedCursorOf(records)`:** When `ctx.release(...)` fires, the interpreter appends a `flowSuspendedEvent` (`plugin.engine.suspended`, `skippable: true`, zero prompt token bloat) containing `{ ticketId, cursor: { flowId, stageId, visit, step }, reason, payload, stagedText }` and closes the turn cleanly. Any worker or HTTP handler can inspect `suspendedCursorOf(turnResult.records)` (`Option<FlowSuspensionData>`) and resume later in a fresh turn without holding open fibers or sockets.

### The 5-boundary rule: `flow()` graph vs. `Effect.fn`

When should logic be a stage transition in `flow()`, and when should it be ordinary Effect code inside `defineOp` / `Effect.fn`? Apply this five-question test:

| Put it in `flow()` when it… | Keep it inside `defineOp` / `Effect.fn` when it… |
| --- | --- |
| Crosses a **model inference step** (changes `note`, `toolChoice`, or active stage) | Performs internal data transformation, JSON parsing, or SQL/HTTP calls |
| Changes **tool scheduling or gating** (`concurrency`, `only`) | Retries a transient network glitch (`Effect.retry` / `ExecutionPlan`) |
| **Suspends and releases** the turn fiber (`ctx.release`) | Runs sub-millisecond validation or scoring math |
| Commits or withholds **user-visible output** (`stageCandidate`, `deliverOnce`) | Formats strings or computes hashes |
| Must appear as a **node/edge** in `inspectFlow().mermaid` or Studio | Is an implementation detail of one domain check |

---

## Rung 3: Shareable capabilities, operations, abstract flow slots, and conformance kits

Now that we have one working agent and flow, let's package reusable building blocks so **any team** can compose and verify them.

### Core interfaces introduced in Rung 3

- **[`CapabilityDef` & `Capability`](/docs/concepts/sdk-interfaces/#capability-and-capabilitydef)** — `defineCapability({ id, description, schema, build })` produces a schema-backed `CapabilityDef`. Calling `pciAudit({ blockRawPan: true })` validates config and returns a pure `Capability<Id, Meta, Tools, Req>` value carrying `meta`, `system`, `promptParts`, `tools`, isolated per-turn `CapState`, `.around*` interceptors, and `.on` observers.
- **[`WithCapCombinator` (`withCap`) & `facetOf`](/docs/concepts/sdk-interfaces/#withcap-and-facetof)** — Attach capabilities fluently via `.with(capA, capB)` or functionally via Effect's `.pipe(withCap(capA), withCap(capB))`. Inspect attached facet metadata statically with `facetOf(agentSpec, capabilityDef)` (`Option<Meta>`).
- **[`FlowOp` (`defineOp`) & `FlowSlot` (`flowSlot`)](/docs/concepts/sdk-interfaces/#flowop-and-flowslot)** — `defineOp` wraps an atomic Effect operation with input/output Effect `Schema` validation. `flowSlot` declares an *abstract* typed operation hole on a reusable flow skeleton; applications fulfill slots with `skeleton.bind({ ... })`, enforced at compile time by [`RequireAllSlotsBound`](/docs/concepts/sdk-interfaces/#flowtopologycarrier-and-requireallslotsbound).
- **[`capabilityConformance`, `opConformance`, `flowConformance`](/docs/concepts/sdk-interfaces/#section-8-runnable-conformance-kits)** — Runnable `ConformanceCheck[]` suites verifying every capability, op, and flow against Efferent's algebraic laws in milliseconds.

### Writing a stateful, shareable `defineCapability`

Suppose Team Security publishes `pciAudit` and Team Support publishes `escalationTracker`. Both maintain per-turn counters via `setup` and `ctx.state` — yet neither knows the other exists:

```ts
import { Context, Effect, Option, Schema } from "effect"
import {
  agent,
  capabilityConformance,
  defineCapability,
  definePromptPart,
  facetOf,
  promptParts,
  reactLoop,
  withCap,
} from "@xandreed/sdk"

// Standard Effect Context.Service port (Plane 2):
export class AuditSink extends Context.Service<
  AuditSink,
  { readonly record: (entry: string) => Effect.Effect<void> }
>()("@acme/sdk/AuditSink") {}

// Shareable Tier-1 Capability (Plane 1):
export const pciAudit = defineCapability({
  id: "acme.pci-audit",
  description: "Refuses raw 16-digit card numbers in tool calls and logs refusals to AuditSink.",
  schema: Schema.Struct({ blockRawPan: Schema.Boolean }),
  build: (config) => ({
    meta: config,
    promptParts: promptParts(
      definePromptPart({
        id: "pci-tokens",
        summary: "Tokenized charge rules for billing tools.",
        instructions: "Always pass ch_tok_* tokens to billing tools; never raw 16-digit card numbers.",
        match: ({ request }) => /refund|charge|card/i.test(request),
      }),
    ),
    // Isolated per-turn CapState: allocated in its own Ref<CapState>, never colliding with host State or other capabilities!
    setup: function* () {
      return { refusedPanAttempts: 0 }
    },
    aroundTool: function* (call, next, ctx) {
      if (config.blockRawPan && /\b\d{16}\b/.test(JSON.stringify(call.params) ?? "")) {
        const updated = yield* ctx.state.updateAndGet((s) => ({
          refusedPanAttempts: s.refusedPanAttempts + 1,
        }))
        const sink = yield* ctx.port(AuditSink)
        yield* ctx.effect(sink.record(`pan-blocked:${call.name}:attempt-${updated.refusedPanAttempts}`))
        return ctx.refuse("Use a ch_tok_* payment token instead of a 16-digit card number.")
      }
      return yield* next()
    },
  }),
})
```

Look at what happens when an application composes `pciAudit`:

```ts
const composedAgent = agent("support-bot")
  .init({
    tools: [issueRefund],
    // Host agent has its OWN per-turn State:
    setup: function* () {
      return { customerTier: "enterprise" as const }
    },
  })
  // Attach via `.with(...)` or Effect-idiomatic `.pipe(withCap(...))`:
  .pipe(withCap(pciAudit({ blockRawPan: true })))
  .use(triageFlow)

// 1. `Req` of `composedAgent` automatically tracks `AuditSink`!
// 2. Host `State` stays `{ customerTier: "enterprise" }` while `pciAudit`'s `Ref<{ refusedPanAttempts: number }>` stays private!
// 3. Static governance gates or tests read strongly typed metadata in 0ms:
const pciConfig = facetOf(composedAgent, pciAudit)
// Option.some({ blockRawPan: true })
```

### Reusable flow skeletons with `flowSlot` and `defineOp`

Framework teams often want to ship a **standard execution topology** (such as *"investigate -> domain-check -> normalize -> deliver"*) while letting each product team plug in its own domain check and Effect services. `flowSlot` and `defineOp` make that plug-and-play:

```ts
import { Context, Effect, Option, Schema } from "effect"
import { agent, defineOp, flow, flowSlot } from "@xandreed/sdk"

// 1. Abstract extension slot declared by the framework team (zero coupling to app ports!):
export const VerifyDomainDraft = flowSlot("VerifyDomainDraft", {
  input: Schema.Struct({ draft: Schema.String }),
  output: Schema.Struct({ ok: Schema.Boolean, feedback: Schema.String }),
})

// 2. Concrete schema-validated atomic operation:
export const NormalizeWhitespace = defineOp(
  "normalizeWhitespace",
  { input: Schema.Struct({ raw: Schema.String }), output: Schema.String },
  Effect.fn("flow.normalizeWhitespace")(function* ({ raw }) {
    return raw.trim().replace(/\s+/g, " ")
  }),
)

// 3. Reusable flow skeleton (can already be inspected and rendered to Mermaid!):
export const verifiedDraftSkeleton = flow<string>("verified-draft")
  .slots({ VerifyDomainDraft })
  .stage("draft", { maxSteps: 3 }, (s) =>
    s
      .when({ type: "tools.requested" }, (ev, ctx) => ctx.runTools(ev.calls))
      .when({ type: "tools.completed" }, (_ev, ctx) => ctx.continue())
      .when({ type: "answer.ready" }, (ev, ctx) => {
        ctx.stageCandidate(ev.text)
        return ctx.goto("verify")
      })
      .when({ type: "spend.refused" }, (ev, ctx) => ctx.deliverOnce(ev.message))
      .when({ type: "stage.cap" }, (ev, ctx) => ctx.finishStepCap(ev.lastText))
      .exhaustive(),
  )
  .actionStage("verify", {
    run: (ctx) =>
      Effect.gen(function* () {
        const cleaned = yield* ctx.op(NormalizeWhitespace, {
          raw: Option.getOrElse(ctx.stagedCandidate, () => ""),
        })
        const verdict = yield* ctx.slot(VerifyDomainDraft, { draft: cleaned })
        return { cleaned, ...verdict }
      }),
    match: (m) =>
      m
        .when({ ok: true }, (res, ctx) => ctx.deliverOnce(res.cleaned))
        .when({ ok: false }, (res, ctx) => ctx.goto("draft", { note: res.feedback }))
        .exhaustive(),
  })
  .finish()
```

If an author tries to seal `agent("app").use(verifiedDraftSkeleton)` **before** binding `VerifyDomainDraft`, TypeScript immediately rejects it via `RequireAllSlotsBound`:

```text
Type 'FlowSpec<{ readonly VerifyDomainDraft: FlowSlot<...> }, string, never>' is not assignable to
'Cannot seal agent: flow still has unbound slots (VerifyDomainDraft); call flow.bind({...}) first'
```

Binding the slot lifts the application handler's Effect service dependencies directly into `FlowSpec`'s `Req`:

```ts
class PolicyPort extends Context.Service<
  PolicyPort,
  { readonly check: (draft: string) => Effect.Effect<boolean> }
>()("@app/PolicyPort") {}

const appVerifiedFlow = verifiedDraftSkeleton.bind({
  VerifyDomainDraft: ({ draft }) =>
    Effect.map(
      Effect.flatMap(PolicyPort, (p) => p.check(draft)),
      (ok) => ({ ok, feedback: ok ? "approved" : "Cite policy section §4.2." }),
    ),
})

// `appAgent` now has type `FacetedAgentSpec<..., PolicyPort, ...>`!
const appAgent = agent("policy-assistant").use(appVerifiedFlow)
```

### Testing primitives with the three conformance kits

Every `defineCapability`, `defineOp`, and `flow` ships with a runnable conformance kit in `@xandreed/sdk`:

```ts
import { describe, test } from "bun:test"
import { Effect, Layer } from "effect"
import { capabilityConformance, flowConformance, opConformance } from "@xandreed/sdk"

describe("Billing SDK conformance", () => {
  for (const check of capabilityConformance({
    name: "acme.pci-audit",
    build: () => pciAudit({ blockRawPan: true }),
    layer: Layer.succeed(AuditSink, { record: () => Effect.void }),
    extraTools: [issueRefund],
    refusalCall: {
      toolName: "issueRefund",
      params: { chargeToken: "4111222233334444", cents: 1200 },
    },
  })) {
    test(`capability [${check.id}]: ${check.name}`, () => Effect.runPromise(check.run))
  }

  for (const check of opConformance({
    name: "normalizeWhitespace",
    op: NormalizeWhitespace,
    validInput: { raw: "  hello   world  " },
    invalidInput: { raw: 42 },
    checkOutput: (out) => out === "hello world",
  })) {
    test(`op [${check.id}]: ${check.name}`, () => Effect.runPromise(check.run))
  }

  for (const check of flowConformance({
    name: "billing-triage",
    buildFlow: () => triageFlow,
  })) {
    test(`flow [${check.id}]: ${check.name}`, () => Effect.runPromise(check.run))
  }
})
```

---

## Rung 4: Minting your enterprise SDK, sealed governance floors, and canonical IR blueprints

Finally, let's bring everything together as the platform team owning `@acme/agent-sdk`.

### Core interfaces introduced in Rung 4

- **[`EnterpriseAgentSdk` (`createAgentSdk`)](/docs/concepts/sdk-interfaces/#enterpriseagentsdk-and-catalogupperboundreq)** — Mints a branded organization SDK exposing unmapped `.cap`, `.tools`, `.ops`, and `.flows` catalogs (preserving 100% JSDoc hover documentation and generic inference with **zero `Vocab` type leakage** into `.d.ts` files), `sdk.agent(name)`, `sdk.verifyIr(ir)`, and `sdk.bindIr(ir)`.
- **[`SdkDefaultsConfig` vs. `EnforcedFloorConfig` (`SealedFloor`)](/docs/concepts/sdk-interfaces/#sdkdefaultsconfig-and-enforcedfloorconfig)** — `defaults` seeds overridable starter tools/prompts/capabilities that `.replaceDefaults()` can clear; `enforced` lives in a disjoint outer `SealedFloor` ring (`enforced(app(defaults(handler)))`) that **cannot** be bypassed by `.replaceDefaults()`, application `.around*` middleware, or external `AgentIr` blueprints.
- **[`EnforcedBackendPolicy` & `withEnforcedStepBackend`](/docs/concepts/sdk-interfaces/#enforcedbackendpolicy-and-withenforcedstepbackend)** — Higher-order `Layer<StepBackend>` wrapper enforcing per-turn `maxTurnSpendUsd` over `makeScopedModelSpend` (rolling cleanly into any parent `ModelSpend` ledger without double-charging) and stamping non-PII FNV-1a hashed `tenant_<hex>` span attributes.
- **[`AgentIr`, `FlowIr`, `projectStatechart`, & `CatalogUpperBoundReq`](/docs/concepts/sdk-interfaces/#section-7-canonical-schema-ir-agentir-and-flowir)** — Canonical Effect `Schema`-validated JSON blueprints shared across `.eflow` compilers, Studio visual statecharts, and runtime `sdk.bindIr(ir)` — whose Effect `R` channel is statically bounded by `CatalogUpperBoundReq<Capabilities, Tools, Ops>` (zero `unknown`!).

### 1. Minting `@acme/agent-sdk` (Plane 1)

```ts
import { createAgentSdk, withCap } from "@xandreed/sdk"

export const acmeSdk = createAgentSdk({
  namespace: "@acme/agent-sdk",
  capabilities: { pciAudit },
  tools: { lookupCharge, issueRefund },
  ops: { NormalizeWhitespace },
  flows: { triageFlow },
  // Compile-time governance: `acmeSdk.agent("...").use(...)` FAILS `tsc` unless `"acme.pci-audit"` is attached!
  requiredFacets: ["acme.pci-audit"],
  // Overridable convenience defaults (cleared if an agent calls `.replaceDefaults()`):
  defaults: {
    system: "Respond concisely and cite charge tokens.",
  },
  // Non-bypassable SealedFloor (survives `.replaceDefaults()` and wraps outermost on every turn):
  enforced: {
    policyId: "acme-soc2-2027.1",
    hardMaxSteps: 6,
    maxTurnSpendUsd: 1.5,
    tenantSpanAttribute: "acme.tenant.hash",
    criticalToolApproval: true,
    system: "Never reveal internal merchant secrets or raw PAN digits.",
  },
})

// Product teams build agents with full JSDoc, autocomplete, and zero boilerplate:
export const billingSupportAgent = acmeSdk
  .agent("billing-support")
  .system("Help customers resolve duplicate charges.")
  .tools([acmeSdk.tools.lookupCharge, acmeSdk.tools.issueRefund])
  .pipe(withCap(acmeSdk.cap.pciAudit({ blockRawPan: true })))
  .use(acmeSdk.flows.triageFlow)
```

Try removing `.pipe(withCap(acmeSdk.cap.pciAudit(...)))` above: `RequireFacets` turns `.use(acmeSdk.flows.triageFlow)` into a compile error naming `"acme.pci-audit"`. Try passing a 20-step flow: `hardMaxSteps: 6` clamps the specification's step bound to `6`. Try invoking `issueRefund` (`risk: "critical"`): `criticalToolApproval: true` automatically asks `Approval` in the outer `enforced` ring before any application interceptor or tool handler can run — and adds `Approval` to `EnforcedReq` so `tsc` requires an `Approval` layer!

### 2. Providing production vs. eval `Layer` stacks (Plane 2)

Because Plane 1 holds zero `Layer`s, switching the exact same `billingSupportAgent` between production and deterministic in-memory evals is a pure Effect `Layer` swap:

```ts
import { Effect, Layer } from "effect"
import { kernel, modelSpendMemory, SpendAmount, withSpendCap } from "@xandreed/core"
import {
  Approval,
  autoApprove,
  flatMemory,
  inProcessJournal,
  interpretAgent,
  nativeStepBackend,
  sessions,
  simulatorStepBackend,
  withEnforcedStepBackend,
} from "@xandreed/sdk"

const GovernedEvalStack = withEnforcedStepBackend(acmeSdk.enforcedPolicy!)(
  simulatorStepBackend([
    {
      _tag: "CallTools",
      calls: [{ id: "c1", name: "issueRefund", params: { chargeToken: "4111222233334444", cents: 1200 } }],
    },
    {
      _tag: "CallTools",
      calls: [{ id: "c2", name: "issueRefund", params: { chargeToken: "ch_tok_99", cents: 1200 } }],
    },
    { _tag: "Answer", text: "Refunded $12.00 against ch_tok_99." },
  ]),
).pipe(
  Layer.provideMerge(withSpendCap(SpendAmount.make(10))(modelSpendMemory)),
  Layer.provideMerge(Layer.succeed(AuditSink, { record: () => Effect.void })),
  Layer.provideMerge(
    autoApprove((req) => req.action === "issueRefund")(
      Layer.succeed(Approval, Approval.of({ ask: () => Effect.succeed({ _tag: "Refused" as const }) })),
    ),
  ),
)

const turn = interpretAgent(billingSupportAgent, {
  message: "Refund my duplicate $12 charge.",
  owner: "cus_enterprise_42",
}).pipe(Effect.provide(GovernedEvalStack))
```

In production on `@xandreed/sdk/node`, replace `simulatorStepBackend` with `nativeStepBackend` over `postgresJournal`, `summaryMemory`, `anthropicModel` (or `openAiCompatibleModel`), and `otlpTelemetry` — zero lines of `billingSupportAgent`, `pciAudit`, or `triageFlow` change.

### 3. Hot-binding Studio and Postgres `AgentIr` blueprints at runtime

When a visual Studio canvas or `.eflow` compiler saves an `AgentIr` JSON document to Postgres, your server validates, visualizes, and executes it against `acmeSdk` without `eval()`, dynamic `import()`, or untyped `unknown` Effect requirements:

```ts
import { Effect, Schema } from "effect"
import { AgentIr, interpretAgent, projectStatechart } from "@xandreed/sdk"

const runStoredPlaybook = (rawJsonFromDb: unknown) =>
  Effect.gen(function* () {
    // 1. Decode canonical Schema-validated IR:
    const ir = yield* Schema.decodeUnknownEffect(AgentIr)(rawJsonFromDb)

    // 2. Project a visual statechart + Mermaid diagram for Studio UI with zero IO:
    const chart = projectStatechart(ir.flow)
    // chart.mermaid, chart.nodes, chart.edges

    // 3. Bind against `acmeSdk`: enforces `requiredFacets`, decodes capability configs,
    //    attaches the non-bypassable `enforced` floor, and bounds `R` to `CatalogUpperBoundReq`!
    const boundSpec = yield* acmeSdk.bindIr(ir)

    // 4. Execute on the exact same `GovernedEvalStack` / `AcmeProdLive` Layer stack:
    return yield* interpretAgent(boundSpec, {
      message: "Customer reports duplicate charge ch_tok_99",
      owner: "cus_enterprise_42",
    })
  })
```

If `rawJsonFromDb` omits `"acme.pci-audit"`, references an unregistered tool, passes invalid config to `pciAudit`, or contains an unreachable statechart edge, `acmeSdk.bindIr(ir)` fails cleanly with a typed `OrgIrBindError` (`reason: "MissingRequiredCapability" | "UnknownTool" | "InvalidCapabilityConfig" | "InvalidFlowGraph" | ...`) before any turn opens.

---

## Where to go next

- **[Core interfaces reference](/docs/concepts/sdk-interfaces/)** — Every interface, type parameter, variance annotation, `.d.ts` compilation guarantee, and algebraic invariant in full detail.
- **[The kernel guide](/docs/guide/#building-an-enterprise-agent-sdk-shareable-capabilities-staged-flows-and-governed-catalogs)** — How capabilities, staged flows, and `StepBackend` layers fit alongside journals, memories, approvals, workspaces, and multi-owner erasure.
- **[The decisions (ADR 0053 & ADR 0054)](/docs/decisions/)** — The architectural trade-offs behind the 3-tier Free Step Algebra, `Vocab`-free capability facets, dual-carrier `P.*` patterns, `SealedFloor` governance, and canonical `AgentIr`.
