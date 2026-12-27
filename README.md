# Efferent

**Compose the agent. Own the harness.**

An Effect-native agent framework for Browser, Node 24, and Bun. Inspired by
modal editors like Neovim, a small kernel (`@xandreed/core`) owns only what
every agent has — **sessions, an append-only journal, events, and a spend
ledger** — while every workflow capability (`@xandreed/sdk` and
`@xandreed/sdk/node`) is a plain Effect `Layer` you can replace or wrap. Write
your turn loop directly over `modelAnswer` and `callTool`, or compose shareable
`defineCapability` facets, staged `flow()` statecharts (`P.*` patterns), and
governed `createAgentSdk` catalogs (`agent(name).system(...).tools(...).with(...).use(...)` +
`defineTool`) and fold them on Effect 4.0.7's middle runtime (`interpretAgent`)
across swappable `StepBackend` layers (`nativeStepBackend`,
`durableReplayStepBackend`, `foreignStepBackend`, or `simulatorStepBackend` /
`simulateAgent`) without changing a single tool, skill, approval, UI view, or
workspace layer.

**[Live workbench & site](https://xandreeddev.github.io/efferent/)** · **[Enterprise SDK tutorial](https://xandreeddev.github.io/efferent/docs/concepts/sdk-tutorial/)** · **[Core interfaces](https://xandreeddev.github.io/efferent/docs/concepts/sdk-interfaces/)** · **[Architecture explorer](https://xandreeddev.github.io/efferent/architecture/)** · **[Learn (22 browser lessons)](https://xandreeddev.github.io/efferent/learn/)** · **[Functional design, from scratch](https://xandreeddev.github.io/efferent/docs/concepts/functional-design/)** · **[Production Postgres guide](https://xandreeddev.github.io/efferent/docs/concepts/production-host/)** · **[Philosophy & extensibility](https://xandreeddev.github.io/efferent/docs/concepts/philosophy/)** · **[Lessons learned](https://xandreeddev.github.io/efferent/docs/concepts/lessons/)** · **[The guide](docs/kernel.md)** · **[ADRs (0001–0054)](docs/adr/)** · **[PR reviewer](https://xandreeddev.github.io/efferent/review/)** · **[Changelog](CHANGELOG.md)**

---

## Why Efferent?

```mermaid
flowchart LR
  Spec["Tier 1 · AgentSpec (agent + defineTool)<br/>Prompts · Tools & Skills · .on() & .around*() · Topology"]
  Mid["Tier 2 · Effect 4.0.7 Middle Runtime<br/>interpretAgent · Scopes · Spans · Sub-Budgets"]
  Backend["Tier 3 · Swappable StepBackend<br/>nativeStepBackend · durableReplay · promiseForeign · simulator"]
  Plugins["4-Way Effect Layer Plugins<br/>Memory · Media · Knowledge · Workspace · Approval · Core.on"]
  Core["@xandreed/core Kernel<br/>Sessions · Append-Only Journal · Events · ModelSpend"]

  Spec --> Mid
  Mid --> Backend
  Plugins --> Backend
  Backend --> Core
```

- **Your program is the loop — and capabilities, staged flows, and SDK governance stay apart from the backend ([ADR 0053](docs/adr/0053-an-agent-s-definition-is-apart-from-the-engine-that-runs-it.md), [ADR 0054](docs/adr/0054-an-enterprise-agent-sdk-builder-and-staged-flow-algebra.md)).**
  Write plain `Effect.gen` control flow over `memory.context(session)`,
  `modelAnswer(stream, session)`, and `callTool(toolkit, call, session)` — or
  compose shareable `defineCapability` facets, staged `flow()` statecharts (`P.*`
  dual-carrier patterns), and `createAgentSdk` governance floors
  (`agent(name).system(...).tools(...).pipe(withCap(...)).use(...)`) once and
  compare `nativeStepBackend` against `durableReplayStepBackend`,
  `promiseForeignStepBackend`, or `simulateAgent` head-to-head in
  `@xandreed/evals` with zero harness duplication.
- **Four ways plugins compose — and no fifth ([ADR 0001](docs/adr/0001-kernel-plugin-composition.md)).**
  1. **Replace** a contract's `Layer` (`flatMemory` ↔ `summaryMemory`, `directoryJournal` ↔ `sqliteJournal` ↔ `erasablePostgresJournal`, `nativeStepBackend` ↔ `promiseForeignStepBackend`).
  2. **Wrap** a contract with a higher-order `Layer` (`withMedia`, `withFacts`, `withOwnedKnowledgeByMeaning`, `autoApprove`, `withSpendCap`, `durableReplayStepBackend`).
  3. **Observe** events with `Core.on` (Neovim `autocmd`-style scoped listeners, background or `{ wait: true }`).
  4. **Record** typed `storedEvent` entries in the journal (`skippable`, folded purely by `turnsOf`, `viewsOf`, `loadedOf`, `grantsOf`, `knowledgeOf`).
- **Prompt-cache stable by construction.** Transient per-request notes append at
  the tail without being stored (`memoryWrapperConformance`), multimodal user
  attachments keep only SHA-256 hashes in the journal (`MediaStore` + `withMedia`),
  long tool results clip statelessly via `pointed` + `ReadResult`, and
  `summaryMemory` folds old turns in batches instead of sliding one turn per message.
- **Compile-time tool dependencies & runnable conformance kits.** `defineTool`,
  `interpretAgent`, `callTool`, and `runTool` lift every tool's Effect service
  requirements into TypeScript (`ToolNeeds<Tools>`, refusing `Tool.Any` erasure
  via `OwnTools<Tools>`), while stateful ports ship conformance kits proven
  against careless stubs.

---

## Install

```sh
npm install effect @xandreed/core @xandreed/sdk
```

| Entry | Runtime | What it provides |
| --- | --- | --- |
| `@xandreed/core` | Browser, Node 24, Bun | Ids, `Message`, `StoredEvent` / `LiveEvent`, `JournalStorage`, `Sessions` (`isSessionBusy`, `sessionRefusalReasonOf`), `Core` (`publish`, `on`, `events`), `ModelSpend` (`withSpendCap`, `scopedModelSpend`), and core conformance kits |
| `@xandreed/sdk` | Browser, Node 24, Bun | Workflow contracts, 3-Tier Free-Algebra DSL (`agent`, `defineTool`, `defineFreerSkill`, `freerSkills`, `freerToolkit`, `inspectAgent`, `interpretAgent`, `reactLoop`, `parallelReadsSequentialWrites`, `stateGraphLoop`, `customLoop`), zero-layer Freer stock tools (`freerFileTools`, `freerShellTools`, `freerSearchTools`, `freerFactTools`, `freerTaskTools`, `readResultTool`), `StepBackend` (`nativeStepBackend`, `plannedStepBackend`, `streamStepBackend`, `durableReplayStepBackend`, `foreignStepBackend`, `promiseForeignStepBackend`, `simulatorStepBackend`, `simulateAgent`, `stepBackendConformance`), `promptParts` (`definePromptPart`, `LoadPromptPart`), `modelAnswer`, `callTool`, `runTool`, `memoryTurn` & `aroundTools`, `flatMemory` / `flatMemoryWith` / `summaryMemory`, `withMedia` / `appendUserMedia` / `resolveMediaMessages`, `skills`, `approve` / `autoApprove`, `factTools` / `withFacts`, curated `knowledge` (`modelCurator`, `recallOwnedKnowledgeByMeaning`, `resetSourcesOf`) & `PassageStore`, `JournalErasure`, `SessionIndex` (`owned`, `children`), `Feed` / `serveSse`, `fileTools` / `shellTools` / `searchTools`, `tasks`, `enqueue` / `takeSteers`, `isSpendRefusal`, `inProcessJournal`, `webStorageJournal`, `scriptedModel`, and port kits |
| `@xandreed/sdk/node` | Node ≥ 24, Bun ≥ 1.3 | `directoryJournal` / `erasableDirectoryJournal`, `sqliteJournal` / `erasableSqliteJournal`, multi-writer `postgresJournal`, `erasablePostgresJournal`, `postgresSessionIndex` & `postgresJournalErasure`, `postgresVectors` & `postgresPassages` (`pgvector`), `openAiCompatibleModel`, `anthropicModel`, `openAiCompatibleEmbedder`, `diskFiles`, `processShell`, `directoryMedia`, `sseNodePeer`, and `otlpTelemetry` / `otlpTelemetryFromEnv` |

`effect` (`4.0.7` or later `4.x`) and `@xandreed/core` are peer dependencies so
your application and every package share a single copy of each; all published
`@xandreed/*` packages are versioned in lockstep on npm (see [Packages](#packages)).

---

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

// A portable Freer tool: pure schema + generator body, zero throw or async/await, never stored in the journal.
const add = defineTool("add", {
  description: "Add two numbers.",
  parameters: Schema.Struct({ a: Schema.Number, b: Schema.Number }),
  success: Schema.Number,
  execute: function* ({ a, b }) {
    return a + b
  },
})

// Disconnected Tier 1 Free-Algebra AgentSpec: pure data + composable facets, independent of storage or engine.
const calculator = agent("first-program")
  .system("Use a tool when it helps.")
  .tools([add])
  .use(reactLoop({ maxSteps: 4 }))

// The provider reserves each call's estimated maximum before sending it.
// A sent call with no usable bill or token counts settles at that reservation.
const MODEL = "gpt-5-mini"
const model = Layer.unwrap(Effect.map(Config.Redacted("OPENAI_API_KEY"), (apiKey) => openAiCompatibleModel({
  model: MODEL,
  baseUrl: "https://api.openai.com/v1",
  apiKey,
  maxOutputTokens: 1024,
  // OpenAI's reasoning models take the cap as max_completion_tokens and refuse the older max_tokens.
  outputField: "max_completion_tokens",
  spend: { prices: { [MODEL]: { input: 0.25, output: 2 } }, caps: { total: 0.1 } },
})))

// One turn: fold the AgentSpec on the active StepBackend (`nativeStepBackend` over Sessions, Memory, and LanguageModel).
const turn = (conversation: SessionId, message: string) =>
  Effect.map(interpretAgent(calculator, { session: conversation, message }), (result) =>
    result.outcome === "step-cap" && result.text === "" ? "I stopped after 4 steps." : result.text,
  )

// The program: close a turn a killed run left open, then go on with the conversation the folder holds, or start one.
const program = (message: string) => Effect.gen(function* () {
  yield* recoverTurns
  const conversations = yield* Sessions
  const [first] = yield* conversations.list
  const conversation = first === undefined ? yield* conversations.create({ owner: "first-program" }) : first.id
  return yield* turn(conversation, message)
})

// The parts, each a layer whose type says what it needs. Swap `nativeStepBackend` without changing `calculator`.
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

Each run takes the folder (one writer at a time), closes any turn a crashed run
left open (`recoverTurns`), and continues the conversation across runs.

---

## Choosing memory, retrieval & storage

| Need | Recommended layer(s) | Why it fits |
| --- | --- | --- |
| Short/medium sessions, maximum prompt-cache hits | `flatMemory` or `flatMemoryWith({ pointers })` + `ReadResult` | Byte-identical prefix on every turn; oversized tool outputs clip statelessly at render time |
| Long sessions with a hard token ceiling | `summaryMemory({ budgetTokens })` + `Summarizer` | Folds older turns in batches so prompt caches hold across every turn between compactions |
| Multimodal user images / PDFs | `withMedia(innerMemory)` + `appendUserMedia` + `MediaStore` | Stores raw bytes once by SHA-256 hash; journal keeps lightweight metadata (`plugin.media.attached`) |
| Simple cross-session user preferences | `withFacts({ limit })` + `factTools` | Agent explicitly calls `rememberFact` / `forgetFact`; facts append as a tail note |
| Multi-session entity & semantic recall per user | `withOwnedKnowledgeByMeaning` + post-turn `curate` + `modelCurator()` | Verbatim non-assistant quote verification, hybrid entity + BM25 + vector fusion, generation-fenced GDPR erasure |
| Reference document / handbook search | `PassageStore` (`inMemoryPassages` or `postgresPassages`) | Snapshot-consistent hybrid BM25 + cosine excerpt retrieval per owner and source |
| Local CLI / desktop persistence | `erasableSqliteJournal` or `erasableDirectoryJournal` + `recoverTurns` | Single-writer lockfile + automatic crash recovery on startup |
| Multi-server / serverless production | `erasablePostgresJournal` + `sessions({ claim, admit })` + `feed()` | Lock-free primary-key sequence fencing, DB clock expiry, atomic quota admission, `Last-Event-ID` SSE |
| Per-turn or sub-agent dollar budgets | `scopedModelSpend({ total })` / `withSpendCap(0.05)` + `isSpendRefusal` | Caps child calls before HTTP bytes leave while rolling settled spend into the parent `ModelSpend` ledger |

---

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
or `postgresJournal` / `erasablePostgresJournal` (or standalone
`postgresSessionIndex` and `postgresJournalErasure`) + `feed` for multi-server
deployments with expiring turn claims and `Last-Event-ID` SSE streaming (see the
full [Production multi-tenant host guide](https://xandreeddev.github.io/efferent/docs/concepts/production-host/)):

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

Keep full context with `flatMemoryWith({ pointers })` + `ReadResult`, fold to a
token budget with `summaryMemory`, or wrap memory with cross-session facts
(`withFacts`) and post-turn entity/BM25/vector recall (`withOwnedKnowledgeByMeaning`):

```ts
import { Layer } from "effect"
import { Toolkit } from "effect/ai"
import {
  factHandlers, factTools, flatMemoryWith, ReadResult, readResult,
  summaryMemory, withFacts, withOwnedKnowledgeByMeaning,
} from "@xandreed/sdk"

// Clip tool results above 400 estimated tokens to a 120-token preview + pointer; let the model page via ReadResult.
const pointerMemory = withFacts({ limit: 20 })(
  flatMemoryWith({ pointers: { overTokens: 400, previewTokens: 120 } }),
)
const memoryTools = Toolkit.merge(Toolkit.make(ReadResult), factTools)
const memoryHandlers = Layer.merge(Toolkit.make(ReadResult).toLayer({ readResult }), factHandlers)

// Or bound total conversation tokens with batch summaries + per-owner hybrid knowledge recall:
const boundedKnowledgeMemory = withOwnedKnowledgeByMeaning({
  speaker: ["i", "me", "my"],
  stopWords: ["the", "and", "for", "with"],
  limit: 8,
  walk: 4,
})(summaryMemory({ budgetTokens: 32_000 }))
void [pointerMemory, memoryTools, memoryHandlers, boundedKnowledgeMemory]
```

### 4. Workspace, human approvals, progressive skills & telemetry

Confine disk files and child processes on `@xandreed/sdk/node`, load skills on
demand with zero-layer `defineFreerSkill` and `freerSkills(baseTools, ...skills)`
(or `defineSkill` and `skills(base, ...skills)` for raw Effect AI `Toolkit`s,
folded from the journal via `offered`),
and export traces and metrics over OTLP (including settled `efferent.model.cost`
and `efferent.cost.basis` attributes on model and embedder call spans) with
content kept private by default:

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

### 5. 3-Tier Free-Algebra `AgentSpec`, `.aroundTool` value guards, progressive `promptParts`, swappable `StepBackend` & sub-budgets

Keep **what your agent specifies** (`agent` + `defineTool` → `AgentSpec`,
statically inspectable via `inspectAgent` with zero IO) separate from **Effect
4.0.7's middle runtime** (`interpretAgent`) and **the `StepBackend` layer that
executes steps** (`nativeStepBackend`, `durableReplayStepBackend`,
`promiseForeignStepBackend`, or `simulateAgent`,
[ADR 0053](docs/adr/0053-an-agent-s-definition-is-apart-from-the-engine-that-runs-it.md)):
keep a small, cache-stable base `system` prompt, auto-load partial prompts
matching `(history, request)` at the prompt tail while letting the model pull
deeper sections mid-turn via `loadPromptPart`, refuse policy violations as pure
`ctx.refuse(...)` values without `throw` or `try/catch`, attach images or PDFs
via `withMedia`, or swap in an external framework driver via
`promiseForeignStepBackend`:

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

### 6. Enterprise Agent SDK (`createAgentSdk`), shareable capabilities (`defineCapability`), staged `flow()` & non-bypassable governance

Package reusable domain guardrails with `defineCapability`, model multi-stage
verification and repair loops with `flow()` / `flow.loop()` and `P.*` patterns,
and mint an organization SDK with `createAgentSdk` (`defaults` vs non-bypassable
`enforced` `SealedFloor` + `withEnforcedStepBackend`,
[ADR 0054](docs/adr/0054-an-enterprise-agent-sdk-builder-and-staged-flow-algebra.md)):

```ts
import { Schema } from "effect"
import {
  createAgentSdk, defineCapability, defineTool, flow,
  nativeStepBackend, withCap, withEnforcedStepBackend,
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

const pciAudit = defineCapability({
  id: "acme.pci-audit",
  description: "Refuses raw 16-digit card numbers before any tool executes.",
  schema: Schema.Struct({ blockRawPan: Schema.Boolean }),
  build: (cfg) => ({
    meta: cfg,
    aroundTool: function* (call, next, ctx) {
      if (cfg.blockRawPan && /\b\d{16}\b/.test(JSON.stringify(call.params) ?? "")) {
        return ctx.refuse("Pass a ch_tok_* token instead of a 16-digit card number.")
      }
      return yield* next()
    },
  }),
})

const triageFlow = flow.loop("billing-triage", { maxSteps: 4 }, (stage) =>
  stage
    .when({ type: "tools.requested" }, (ev, ctx) => ctx.runTools(ev.calls, { concurrency: 1 }))
    .when({ type: "tools.completed", anyFailed: true }, (ev, ctx) =>
      ctx.continue({ note: `Fix ${ev.failedCount} refused call(s) and retry with ch_tok_*.` }))
    .when({ type: "tools.completed", anyFailed: false }, (_ev, ctx) => ctx.continue())
    .when({ type: "answer.ready" }, (ev, ctx) => ctx.deliverOnce(ev.text))
    .when({ type: "spend.refused" }, (ev, ctx) => ctx.deliverOnce(ev.message))
    .when({ type: "stage.cap" }, (ev, ctx) => ctx.finishStepCap(ev.lastText))
    .exhaustive(),
)

const acmeSdk = createAgentSdk({
  namespace: "@acme/agent-sdk",
  capabilities: { pciAudit },
  tools: { refundTool },
  flows: { triageFlow },
  requiredFacets: ["acme.pci-audit"],
  enforced: {
    policyId: "acme-soc2-floor",
    hardMaxSteps: 6,
    maxTurnSpendUsd: 1.5,
    criticalToolApproval: true,
    system: "Never reveal internal merchant secrets.",
  },
})

const billingAgent = acmeSdk
  .agent("billing-support")
  .system("Help customers resolve duplicate charges.")
  .tools([acmeSdk.tools.refundTool])
  .pipe(withCap(acmeSdk.cap.pciAudit({ blockRawPan: true })))
  .use(acmeSdk.flows.triageFlow)

const governedBackend = withEnforcedStepBackend(acmeSdk.enforcedPolicy!)(nativeStepBackend)
void [billingAgent, governedBackend]
```

---

## Learn by building (22 interactive browser lessons)

Every lesson on **[/learn/](https://xandreeddev.github.io/efferent/learn/)**
runs real `@xandreed/core` and `@xandreed/sdk` code in your browser — on instant
deterministic **Echo** rules, local **WebGPU / CPU** models, **Chrome's Prompt
API**, or **AI Gateway**:

| Arc | Lessons | What you build & break |
| --- | --- | --- |
| **I · Foundations** | [1. Your first agent](https://xandreeddev.github.io/efferent/learn/your-first-agent) · [2. Tools](https://xandreeddev.github.io/efferent/learn/tools) · [3. A plugin of your own](https://xandreeddev.github.io/efferent/learn/your-own-plugin) · [4. Sub-agents](https://xandreeddev.github.io/efferent/learn/sub-agents) | `agent`, `defineTool`, `customLoop` & `reactLoop` on `nativeStepBackend`, `Core.on` meters, `Memory` wrappers, child-session helpers |
| **II · Context, UI & Stores** | [5. Compaction](https://xandreeddev.github.io/efferent/learn/compaction) · [6. Render](https://xandreeddev.github.io/efferent/learn/render) · [7. Keep the conversation](https://xandreeddev.github.io/efferent/learn/keep-the-conversation) · [8. Pointers](https://xandreeddev.github.io/efferent/learn/pointers) | Batch `summaryMemory`, `ui`-tagged views, custom `JournalStorage` + conformance kits, `pointed` + `ReadResult` |
| **III · Safety, Skills & Facts** | [9. Approvals](https://xandreeddev.github.io/efferent/learn/approvals) · [10. Skills](https://xandreeddev.github.io/efferent/learn/skills) · [11. Remember](https://xandreeddev.github.io/efferent/learn/remember) | `Approval` & journal-folded grants, `defineSkill` & `offered(journal)`, cross-session `withFacts` |
| **IV · Tests, Evals & Retries** | [12. Test your agent](https://xandreeddev.github.io/efferent/learn/test-your-agent) · [13. Evals](https://xandreeddev.github.io/efferent/learn/evals) · [14. Model failures](https://xandreeddev.github.io/efferent/learn/model-failures) | `scriptedModel` & `turnsOf`, `@xandreed/evals` suites & Wilson intervals, `ExecutionPlan` & `AnswerCut` |
| **V · Branches, Files & Tasks** | [15. Branches](https://xandreeddev.github.io/efferent/learn/branches) · [16. Workspace](https://xandreeddev.github.io/efferent/learn/workspace) · [17. Background tasks](https://xandreeddev.github.io/efferent/learn/background-tasks) | `Sessions.fork`, confined `Files` & app-owned permissions, async `tasks` & single-queue reports |
| **VI · Curated Knowledge** | [18. Connected memory](https://xandreeddev.github.io/efferent/learn/connected-memory) · [19. Grade the grader](https://xandreeddev.github.io/efferent/learn/grade-the-grader) · [20. Recall by meaning](https://xandreeddev.github.io/efferent/learn/recall-by-meaning) | Post-turn `Curator` & quote checks, `defineGraderCalibration`, hybrid entity + BM25 + vector rank fusion |
| **VII · Portable Agents & SDKs** | [21. Portable agents](https://xandreeddev.github.io/efferent/learn/portable-agents) · [22. Enterprise SDK](https://xandreeddev.github.io/efferent/learn/enterprise-sdk) | 3-Tier Free-Algebra `AgentSpec`, swappable `StepBackend`, `defineCapability`, staged `flow()` / `P.*`, `createAgentSdk`, and conformance kits |

---

## Reference applications built on the kernel

- **Pull request reviewer (`@xandreed/review`, [/review/](https://xandreeddev.github.io/efferent/review/))** — prepares diffs, repository rules, and CI checks, executes verification commands inside `bubblewrap` sandboxes, and reviews PRs in a multi-turn kernel loop backed by its own `@xandreed/evals` suite.
- **Review desk (`@xandreed/agents`, [packages/agents/README.md](packages/agents/README.md))** — local Node 24 HTTP host over `@xandreed/review` and the kernel (`bun install --frozen-lockfile && bun run agents`, then open `http://127.0.0.1:4317/review`), runnable offline by default with English/Swedish UI switching and `bun run agents:eval`.

---

## Resources & documentation

- **[Tutorial: Build an enterprise Agent SDK](https://xandreeddev.github.io/efferent/docs/concepts/sdk-tutorial/)** — progressive 4-rung walkthrough of `defineCapability`, staged `flow()` & `P.*` patterns, `flowSlot`, `createAgentSdk`, `SealedFloor` governance, and `AgentIr`.
- **[Core interfaces reference](https://xandreeddev.github.io/efferent/docs/concepts/sdk-interfaces/)** — anatomical breakdown of every core interface, type parameter, variance modifier, and conformance kit.
- **[Getting started](https://xandreeddev.github.io/efferent/docs/getting-started/)** — install, first program, and how each layer fits.
- **[Production multi-tenant host](https://xandreeddev.github.io/efferent/docs/concepts/production-host/)** — multi-writer Postgres, `pgvector`, expiring claims, `withSpendCap`, SSE feeds, `withMedia`, `modelCurator`, and GDPR erasure.
- **[Philosophy & extensibility](https://xandreeddev.github.io/efferent/docs/concepts/philosophy/)** — the modal-editor kernel split, Effect 4 file roles, the 4 composition rules, and composition pitfalls to avoid.
- **[Lessons learned](https://xandreeddev.github.io/efferent/docs/concepts/lessons/)** — ten design takeaways from ADRs 0001–0053.
- **[The kernel guide](docs/kernel.md)** ([on the site](https://xandreeddev.github.io/efferent/docs/guide/)) — complete reference for every contract, event, fold, and stock plugin, with test-pinned snippets.
- **[Architecture decision records](docs/adr/)** ([on the site](https://xandreeddev.github.io/efferent/docs/decisions/)) — one immutable ADR per kernel decision, context, and trade-off.
- **[Foundry — the factory](https://xandreeddev.github.io/efferent/docs/concepts/foundry/)** — zero-baseline AST/type-checker gates, boundary layers, and the forge loop.
- **[Composable evaluations](docs/composable-evaluations.md)** & **[Evaluation domain](docs/evaluation-domain.md)** ([on the site](https://xandreeddev.github.io/efferent/docs/concepts/evals/)) — tasks, trials, threshold gates, Wilson intervals, grader calibrations, CLI, and exporters.
- **[Upgrading from 0.22.0](https://xandreeddev.github.io/efferent/docs/no-longer-published/)** & **[Changelog](CHANGELOG.md)** — what replaced `Agent.define` and the retired `@xandreed/plugin-*` packages.
- **[Writing (`xandreed.dev`)](https://xandreed.dev)** — essays and engineering notes on composable agent design.

## Packages

Workspace packages share version `0.30.0` on npm under `latest`:

| Package | Published | What it is |
| --- | --- | --- |
| `@xandreed/core` | npm | Kernel core: ids, messages, events, `JournalStorage`, `Sessions`, `Core`, and `ModelSpend` (`withSpendCap`), with conformance kits |
| `@xandreed/sdk` | npm | Workflow contracts, 3-Tier Free-Algebra `agent` / `defineTool` / `interpretAgent` / `StepBackend`, kits, and browser-safe `Layer` plugins; `@xandreed/sdk/node` holds Node 24, Bun, and Postgres adapters |
| `@xandreed/evals` | npm | Evaluations: tasks, journeys, trials, graders, calibrations, and suites over one shared `ModelSpend` ledger |
| `@xandreed/evals-cli` | npm | `efferent-eval` Node 24 CLI for running, grading, comparing, and calibrating suites |
| `@xandreed/evals-langfuse`, `@xandreed/evals-langsmith` | npm | Optional evaluation run exporters for Langfuse and LangSmith |
| `@xandreed/review` | repo-private | `efferent-review`: multi-turn PR reviewer on the kernel with bubblewrap sandboxes and its own eval suite |
| `@xandreed/agents` | repo-private | Review desk: local Node 24 HTTP host and offline evaluation suite over `@xandreed/review` and the kernel |
| `@xandreed/foundry` | repo-private | Static Effect/architecture/boundary gate runner and forge loop |
| `@xandreed/website` | repo-private | Astro documentation site, live landing workbench, `/review` case study, and `/learn` interactive workbench |

## Local development & contributing

Requires **Bun ≥ 1.3** and **Node ≥ 24.5** on Linux or macOS. Run tests with
`HTTP_PROXY` and `HTTPS_PROXY` unset so local loopback fixtures connect
directly:

```sh
git clone https://github.com/xandreeddev/efferent && cd efferent
bun install
env -u HTTP_PROXY -u HTTPS_PROXY bun run verify
bun run docs:generate
```

Working in a secondary branch? Create a git worktree under `.worktrees/` (git-ignored) and install inside it first:

```sh
git worktree add .worktrees/my-feature -b my-feature --no-track origin/main
cd .worktrees/my-feature && bun install --frozen-lockfile
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) for gate rules,
conformance kits, model-text pins, and release workflows.

MIT · Xand Reed
