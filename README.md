<div align="center">
  <h1>Efferent</h1>
  <p><strong>Build production agents — and your team's own Agent SDK — on TypeScript &amp; Effect.</strong></p>
  <p>
    <a href="https://github.com/xandreeddev/efferent/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/xandreeddev/efferent/ci.yml?branch=main&style=flat-square&label=ci" alt="CI status"></a>
    <a href="https://www.npmjs.com/package/@xandreed/sdk"><img src="https://img.shields.io/npm/v/@xandreed/sdk?style=flat-square&label=npm" alt="npm version"></a>
    <img src="https://img.shields.io/badge/runtime-Browser%20%C2%B7%20Node%2024%20%C2%B7%20Bun-0f766e?style=flat-square" alt="Browser, Node 24, and Bun">
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="License: MIT"></a>
  </p>
  <p>
    <a href="https://xandreeddev.github.io/efferent/">Live workbench</a> ·
    <a href="https://xandreeddev.github.io/efferent/learn/">22 browser lessons</a> ·
    <a href="https://xandreeddev.github.io/efferent/docs/getting-started/">Docs</a> ·
    <a href="https://xandreeddev.github.io/efferent/docs/concepts/sdk-tutorial/">Build an Agent SDK</a> ·
    <a href="https://xandreed.dev/series/free-algebra-agents-from-scratch/">From-scratch series</a>
  </p>
</div>

---

Most agent frameworks trap your prompts, loop, memory, and retries inside one opaque runner. The moment you need an explicit repair stage, prompt-cache stability, hard dollar caps, or safety rules your whole organization shares, you end up fighting the framework.

