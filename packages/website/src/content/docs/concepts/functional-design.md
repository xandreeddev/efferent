---
title: Functional design, from scratch
description: A plain-TypeScript guide to the functional ideas inside Efferent — pure journal folds, failures as values, Effect layers, generator free algebras, onion middleware, and passive observers — with zero category-theory prerequisites.
---

If you open the [Architecture explorer](/architecture/) or read [ADR 0053](/docs/decisions/), you will meet functional-programming names like *pure folds*, *tagged errors*, *Effect layers*, *free algebras*, *Kleisli interceptors*, and *coalgebraic observers*.

You do **not** need a background in Haskell or category theory to use — or extend — any part of Efferent. Every one of those names refers to a small, practical TypeScript pattern you can understand in five minutes using tools JavaScript already has (`Array.reduce`, tagged union objects, `function*` generators, and wrapper functions).

This guide builds each idea from scratch: first the everyday production bug in ordinary `async`/`await` code, then the plain-TypeScript fix, then how it appears in `@xandreed/core` and `@xandreed/sdk`, and finally why functional programmers gave it its technical name.

---

## Why agents push ordinary `async` code past its breaking point

In a standard CRUD endpoint, an `async` function that mutates a local object and wraps IO in `try/catch` works fine: one request arrives, one response leaves, and nothing survives in between.

An AI agent breaks every assumption behind that style:

1. **Conversations branch and resume.** Users reload browser tabs, servers restart mid-workflow, and sessions fork at Turn 3 ([Lesson 15: Branches](/learn/branches/)) to try a different path. Mutable in-memory flags (`this.approvedTools.add("write")`) silently drift from stored history.
2. **Most "errors" are actually conversation.** When a tool says *"Ask a tier 1 hint first"* or *"Cannot divide by zero"*, nothing crashed — the model needs to read that refusal as data on the next step and adjust.
3. **Providers cache prompts by exact byte prefix.** Changing a single character near the top of `system` invalidates your provider's KV cache across the entire conversation ([Lesson 1](/learn/your-first-agent/), [Lesson 5](/learn/compaction/)).
4. **Tools run concurrently and talk to real infrastructure.** You want to know *at compile time* whether a tool requires `Files`, `Approval`, or `ModelSpend`, and you never want a dropped telemetry WebSocket to crash an expensive model turn.
5. **You want to swap the execution engine without rewriting your harness.** The exact same tools, progressive skills, prompt parts, and guards should run over Postgres in production, checkpoint replay on workers, a foreign Promise SDK in `@xandreed/evals`, and a sub-millisecond in-memory simulator in `bun test` ([Lesson 21: Portable agents](/learn/portable-agents/)).

Five functional habits solve those five problems directly.

---

## 1. State is an append-only journal + a pure fold (`Array.reduce`)

### The mutable trap

Suppose your agent lets a user click **"Always allow `notes.write`"** or lets a tool display a live summary card in the UI. The tempting OOP move is a sidecar map on an agent instance:

```ts
// Fragile: lives outside the conversation log!
class StatefulSession {
  approvedCategories = new Set<string>()
  cards = new Map<string, Card>()
}
```

The moment your process restarts, or the user forks the conversation at an earlier turn (`Sessions.fork`), `approvedCategories` and `cards` are either empty or wrong.

### The functional move: store events, compute state on read

Instead of mutating sidecar fields, Efferent keeps **one** ordered, append-only list of `StoredEvent` records per session — the **journal** — and computes current state with a **pure fold** (a deterministic `Array.reduce` function from `ReadonlyArray<StoredEvent>` to a value, with zero side effects):

```ts
import { grantsOf, loadedOf, turnsOf, viewsOf } from "@xandreed/sdk"

// Every answer comes from folding the exact same journal array:
const turns    = turnsOf(journal)    // closed and open turns with their messages
const views    = viewsOf(journal)    // latest UI Card / Table / List per ViewId
const unlocked = loadedOf(journal)   // skill ids unlocked so far in this session
const grants   = grantsOf(journal)   // "always approve" categories granted so far
```

Because `grantsOf`, `viewsOf`, `loadedOf`, and `knowledgeOf` are pure functions of the record list:

