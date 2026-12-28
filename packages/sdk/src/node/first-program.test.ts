// The first program a reader writes, as the README, the docs site's getting started and the release notes show it:
// a journal in a folder, sessions, a model that charges a ledger, a memory and a tool, and the host's own loop. Run
// here over a fake `fetch` shaped like an OpenAI-compatible stream, in a folder of its own, twice, as two runs of
// the program would.
import { describe, expect, test } from "bun:test"
import { Config, ConfigProvider, Duration, Effect, ExecutionPlan, Layer, Schedule, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { kernel, ModelSpend, modelSpendMemory, Sessions, withSpendCap } from "@xandreed/core"
import type { SessionId } from "@xandreed/core"
import {
  agent, autoApprove, createAgentSdk, defineCapability, defineFreerSkill, definePromptPart, defineTool,
  durableReplayStepBackend, DurableRunId, feed, filesSearch, flatMemory, flatMemoryWith,
  flow, freerFactTools, freerFileTools, freerSearchTools, freerShellTools, freerSkills, inMemoryMedia,
  inMemoryStepCheckpoints, inspectAgent, inspectFlow, interpretAgent, modelCurator, nativeStepBackend, P,
  planned, promiseForeignStepBackend, promptParts, reactLoop, readResultTool, recoverTurns, retryable,
  sessions, simulateAgent, summaryMemory, turnsOf, withCap, withEnforcedStepBackend, withFacts, withMedia,
  withOwnedKnowledgeByMeaning,
} from "../index.js"
import {
  anthropicModel, directoryJournal, diskFiles, erasablePostgresJournal, erasableSqliteJournal, openAiCompatibleEmbedder,
  openAiCompatibleModel, otlpTelemetryFromEnv, postgresPassages, postgresVectors, processShell,
} from "./index.js"
import { scratch } from "./testing.js"

// #region first-program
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
// #endregion first-program

const sse = (chunks: ReadonlyArray<unknown>) => `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`
const delta = (d: unknown, finish: string | null = null) => ({ choices: [{ delta: d, finish_reason: finish }] })

/** An endpoint that asks for `add` when the last message is the person's, and answers once a result follows it. */
const endpoint = () => {
  const sent: Array<{ readonly messages: number; readonly authorization: string | null }> = []
  const fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body: unknown = JSON.parse(await new Response(init?.body ?? "").text())
    const messages = typeof body === "object" && body !== null && "messages" in body && Array.isArray(body.messages) ? body.messages : []
    sent.push({ messages: messages.length, authorization: new Headers(init?.headers).get("authorization") })
    const last: unknown = messages.at(-1)
    const asked = typeof last === "object" && last !== null && "role" in last && last.role === "user"
    return new Response(asked
      ? sse([delta({ tool_calls: [{ index: 0, id: `c${sent.length}`, type: "function", function: { name: "add", arguments: "{\"a\":2,\"b\":3}" } }] }, "tool_calls"), { choices: [], usage: { prompt_tokens: 40, completion_tokens: 8, cost: 0.0002 } }])
      : sse([delta({ content: "It is 5." }, "stop"), { choices: [], usage: { prompt_tokens: 50, completion_tokens: 5, cost: 0.0001 } }]),
    { status: 200, headers: { "content-type": "text/event-stream" } })
  }, { preconnect: () => {} })
  return { fetch, sent }
}

const configured = ConfigProvider.fromEnv({ env: { OPENAI_API_KEY: "test-key" } })

/** One run of the program over the folder: a process that starts, takes one message and ends. */
const runIn = (directory: string, fetch: ReturnType<typeof endpoint>["fetch"], message: string) =>
  Effect.gen(function* () {
    const reply = yield* program(message)
    const conversations = yield* Sessions
    const [first] = yield* conversations.list
    const turns = first === undefined ? [] : turnsOf((yield* conversations.read(first.id)).events)
    return { reply, turns: turns.length, steps: turns.map((one) => one.steps.length), settled: Math.round((yield* (yield* ModelSpend).totals).settled * 1e6) / 1e6 }
  }).pipe(
    Effect.provide(stack(directory)),
    Effect.provideService(ConfigProvider.ConfigProvider, configured),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
  )