**Efferent** separates **what an agent is** from **the runtime that executes it**. Define tools, reusable capabilities, and exhaustive turn flows once as pure TypeScript; snap on memory, SQLite or multi-tenant Postgres journals, sandboxes, human approvals, and worst-case spend ledgers as plain [Effect](https://effect.website) `Layer`s; and mint a governed **Agent SDK** for your team with safety floors application code cannot bypass.

## Install

```sh
npm install effect @xandreed/core @xandreed/sdk
```

`@xandreed/core` and `@xandreed/sdk` run anywhere — **Browser**, **Node ≥ 24**, and **Bun ≥ 1.3**. `@xandreed/sdk/node` adds SQLite, multi-writer Postgres + `pgvector`, OpenAI/Anthropic/local model providers, confined disk and shell workspaces, resumable SSE feeds, and OpenTelemetry export.

---

## What it looks like

### 1. Start with one portable agent

Define a typed tool with zero `try/catch`, attach it to an agent, reserve worst-case dollar spend before any HTTP request leaves the process, and persist conversations across restarts:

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

```ts
const reply = await Effect.runPromise(program("What is 2 + 3?").pipe(Effect.provide(stack(".agent"))))
console.log(reply)
```

### 2. Scale to a team — capabilities, exhaustive flows & your own SDK

When multiple agents share guardrails or need explicit verify-and-repair loops, package them with `defineCapability`, `flow.loop` (`P.*` patterns checked for exhaustiveness by TypeScript and renderable to Mermaid via `inspectFlow`), and `createAgentSdk`:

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

### 3. Swap models, storage, or engines — zero agent edits

`billingAgent` and `calculator` know nothing about HTTP, databases, or test harnesses. Swap the runtime beneath them by changing `Layer`s:

```ts
import { Config, Duration, Effect, ExecutionPlan, Layer, Schedule } from "effect"
import { kernel } from "@xandreed/core"
import { agent, feed, reactLoop, retryable, sessions, simulateAgent } from "@xandreed/sdk"
import { anthropicModel, erasablePostgresJournal, openAiCompatibleModel } from "@xandreed/sdk/node"

const localLlama = openAiCompatibleModel({
  model: "llama3.2",
  baseUrl: "http://127.0.0.1:11434/v1",
  maxOutputTokens: 2048,
  spend: { prices: {}, uncapped: ["llama3.2"] },
})

// Primary Claude with prompt caching + automatic fallback to local Ollama before the first token streams:
const claude = Layer.unwrap(Effect.map(Config.Redacted("ANTHROPIC_API_KEY"), (apiKey) =>
  anthropicModel({
    model: "claude-sonnet-4-5",
    apiKey,
    maxOutputTokens: 4096,
    spend: { prices: { "claude-sonnet-4-5": { input: 3, output: 15 } }, caps: { total: 1.0 } },
  })))
const resilientPlan = ExecutionPlan.make(
  { provide: claude, attempts: 2, schedule: Schedule.exponential("250 millis"), while: retryable },
  { provide: localLlama },
)

// Multi-writer Postgres journal with expiring turn claims and resumable Last-Event-ID SSE streaming:
const prodStore = Layer.merge(sessions({ claim: { holdFor: Duration.minutes(2) } }), feed()).pipe(
  Layer.provideMerge(erasablePostgresJournal({ schema: "efferent" })),
  Layer.provideMerge(kernel()),
)

// Or replay deterministic counterfactuals in CI with zero network calls and zero API keys:
const assistant = agent("triage").system("Answer concisely.").use(reactLoop({ maxSteps: 3 }))
const dryRun = simulateAgent(assistant, {
  message: "Refund ch_tok_4242",
  rules: [{ _tag: "Answer", text: "Refunded." }],
})
void [resilientPlan, prodStore, dryRun]
```

---

## Why teams build on Efferent

| What you get | How it works |
| --- | --- |
| **Exhaustive turn flows** | Replace fragile `while` loops with staged `flow()` statecharts and `P.*` guards. TypeScript refuses unhandled failure or budget branches; `inspectFlow` renders the Mermaid statechart with zero I/O. |
| **Your own governed SDK** | Bundle guardrails and prompt parts with `defineCapability`, publish a team catalog via `createAgentSdk`, and enforce outer floors (`hardMaxSteps`, `maxTurnSpendUsd`, `criticalToolApproval`) app code cannot strip. |
| **Prompt-cache stable by design** | Transient notes, cross-session facts, and progressive `promptParts` attach at the prompt tail so cached system prefixes stay byte-identical turn after turn; long tool outputs clip to stateless pointers. |
| **Dollar caps before bytes leave** | `ModelSpend` reserves worst-case cost *before* a model or embedding call is sent, settles actual provider bills, and bounds child sessions with `withSpendCap`. |
| **Browser to multi-tenant Postgres** | Run the exact same agent over `inProcessJournal`, browser `webStorageJournal`, single-file SQLite, or lock-free multi-writer Postgres + `pgvector` with expiring turn claims and SSE feeds. |
| **Colocated evals & conformance kits** | Replay trajectories with `simulateAgent`, prove custom storage/capability/flow adapters against shipped `*Conformance` kits, and gate CI with `@xandreed/evals` (Wilson intervals + grader calibration). |

---

## Try it in your browser (no API key)

Open the **[live workbench](https://xandreeddev.github.io/efferent/)** or work through the **[22 interactive lessons](https://xandreeddev.github.io/efferent/learn/)**. Every lesson runs real `@xandreed/core` and `@xandreed/sdk` code inside your tab — on instant deterministic **Echo** rules, local **WebGPU** models, Chrome's Prompt API, or your own gateway — from a 10-line first turn up to building and conformance-testing an enterprise Agent SDK.

---

## Documentation

| Goal | Start here |
| --- | --- |
| Install and configure models, journals, memory & workspaces | [Getting started & setup recipes](https://xandreeddev.github.io/efferent/docs/getting-started/) |
| Build capabilities, staged `flow()` loops & a team SDK | [Agent SDK tutorial](https://xandreeddev.github.io/efferent/docs/concepts/sdk-tutorial/) · [Core interfaces](https://xandreeddev.github.io/efferent/docs/concepts/sdk-interfaces/) · [Lesson 22](https://xandreeddev.github.io/efferent/learn/enterprise-sdk) |
| Understand the functional architecture from first principles | [Functional design, from scratch](https://xandreeddev.github.io/efferent/docs/concepts/functional-design/) · [5-part blog series](https://xandreed.dev/series/free-algebra-agents-from-scratch/) |
| Deploy multi-tenant Postgres, `pgvector`, SSE & GDPR erasure | [Production multi-tenant host](https://xandreeddev.github.io/efferent/docs/concepts/production-host/) |
| Look up every kernel contract, event, fold & stock plugin | [Kernel guide](docs/kernel.md) ([on the site](https://xandreeddev.github.io/efferent/docs/guide/)) · [Philosophy](https://xandreeddev.github.io/efferent/docs/concepts/philosophy/) · [ADRs (0001–0054)](docs/adr/) |
| Run evaluation suites & calibrate LLM graders in CI | [Composable evaluations](https://xandreeddev.github.io/efferent/docs/concepts/evals/) |
| Explore a complete sandboxed app built on Efferent | [PR reviewer case study (`@xandreed/review`)](https://xandreeddev.github.io/efferent/review/) · [Architecture explorer](https://xandreeddev.github.io/efferent/architecture/) |

---

## Packages

Workspace packages share version `0.31.0` on npm under `latest`:

| Package | Runtime | Role |
| --- | --- | --- |
| [`@xandreed/core`](packages/core) | Browser, Node 24, Bun | Kernel core: ids, messages, events, `JournalStorage`, `Sessions`, `Core`, `ModelSpend`, and conformance kits |
| [`@xandreed/sdk`](packages/sdk) | Browser, Node 24, Bun | Agent & SDK builder (`agent`, `defineTool`, `defineCapability`, `flow`, `createAgentSdk`), `StepBackend`s, workflow contracts, and `Layer` plugins (`@xandreed/sdk/node` for Node/Bun/Postgres) |
| [`@xandreed/evals`](packages/evals) | Node 24 | Tasks, journeys, trials, threshold gates, Wilson intervals, and grader calibration (`@xandreed/evals-cli`, `-langfuse`, `-langsmith`) |

## Contributing

Requires **Bun ≥ 1.3** and **Node ≥ 24.5** on Linux or macOS:

```sh
git clone https://github.com/xandreeddev/efferent && cd efferent
bun install
env -u HTTP_PROXY -u HTTPS_PROXY bun run verify
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) for gate rules, conformance kits, and release workflows.

MIT · Xand Reed