- **Reloading is free.** Persist the journal (`webStorageJournal`, `sqliteJournal`, `postgresJournal`), reload the process, run the fold, and you have the exact same state.
- **Branching is free.** Forking a conversation after Turn 3 copies records up to Turn 3's end. Folding the branch automatically includes grants and unlocked skills from Turns 1–3 and none from Turn 4.
- **Prompt caching stays intact.** Because old records are never mutated in place — even compaction ([Lesson 5](/learn/compaction/)) appends a `plugin.summary.summarized` record rather than deleting history — consecutive prompts share long, byte-identical prefixes.

---

## 2. Failures and refusals are values, never `throw`

### Why `throw` hurts agents

In idiomatic JavaScript, `throw new Error(...)` jumps up the call stack to the nearest `catch (err)` block, erasing all type information along the way (`err` is `unknown`). Inside an agent tool or guard, `throw` lumps three completely different situations together:

| What happened | Examples | Who should handle it? |
| --- | --- | --- |
| **Domain refusal or expected tool failure** | `"cannot divide by zero"`, `"Try a tier 1 hint first"`, user clicked **Refuse** | **The model**, as a normal `isFailure: true` tool result on the next step |
| **Infrastructure failure** | HTTP 429 rate limit, dropped Postgres connection, expired turn claim | **The host / retry plan**, via typed recovery (`Effect.catchTag`, `ExecutionPlan`) |
| **Defect (a bug in code)** | `TypeError: undefined is not an object` | **Telemetry & spans** (caught at the tool boundary so one broken tool still records a clean failed result) |

### Returning outcomes as tagged values

In Efferent, expected failures and absences never `throw` and never return `null | undefined`:

- **Absence** is `Option.Option<A>` (`Option.some(value)` or `Option.none()`).
- **Synchronous validation** is `Result.Result<A, E>` (`Result.succeed(a)` or `Result.fail(e)`).
- **Tool failures** inside `defineTool` return values via `yield* ctx.fail(...)` or `yield* ctx.fromResult(...)`:

```ts
import { Schema } from "effect"
import { defineTool } from "@xandreed/sdk"

export const divide = defineTool("divide", {
  description: "Divide a by b.",
  parameters: Schema.Struct({ a: Schema.Number, b: Schema.Number }),
  success: Schema.Number,
  failure: Schema.String,
  execute: function* ({ a, b }, ctx) {
    if (b === 0) {
      return yield* ctx.fail("cannot divide by zero")
    }
    return a / b
  },
})
```

- **Middleware refusals** inside `.aroundTool` return `ctx.refuse("...")` — a plain `{ _tag: "Refused", ... }` value — without throwing an exception.
- **Service errors** across ports are `Schema.TaggedError` classes (`JournalStorageError`, `SessionRefused`, `AgentEngineError`) matched by `_tag` with `Effect.catchTag` or `Match.valueTags`, never `instanceof`.

---

## 3. `Effect<Success, Error, Requirements>` and `Layer`