describe("the first program", () => {
  test("a run answers with a tool, and the next run goes on with the conversation the folder holds", async () => {
    const ran = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const directory = yield* scratch
      const first = endpoint()
      const one = yield* runIn(directory, first.fetch, "What is 2 + 3?")
      const second = endpoint()
      const two = yield* runIn(directory, second.fetch, "And 2 + 3 again?")
      return { one, two, sent: [first.sent, second.sent] }
    })))
    expect(ran.one).toEqual({ reply: "It is 5.", turns: 1, steps: [2], settled: 0.0003 })
    // The second run is a new process's: a ledger of its own, and the first turn read back from the folder.
    expect(ran.two).toEqual({ reply: "It is 5.", turns: 2, steps: [2, 2], settled: 0.0003 })
    // The second run's first request holds the first turn (its message, the call, the result and the answer) and its own message.
    expect(ran.sent.map((run) => run.map((one) => one.messages))).toEqual([[2, 4], [6, 8]])
    expect(ran.sent.flat().every((one) => one.authorization === "Bearer test-key")).toBe(true)
  })
})

/*
 * The documents quote the program: the README and the docs site's getting started, each a `ts` fence that holds,
 * after its imports, exactly the region above; and the changelog's pending notes while they show it.
 */
describe("the documents that show the first program", () => {
  const root = `${import.meta.dir}/../../../..`
  const region = async () => {
    const lines = (await Bun.file(import.meta.path).text()).split("\n")
    return lines.slice(lines.indexOf("// #region first-program") + 1, lines.indexOf("// #endregion first-program")).join("\n")
  }
  const fencesOf = (text: string) => Array.from(text.matchAll(/^```ts\n([\s\S]*?)\n```$/gm), (match) => (match[1] ?? "").replace(/^(?:import [^\n]*\n)+\n/, ""))

  test("the README and getting started quote it exactly", async () => {
    const program = await region()
    for (const file of ["README.md", "packages/website/src/content/docs/getting-started.md"]) {
      expect({ file, quoted: fencesOf(await Bun.file(`${root}/${file}`).text()).includes(program) }).toEqual({ file, quoted: true })
    }
  })

  test("the changelog's pending notes quote it exactly when they show a program", async () => {
    const changelog = await Bun.file(`${root}/CHANGELOG.md`).text()
    const start = changelog.indexOf("\n## Unreleased\n")
    const pending = changelog.slice(start, changelog.indexOf("\n## ", start + 1))
    const fences = fencesOf(pending)
    if (fences.length > 0) expect(fences.includes(await region())).toBe(true)
  })
})

/** Typechecked copies of the README's runtime-swap showcase and getting-started's six Setup recipes. */
const documentedShowcasesAndRecipes = () => {
  // --- readme-swap ---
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
  // --- end-readme-swap ---
}

const gettingStartedSetupRecipes = () => {
  // --- recipe-1 ---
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
  // --- end-recipe-1 ---

  // --- recipe-2 ---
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
  // --- end-recipe-2 ---

  // --- recipe-3 ---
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
  // --- end-recipe-3 ---

  // --- recipe-4 ---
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
  // --- end-recipe-4 ---

  // --- recipe-5 ---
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
  // --- end-recipe-5 ---

  // --- recipe-6 ---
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
  // --- end-recipe-6 ---
}
void [documentedShowcasesAndRecipes, gettingStartedSetupRecipes]

describe("the README showcases and getting-started setup recipes", () => {
  const root = `${import.meta.dir}/../../../..`
  const stripImports = (code: string) => code.replace(/^(?:import (?:[\s\S]*?)from [^\n]+\n)+\n/, "")

  test("README quotes the SDK showcase and runtime-swap block, and getting-started quotes all six setup recipes", async () => {
    const sourceLines = (await Bun.file(import.meta.path).text()).split("\n")
    const block = (tag: string) =>
      sourceLines
        .slice(sourceLines.indexOf(`  // --- ${tag} ---`) + 1, sourceLines.indexOf(`  // --- end-${tag} ---`))
        .join("\n")

    const readme = await Bun.file(`${root}/README.md`).text()
    const readmeBlocks = Array.from(readme.matchAll(/^```ts\n([\s\S]*?)\n```$/gm), (m) => stripImports(m[1] ?? ""))
    expect(readmeBlocks.includes(block("recipe-6"))).toBe(true)
    expect(readmeBlocks.includes(block("readme-swap"))).toBe(true)

    const guide = await Bun.file(`${root}/packages/website/src/content/docs/getting-started.md`).text()
    const setupSection = guide.slice(guide.indexOf("\n## Setup recipes\n"))
    const bodies = Array.from(setupSection.matchAll(/^```ts\n([\s\S]*?)\n```$/gm), (m) => stripImports(m[1] ?? ""))
    expect(bodies).toEqual([1, 2, 3, 4, 5, 6].map((n) => block(`recipe-${n}`)))
  })
})
