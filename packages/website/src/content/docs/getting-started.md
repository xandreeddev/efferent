---
title: Getting started
description: Install Efferent, write your first durable agent, and copy production setup recipes for models, Postgres, memory, workspaces, portable specs, and internal Agent SDKs.
---

Efferent is an Effect-native agent framework and SDK builder for Browser, Node
24, and Bun. A small kernel holds what every agent has (a journal, sessions,
events, and a spend ledger), while every workflow capability is a plain Effect
`Layer` you can replace or wrap.

## Install

```sh
npm install effect @xandreed/core @xandreed/sdk
```

Install `effect` (4.0.7 or a later 4.x) and `@xandreed/core` beside the sdk so
the packages and your application share one copy of each. `@xandreed/core` and
`@xandreed/sdk` run anywhere, a browser included; the parts that need Node or
Bun (journals on disk or in Postgres, model providers and embedders, a disk
workspace and a shell, a media folder, SSE peers, OTLP export) live on
`@xandreed/sdk/node`.

This guide follows version `0.31.0`.

## A first program

This agent keeps its conversation in a folder, sends the whole conversation
to the model, and runs tools on request. Each reservation must fit within
ten cents of total spend for this run. A provider bill above the estimate
can take the final spend over that limit.

```ts
import { Config, Effect, Layer, Schema } from "effect"
import { kernel, modelSpendMemory, Sessions } from "@xandreed/core"
import type { SessionId } from "@xandreed/core"
import { agent, defineTool, flatMemory, interpretAgent, nativeStepBackend, reactLoop, recoverTurns, sessions } from "@xandreed/sdk"
import { directoryJournal, openAiCompatibleModel } from "@xandreed/sdk/node"

const add = defineTool("add", {
  description: "Add two numbers.",
  parameters: Schema.Struct({ a: Schema.Number, b: Schema.Number }),
  success: Schema.Number,
  execute: function* ({ a, b }) {
    return a + b
  },
})

const calculator = agent("first-program")
  .system("Use a tool when it helps.")
  .tools([add])
  .use(reactLoop({ maxSteps: 4 }))

const MODEL = "gpt-5-mini"
const model = Layer.unwrap(Effect.map(Config.Redacted("OPENAI_API_KEY"), (apiKey) => openAiCompatibleModel({
  model: MODEL,
  baseUrl: "https://api.openai.com/v1",
  apiKey,
  maxOutputTokens: 1024,
  outputField: "max_completion_tokens",
  spend: { prices: { [MODEL]: { input: 0.25, output: 2 } }, caps: { total: 0.1 } },
})))

const turn = (conversation: SessionId, message: string) =>
  Effect.map(interpretAgent(calculator, { session: conversation, message }), (result) =>
    result.outcome === "step-cap" && result.text === "" ? "I stopped after 4 steps." : result.text,
  )

const program = (message: string) => Effect.gen(function* () {
  yield* recoverTurns
  const conversations = yield* Sessions
  const [first] = yield* conversations.list
  const conversation = first === undefined ? yield* conversations.create({ owner: "first-program" }) : first.id
  return yield* turn(conversation, message)
})

const stack = (directory: string) => nativeStepBackend.pipe(
  Layer.provideMerge(Layer.merge(flatMemory, model)),
  Layer.provideMerge(sessions()),
  Layer.provideMerge(directoryJournal({ directory })),
  Layer.provideMerge(Layer.merge(kernel(), modelSpendMemory)),
)
```

Run it with `OPENAI_API_KEY` set on Node 24 or Bun:

```ts
const reply = await Effect.runPromise(program(process.argv[2] ?? "What is 2 + 3?").pipe(Effect.provide(stack(".agent"))))
console.log(reply)
```

What each part does:

- **The agent and its tool** (`defineTool` and `agent("first-program")`) are
  pure data and `function*` generators with zero storage or engine imports:
  `reactLoop({ maxSteps: 4 })` specifies the step topology, and `calculator`
  stays unchanged whatever `StepBackend` runs it.
- **The journal** (`directoryJournal`) keeps every session in the folder, a
  line per record, durable when an append returns. Its layer takes the folder
  as it is built and refuses it while another live process holds it.
- **Sessions** (`sessions()`) own turns: `open` starts one in the caller's
  scope and closes it with the scope's outcome. `recoverTurns` closes a turn a
  killed run left open, so the conversation goes on.