If you have never used [Effect](https://effect.website) before, here is the entire mental model in one comparison with `Promise`:

| Question | `Promise<User>` | `Effect.Effect<User, DbError \| NotFound, Database>` |
| --- | --- | --- |
| **When does it run?** | Eagerly — the moment the function is called | Lazily — it is an immutable **plan** that does nothing until interpreted |
| **What errors can happen?** | Untyped (`catch (e: unknown)`) | Typed in the second parameter (`DbError \| NotFound`) |
| **What services does it need?** | Hidden globals or manual constructor args | Typed in the third parameter (`Database`) — **missing services fail `tsc`!** |
| **Can it be cancelled cleanly?** | Manual `AbortController` plumbing | Built-in fiber interruption & `Scope` finalizers |

Inside `Effect.gen(function* () { ... })`, `yield*` is Effect's `await`:

```ts
import { Effect } from "effect"
import { Sessions } from "@xandreed/core"

const listConversations = Effect.gen(function* () {
  const sessions = yield* Sessions       // asks the environment for the Sessions port
  return yield* sessions.list            // runs `list`, propagating its typed errors
})
// Inferred type: Effect.Effect<ReadonlyArray<SessionHeader>, JournalStorageError, Sessions>
```

### Ports (`Context.Service`) and plugins (`Layer`)

- A **port** (`Context.Service`) is an interface tag naming one capability: `JournalStorage`, `Sessions`, `Memory`, `Approval`, `Files`, `LanguageModel`, or `StepBackend`.
- A **plugin** (`Layer.Layer<Provided, Error, Required>`) is an implementation of a port whose type states what other ports it needs. For example, `sessions()` provides `Sessions` and requires `JournalStorage | Core`.
- When you wire your program at the edge (`program.pipe(Effect.provide(stack))`), TypeScript checks that every required service in `R` has been satisfied (`R = never`).

To keep plugins from turning into a tangled web of hooks, plugins in Efferent compose in **four ways, and no fifth** ([Philosophy & extensibility](/docs/concepts/philosophy/)):

1. **Replace** a port's `Layer` (`flatMemory` ↔ `summaryMemory`; `nativeStepBackend` ↔ `promiseForeignStepBackend`).
2. **Wrap** a port's `Layer` with a higher-order function (`withFacts(options)(flatMemory)`; `durableReplayStepBackend({ runId })`).
3. **Observe** events on `Core.on` inside a layer's scope ([Lesson 3](/learn/your-own-plugin/)).
4. **Record** a `storedEvent` in the journal for pure folds to read back.

---

## 4. Free algebras & `function*` generators: separate the recipe from the chef

This is the core idea behind Efferent's 3-Tier Free-Algebra architecture ([ADR 0053](/docs/decisions/), explored hands-on in [Lesson 21: Portable agents](/learn/portable-agents/)).

### What "algebra" and "free algebra" mean in plain English

Strip away the textbook notation:

- An **algebra** (more precisely, an *operation signature*) is simply **a closed menu of instructions and what each instruction returns**. For an agent turn, that menu has ten step instructions (`AssemblePrompt`, `Infer`, `ExecuteTools`, `DrainSteers`, `EmitView`, `LoadPromptPart`, `Subturn`, `ReadState`, `RecordNote`, `Finish`).
- **"Free"** means **uncommitted data**: instead of immediately calling OpenAI or writing to Postgres when a step is reached, your agent builds a pure **recipe** made of those instruction objects, with *zero* premature execution.
- An **interpreter** is the chef that reads one instruction object at a time, runs it against a specific backend (Postgres, a checkpoint store, a foreign Promise SDK, or a test simulator), and hands the typed answer back to the recipe.

### Why JavaScript `function*` generators are the secret weapon

In older functional languages, building a free-algebra recipe meant nesting `.flatMap(...)` callbacks ten levels deep.

JavaScript already has native syntax for pausing a pure function, handing a data object to an outer runner, and resuming with the answer: **`function*` generators with `yield*`!**

There is one famous TypeScript quirk: raw `yield x` gives every yield point inside a `function*` the *same* `TNext` return type. Efferent solves that in twelve lines (`FreerOp` in `@xandreed/sdk`) by delegating via `yield*` to a tiny `[Symbol.iterator]()` wrapper that pairs each instruction packet with its own typed callback slot:

```ts
// Every `yield*` expression infers its own exact return type, with zero `as any` casts!
customLoop({ maxSteps: 5 }, function* (step) {
  for (let n = 1; n <= 5; n++) {
    const prompt = yield* step.assemblePrompt()      // inferred: PromptTicket
    const reply  = yield* step.infer(prompt)         // inferred: StepInferReply
    if (reply.calls.length === 0) {
      return yield* step.finish("completed", reply.text)
    }
    yield* step.executeTools(reply.calls)            // inferred: ReadonlyArray<StepToolOutcome>
    if (n < 5) yield* step.drainSteers()             // inferred: ReadonlyArray<DrainedSteer>
  }
  return yield* step.finish("step-cap", "Stopped after 5 steps.")
})
```

And because `90%` of tool-using agents run a standard loop shape, `@xandreed/sdk` provides closed declarative topologies — `reactLoop`, `parallelReadsSequentialWrites`, and `stateGraphLoop` — that `inspectAgent(spec)` can inspect statically *before* spending a single token, and that compile down into the **exact same generator step stream** as `customLoop`.

### The 3-tier architecture at a glance

```mermaid
flowchart TD
  T1["Tier 1 · Pure Recipe (FacetedAgentSpec)<br/>agent(name).system(...).tools(...).with(cap).use(flow) + defineTool<br/>Pure data & function* generators · zero throw · zero async · inspectAgent()"]
  T2["Tier 2 · Effect 4.0.7 Middle Runtime (interpretAgent)<br/>Scopes & cancellation · 3-ring SealedFloor .around*() · isolated .on()<br/>skills & promptParts folding · scopedModelSpend sub-budgets"]
  T3A["nativeStepBackend<br/>Sessions + Memory + LanguageModel"]
  T3B["durableReplayStepBackend<br/>StepCheckpointStore crash replay"]
  T3C["promiseForeignStepBackend<br/>External async/await SDKs"]
  T3D["simulateAgent<br/>&lt;0.2ms zero-IO + forkAtStep"]

  T1 --> T2
  T2 --> T3A
  T2 --> T3B
  T2 --> T3C
  T2 --> T3D
```

1. **Tier 1 (`agent` + `defineTool`)** describes *what* your agent has (tools, skills, base `system` prompt, progressive `promptParts`, `.around*` guards, `.on` observers, and loop topology). When a tool calls `yield* ctx.port(Files, (f) => f.read(path))`, TypeScript automatically collects `Files` into the agent's required services!
2. **Tier 2 (`interpretAgent`)** is the shared Effect 4.0.7 middle runtime. It enforces resource scopes, cancellation, middleware ordering, observer fault-isolation, deterministic parallel tool result order, and hierarchical sub-agent spend caps once for every backend.
3. **Tier 3 (`StepBackend`)** is a single swappable `Layer<StepBackend>` that carries out the raw step IO — verified by the seven-check `stepBackendConformance` kit.

---

## 5. Onion wrappers (`.around*`) vs. passive observers (`.on`)

Many frameworks give you a single bag of lifecycle hooks (`onBeforeTool`, `onAfterTool`) ordered by magic `priority: 10` numbers. Two bugs always follow: hooks run in surprising orders as teams add more plugins, and a crash inside a passive metrics callback kills the user's turn.

Efferent splits interception and observation into two distinct tools with opposite guarantees:

### `.aroundTool` (and `.aroundPrompt`, `.aroundInfer`): onion middleware

*(Technical name: **Kleisli middleware** — composing effectful functions `Input → Effect<Output>` outside-in.)*

Each `.aroundTool` wraps the inner pipeline like layers of an onion (`outer(inner(tool))`). An outer guard runs *first* on the way in and *last* on the way out:

```ts
const guarded = agent("tutor")
  .init({
    tools: [giveHint],
    prompts: { system: "Guide step by step." },
    setup: function* () {
      return { allowedTier: 1 as 1 | 2 | 3 }
    },
  })
  .aroundTool("giveHint", function* (call, next, ctx) {
    // `call.params` is statically narrowed to `giveHint`'s schema!
    const { allowedTier } = yield* ctx.state.get
    if (call.params.tier > allowedTier) {
      // Short-circuit with a pure value: inner wrappers and `giveHint` do not run.
      return ctx.refuse(`Ask a tier ${allowedTier} hint first.`)
    }
    const out = yield* next()
    if (out._tag === "Executed" && allowedTier < 3) {
      yield* ctx.state.update(() => ({ allowedTier: (allowedTier + 1) as 1 | 2 | 3 }))
    }
    return out
  }, { label: "tier-gate" })
  .use(reactLoop({ maxSteps: 5 }))
```

### `.on(event, handler)`: read-only, fault-isolated observers

*(Technical name: **coalgebraic observer / sink** — a one-way tap `Event → void` that observes outputs without feeding back into state transitions.)*

`.on("TurnStarted" | "PromptAssembled" | "TextDelta" | "ToolStarted" | "ToolFinished" | "TurnEnded", handler)` enforces two protections:

- **Compile-time read-only check (`ForbidCurrentTurn<R>`):** An `.on(...)` observer is forbidden at the type level from requiring `CurrentTurn` to mutate the open turn's journal.
- **Runtime fault isolation:** `interpretAgent` isolates every `.on(...)` callback so a thrown error or failed network call logs a warning and **never** aborts the turn.

---

## 6. Conformance kits: testing laws, not just TypeScript interfaces

TypeScript verifies that your custom `JournalStorage`, `Memory`, or `StepBackend` implements the right method signatures. It *cannot* verify runtime laws like:

- *"If three tool calls run in parallel (`concurrency: 3`) and call #3 finishes first, their results still commit to the journal in `calls[0], calls[1], calls[2]` order."*
- *"Emitting a UI card (`ctx.emitView`) updates `viewsOf(journal)` without leaking a single token into the LLM prompt."*
- *"Rejecting an optimistic sequence conflict returns `SeqConflict` without partially writing events."*

Every stateful port and extensibility primitive in Efferent ships a runnable **conformance kit** (`journalStorageConformance`, `sessionsConformance`, `memoryConformance`, `stepBackendConformance`, `stepCheckpointStoreConformance`, `capabilityConformance`, `opConformance`, `flowConformance`, and more). Every kit is itself unit-tested in CI against **careless stubs** — deliberately defective implementations that break one law each — proving that every check actually catches the bug it names. You can run kits live in the browser in [Lesson 7](/learn/keep-the-conversation/), [Lesson 12](/learn/test-your-agent/), [Lesson 21](/learn/portable-agents/), and [Lesson 22](/learn/enterprise-sdk/).

---

## Plain-English glossary

Whenever you spot one of these terms in `/architecture`, an ADR, or a docstring, here is its everyday TypeScript translation:

| Term | Plain-TypeScript meaning |
| --- | --- |
| **Algebra / Step signature** | The closed union of allowed step instruction objects (`AssemblePrompt`, `Infer`, `ExecuteTools`, …) and what each returns. |
| **Free algebra (`AgentSpec`)** | An uncommitted agent recipe built from pure data and `function*` generators, inspected or handed to any interpreter (`interpretAgent`) later. |
| **Coyoneda `[Symbol.iterator]` trick** | Wrapping a yielded instruction object with a typed one-shot `resolve` callback so `yield*` in TypeScript infers exact per-step return types without casts. |
| **Fold (`turnsOf`, `viewsOf`, …)** | A pure `Array.reduce` over the append-only journal that derives current state without sidecar mutation. |
| **Port (`Context.Service`)** | A typed interface identifier (`Memory`, `Files`, `StepBackend`) requested by code and supplied at the edge. |
| **Layer (`Layer.Layer<Out, Err, In>`)** | An Effect blueprint that constructs one or more ports from their dependencies. |
| **Higher-order layer / wrapper** | A function `(inner: Layer<Memory>) => Layer<Memory>` that enriches or guards a service while exposing the same interface (`withFacts`, `durableReplayStepBackend`). |
| **Kleisli middleware (`.around*`)** | Outside-in onion wrapper `(call, next, ctx) => ...` around prompt assembly, inference, or tools that returns refusals as values (`ctx.refuse`). |
| **Coalgebraic observer (`.on`)** | A read-only, fault-isolated event listener (`TextDelta`, `ToolFinished`, …) that cannot mutate the open turn or crash it on failure. |
| **`opFingerprint`** | A deterministic hash of a step's index, opcode, and inputs used by `durableReplayStepBackend` to verify crash-replay steps match before reusing saved receipts. |
| **Byte-stable prompt prefix** | Keeping `system` and earlier conversation messages unchanged from Turn 1 onward (attaching dynamic `promptParts` and `[Host note: ...]` items at the tail) so model providers reuse cached KV prefixes. |
| **Conformance kit** | A shipped array of executable behavioral checks that any implementation of a port must pass. |

---

## Where to go next

- **[Tutorial: Build an enterprise Agent SDK](/docs/concepts/sdk-tutorial/)** & **[Core interfaces reference](/docs/concepts/sdk-interfaces/)**: build shareable `defineCapability` facets, staged `flow()` statecharts with `P.*` patterns, and `createAgentSdk` governance floors.
- **[Free-algebra agents, from scratch (4-part blog series)](https://xandreed.dev/series/free-algebra-agents-from-scratch/)**: build the generator free-algebra engine from a 24-line `while` loop up to four swappable `StepBackend`s in standalone TypeScript.
- **[The learn track](/learn/)**: 22 interactive browser lessons starting from a three-step `tutor` in [Lesson 1](/learn/your-first-agent/) up to live `StepBackend` swaps in [Lesson 21](/learn/portable-agents/) and organization SDKs in [Lesson 22](/learn/enterprise-sdk/).
- **[Architecture explorer](/architecture/)**: interactive diagrams, encoding trade-offs, and laws for all three tiers.
- **[Philosophy & extensibility](/docs/concepts/philosophy/)**: the modal-editor kernel model and the four ways plugins compose.
- **[The guide](/docs/guide/)**: contract-by-contract reference with executable test excerpts.