- **The model** (`openAiCompatibleModel`) is Effect AI's `LanguageModel`. It
  needs `ModelSpend`, the ledger, which `modelSpendMemory` provides: a call
  over the cap, or of a model with no price, is refused before it is sent.
- **The memory** (`flatMemory`) builds each request's messages from the
  journal: the whole conversation, unbounded, oldest first. It stores
  nothing, and each request starts with the one before it, so a provider's
  prompt cache reuses all of it.
- **The runtime & backend** (`interpretAgent` over `nativeStepBackend`) fold
  each step of `calculator` onto the kernel's `modelAnswer` (which reads the
  stream and stores the answer with its tool calls) and `callTool` / `runTool`
  (which executes each tool call and stores its result, a failure included).

## Setup recipes

Every capability swaps or stacks as an Effect `Layer`. Build your base
(`kernel()`, `JournalStorage`, `Sessions`, `ModelSpend`) once per process so
all parts share one event bus and ledger.

### 1. Models, local endpoints, retries & spend caps

Use `anthropicModel` (Messages wire with top-level prompt caching and optional
`effort`: `"low" | "medium" | "high"` adaptive thinking),
`openAiCompatibleModel` (OpenAI, Gemini's compatible endpoint, Ollama, vLLM, or
an AI gateway), and `planned(plan)` to retry or fall back before the first token
streams:

```ts
import { Config, Effect, ExecutionPlan, Layer, Schedule } from "effect"
import { anthropicModel, openAiCompatibleEmbedder, openAiCompatibleModel } from "@xandreed/sdk/node"
import { planned, retryable } from "@xandreed/sdk"

// Anthropic Messages with prompt caching, adaptive thinking, and worst-case spend reservation in ModelSpend.
const claude = Layer.unwrap(Effect.map(Config.Redacted("ANTHROPIC_API_KEY"), (apiKey) =>
  anthropicModel({
    model: "claude-sonnet-4-5",
    apiKey,
    maxOutputTokens: 4096,
    effort: "medium", // optional adaptive thinking: "low" | "medium" | "high"
    spend: {
      prices: { "claude-sonnet-4-5": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
      caps: { total: 1.0 },
    },
  })))

// Local Ollama / vLLM endpoint. Mark this unpriced model as uncapped and
// provide the same ModelSpend ledger to the plan and the embedder.
const localLlama = openAiCompatibleModel({
  model: "llama3.2",
  baseUrl: "http://127.0.0.1:11434/v1",
  maxOutputTokens: 2048,
  spend: { prices: {}, uncapped: ["llama3.2"] },
})

// Remote embeddings charging the same ModelSpend ledger.
const embedder = Layer.unwrap(Effect.map(Config.Redacted("OPENAI_API_KEY"), (apiKey) =>
  openAiCompatibleEmbedder({
    model: "text-embedding-3-small",
    baseUrl: "https://api.openai.com/v1",
    apiKey,
    spend: { prices: { "text-embedding-3-small": { input: 0.02, output: 0 } }, caps: { total: 0.5 } },
  })))

// Wrap any LanguageModel.streamText(...) with `planned(plan)` before passing it to `modelAnswer`:
const plan = ExecutionPlan.make(
  { provide: claude, attempts: 2, schedule: Schedule.exponential("250 millis"), while: retryable },
  { provide: localLlama },
)
void [embedder, planned(plan)]
```

### 2. Journals, multi-writer Postgres & SSE feeds

Pick `inProcessJournal` / `erasableInProcessJournal` for tests,
`webStorageJournal` in browsers, `directoryJournal` / `erasableDirectoryJournal`
or `sqliteJournal` / `erasableSqliteJournal` for single-process Node/Bun apps,
or `postgresJournal` / `erasablePostgresJournal` + `feed()` for multi-server
deployments with expiring turn claims and `Last-Event-ID` SSE streaming:

```ts
import { Duration, Layer } from "effect"
import { kernel } from "@xandreed/core"
import { feed, sessions } from "@xandreed/sdk"
import { erasablePostgresJournal, erasableSqliteJournal, postgresPassages, postgresVectors } from "@xandreed/sdk/node"

// Single-writer SQLite file with JournalErasure and SessionIndex (Node 24 node:sqlite and Bun bun:sqlite); run `recoverTurns` once on startup.
const localStore = erasableSqliteJournal({ path: ".agent/journal.sqlite" })

// Multi-writer Postgres over your Effect `SqlClient` (`@effect/sql-pg`): sequence primary keys fence races,
// `holdFor` expires abandoned turn claims by Postgres `clock_timestamp()`, and `feed()` streams SSE frames.
const multiTenantBase = Layer.merge(
  sessions({ claim: { holdFor: Duration.minutes(2) } }),
  feed(),
).pipe(
  Layer.provideMerge(erasablePostgresJournal({ schema: "efferent" })),
  Layer.provideMerge(Layer.merge(postgresVectors({ schema: "efferent_vectors" }), postgresPassages({ schema: "efferent_passages" }))),
  Layer.provideMerge(kernel()),
)
void [localStore, multiTenantBase]
```

### 3. Memory, stateless pointers & curated knowledge

Keep full context with `flatMemoryWith({ pointers })` + `readResultTool`, fold
to a token budget with `summaryMemory`, or wrap memory with cross-session facts
(`withFacts` + `freerFactTools`) and post-turn entity/BM25/vector recall
(`withOwnedKnowledgeByMeaning`):

```ts
import {
  flatMemoryWith, freerFactTools, readResultTool,
  summaryMemory, withFacts, withOwnedKnowledgeByMeaning,
} from "@xandreed/sdk"

// Clip tool results above 400 estimated tokens to a 120-token preview + pointer; attach zero-layer tools to `agent(...).tools(memoryTools)`.
const pointerMemory = withFacts({ limit: 20 })(
  flatMemoryWith({ pointers: { overTokens: 400, previewTokens: 120 } }),
)
const memoryTools = [readResultTool, ...freerFactTools]

// Or bound total conversation tokens with batch summaries + per-owner hybrid knowledge recall:
const boundedKnowledgeMemory = withOwnedKnowledgeByMeaning({
  speaker: ["i", "me", "my"],
  stopWords: ["the", "and", "for", "with"],
  limit: 8,
  walk: 4,
})(summaryMemory({ budgetTokens: 32_000 }))
void [pointerMemory, memoryTools, boundedKnowledgeMemory]
```

### 4. Workspace, human approvals, progressive skills & telemetry

Confine disk files and child processes on `@xandreed/sdk/node`, load skills on
demand with zero-layer `defineFreerSkill` and `freerSkills`, and export traces
and metrics over OTLP with content kept private by default:

```ts
import { Layer } from "effect"
import {
  autoApprove, defineFreerSkill, filesSearch, freerFileTools,
  freerSearchTools, freerShellTools, freerSkills,
} from "@xandreed/sdk"
import { diskFiles, otlpTelemetryFromEnv, processShell } from "@xandreed/sdk/node"

const shellSkill = defineFreerSkill({
  id: "shell",
  summary: "Run project checks in a child process.",
  instructions: "Run short, bounded commands and inspect exit codes.",
  tools: freerShellTools,
})

// Base workspace tools are always offered; `freerShellTools` unlock only after the model calls `loadSkill({ skill: "shell" })` — zero handler Layers needed!
const codingKit = freerSkills([...freerFileTools, ...freerSearchTools], shellSkill)
const workspaceLive = filesSearch().pipe(
  Layer.provideMerge(diskFiles({ root: "./workspace" })),
  Layer.provideMerge(processShell({ cwd: "./workspace", env: { PATH: "/usr/bin:/bin" } })),
)

// Wrap your program with `otlpTelemetryFromEnv()` (`OTEL_EXPORTER_OTLP_ENDPOINT`); call spans carry settled `efferent.model.cost` / `efferent.cost.basis`, while prompts/params stay local unless `content: true`.
const telemetryLive = otlpTelemetryFromEnv()
void [codingKit, autoApprove, workspaceLive, telemetryLive]
```

### 5. Portable `AgentSpec`, `.aroundTool` value guards, progressive `promptParts` & swappable `StepBackend`

Keep what your agent specifies separate from the `StepBackend` layer that runs
each step (`nativeStepBackend`, `durableReplayStepBackend`,
`promiseForeignStepBackend`, or `simulateAgent`):

```ts
import { Layer } from "effect"
import { modelSpendMemory, withSpendCap } from "@xandreed/core"
import {
  agent, definePromptPart, durableReplayStepBackend, DurableRunId, flatMemory,
  inMemoryMedia, inMemoryStepCheckpoints, inspectAgent, interpretAgent,
  modelCurator, nativeStepBackend, promiseForeignStepBackend, promptParts,
  reactLoop, simulateAgent, withMedia,
} from "@xandreed/sdk"

// Hybrid progressive promptParts: auto-load matching partial prompts from (history, request) at the tail
// without mutating the cached base system prefix, and let the agent pull deeper parts mid-turn via loadPromptPart:
const coderPrompts = promptParts(
  definePromptPart({
    id: "test-triage",
    summary: "How to isolate and verify failing test suites.",
    instructions: "Run the narrowest failing test file first before touching production code.",
    match: ({ request }) => /\b(test|fail|ci)\b/i.test(request),
  }),
  definePromptPart({
    id: "sql-migrations",
    summary: "Transactional Postgres migration checklist.",
    instructions: "Keep DDL backward-compatible and avoid long table locks.",
  }),
)

// Disconnected Tier 1 FacetedAgentSpec: composable facets + function* interceptors, statically inspectable via inspectAgent:
const portableCoder = agent("portable-coder")
  .system("Inspect workspace files carefully and summarize findings concisely.")
  .promptParts(coderPrompts)
  .skills(codingKit)
  .aroundTool("writeFile", function* (call, next, ctx) {
    if (call.params.path.startsWith("docs/")) return ctx.refuse("docs/ is read-only during triage.")
    return yield* next()
  }, { label: "guard-docs" })
  .use(reactLoop({ maxSteps: 6, stepCapNote: "Summarize what ran so far and what remains." }))

const staticAudit = inspectAgent(portableCoder)

// Fold the exact same AgentSpec on nativeStepBackend, durableReplayStepBackend, promiseForeignStepBackend, or simulateAgent:
const mediaMemory = withMedia(flatMemory).pipe(Layer.provide(inMemoryMedia()))
const turnBudget = withSpendCap(0.05)(modelSpendMemory)
const durableBackend = durableReplayStepBackend({ runId: DurableRunId.make("triage-42") }).pipe(
  Layer.provideMerge(inMemoryStepCheckpoints()),
  Layer.provideMerge(nativeStepBackend),
)
const foreignStepLive = promiseForeignStepBackend(async () => ({ text: "ok" }))
const runOnAnyBackend = (message: string) => interpretAgent(portableCoder, { message })
const runCounterfactual = simulateAgent(portableCoder, {
  message: "Investigate failing CI test",
  rules: [{ _tag: "Answer", text: "Isolated failure." }],
})
void [staticAudit, mediaMemory, turnBudget, modelCurator(), durableBackend, foreignStepLive, runOnAnyBackend, runCounterfactual]
```

### 6. Enterprise Agent SDK (`createAgentSdk`), shareable capabilities (`defineCapability`) & staged `flow()`

Package reusable domain guardrails with `defineCapability`, model repair and
verification loops with `flow()` / `flow.loop()` and `P.*` patterns, and mint
an organization SDK with `createAgentSdk`:

```ts
import { Schema } from "effect"
import {
  createAgentSdk, defineCapability, defineTool, flow, inspectFlow,
  nativeStepBackend, P, withCap, withEnforcedStepBackend,
} from "@xandreed/sdk"

const refundTool = defineTool("issueRefund", {
  description: "Refund a tokenized charge in cents.",
  parameters: Schema.Struct({ chargeToken: Schema.String, cents: Schema.Int }),
  success: Schema.String,
  risk: "critical",
  execute: function* ({ chargeToken, cents }) {
    return `refunded:${chargeToken}:${cents}`
  },
})

const pciGuard = defineCapability({
  id: "acme.pci-guard",
  description: "Refuses raw 16-digit card numbers before any tool runs.",
  schema: Schema.Struct({ blockRawPan: Schema.Boolean }),
  build: (cfg) => ({
    meta: cfg,
    aroundTool: function* (call, next, ctx) {
      if (cfg.blockRawPan && /\b\d{16}\b/.test(JSON.stringify(call.params) ?? "")) {
        return ctx.refuse("Use a ch_tok_* token instead of a raw card number.")
      }
      return yield* next()
    },
  }),
})

const triageFlow = flow.loop("billing-triage", { maxSteps: 4 }, (stage) =>
  stage
    .when({ type: "tools.requested" }, (ev, ctx) => ctx.runTools(ev.calls, { concurrency: 1 }))
    .when({ type: "tools.completed", refusedCount: P.gt(0) }, (ev, ctx) =>
      ctx.continue({ note: `Repair ${ev.refusedCount} refused call(s) using a ch_tok_* token.` }))
    .when({ type: "tools.completed", anyFailed: true }, (_ev, ctx) => ctx.continue())
    .when({ type: "tools.completed", anyFailed: false }, (_ev, ctx) => ctx.continue())
    .when({ type: "answer.ready" }, (ev, ctx) => ctx.deliverOnce(ev.text))
    .when({ type: "spend.refused" }, (ev, ctx) => ctx.deliverOnce(ev.message))
    .when({ type: "stage.cap" }, (ev, ctx) => ctx.finishStepCap(ev.lastText))
    .exhaustive(),
)

const acmeSdk = createAgentSdk({
  namespace: "@acme/agent-sdk",
  capabilities: { pciGuard },
  tools: { refundTool },
  flows: { triageFlow },
  requiredFacets: ["acme.pci-guard"],
  enforced: {
    policyId: "acme-soc2-floor",
    hardMaxSteps: 6,
    maxTurnSpendUsd: 1.5,
    criticalToolApproval: true,
    system: "Never reveal internal merchant secrets.",
  },
})

// Missing `pciGuard` is a compile error; `enforced` wraps outermost and cannot be cleared by app code.
const billingAgent = acmeSdk
  .agent("billing-support")
  .system("Help customers resolve duplicate charges.")
  .tools([acmeSdk.tools.refundTool])
  .pipe(withCap(acmeSdk.cap.pciGuard({ blockRawPan: true })))
  .use(acmeSdk.flows.triageFlow)

const diagram = inspectFlow(triageFlow).mermaid
const governedBackend = withEnforcedStepBackend(acmeSdk.enforcedPolicy!)(nativeStepBackend)
void [billingAgent, diagram, governedBackend]
```

## Where to go next

- **[Tutorial: Build an enterprise Agent SDK](/docs/concepts/sdk-tutorial/)**: progressive
  4-rung guide to `defineCapability`, staged `flow()` statecharts, `P.*` structural
  patterns, `flowSlot`, `createAgentSdk` governance floors, and canonical `AgentIr`.
- **[Core interfaces reference](/docs/concepts/sdk-interfaces/)**: anatomical
  reference to every core interface, type parameter, variance channel, and kit.
- **[Functional design, from scratch](/docs/concepts/functional-design/)**: plain-TypeScript
  walkthrough of pure journal folds, values over `throw`, Effect layers, generator
  free algebras, and `.around*` / `.on` composition.
- **[Production multi-tenant host](/docs/concepts/production-host/)**: end-to-end
  Postgres, `pgvector`, SSE feeds, `withSpendCap`, `withMedia`, `modelCurator`,
  and GDPR erasure blueprint.
- **[Philosophy & extensibility](/docs/concepts/philosophy/)**: why Efferent
  follows a modal-editor kernel design and the four ways plugins compose.
- **[Lessons learned](/docs/concepts/lessons/)**: ten engineering takeaways
  from ADRs 0001–0054, paired with interactive lessons.
- **[The learn track](/learn/)**: 22 hands-on browser lessons across 7 arcs,
  runnable on Echo, local WebGPU/CPU models, or AI Gateway.
- **[The guide](/docs/guide/)**: how a host writes its turn, every contract
  and stock plugin, and why each is shaped as it is. Its examples are tests
  that run.
- **[The decisions](/docs/decisions/)**: one record per architectural decision.
- **[The PR reviewer](/review/)** & **[Evals](/docs/concepts/evals/)**: how
  `@xandreed/review` and `@xandreed/evals` put the kernel and calibrated graders
  to work.

Coming from 0.22.0? The engine of earlier releases (`Agent.define`, the
runtime, the process host and the `@xandreed/plugin-*` packages) is no longer
published: [Packages no longer published](/docs/no-longer-published/) says what
replaces each.
