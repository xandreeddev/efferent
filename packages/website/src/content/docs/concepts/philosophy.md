---
title: Philosophy & extensibility
description: How Efferent models an agent runtime after a modal editor — an unopinionated buffer-and-event kernel, pure Effect Layers, your own loop, and four ways plugins compose.
---

Most agent frameworks start by owning the loop, the prompt builder, a plugin
registry, and thirty lifecycle hooks. Every new requirement — streaming UI
views, custom compaction, human approvals, multi-tenant erasure, or a domain
sandbox — forces another hook or config flag into the framework.

Efferent starts from the opposite end, modeled after a modal text editor like
Neovim ([ADR 0001](/docs/decisions/), [ADR 0002](/docs/decisions/)):

- **Core owns buffers and events, never workflow.** `@xandreed/core` holds ids,
  the message and record vocabulary, sessions and their append-only journal
  (`JournalStorage`, `Sessions`), the event bus (`Core`), and the spend ledger
  (`ModelSpend`). It knows nothing of loops, prompts, memories, tools, or IO,
  and runs identically in a browser tab and on Node 24 or Bun.
- **Your program is the loop — and your agent specification is independent of the step backend.**
  Write your turn directly in Effect over `modelAnswer` and `callTool`, or
  author a pure Free-Algebra `AgentSpec` once with `agent(...)` and `defineTool`
  ([ADR 0053](/docs/decisions/)), configure a fixed base `system` prompt and
  progressive `promptParts` (auto-matched from history + request and loadable on
  demand via `loadPromptPart`), add value-based `.aroundTool` guards, and fold
  the exact same `AgentSpec` via `interpretAgent` across `nativeStepBackend`,
  `durableReplayStepBackend`, `promiseForeignStepBackend`, or `simulateAgent`
  without changing a single tool, approval, `showView` UI record, or workspace
  layer.
- **Plugins are plain Effect `Layer`s.** Workflow contracts (`Memory`,
  `Approval`, `Files`, `Shell`, `Search`, `Curator`, `Embedder`, `VectorStore`,
  `VectorSpaces`, `PassageStore`, `JournalErasure`, `SessionIndex`, `Feed`,
  `Tasks`, `Inbox`, `MediaStore`) live
  in `@xandreed/sdk`, and OS/network/database adapters live in
  `@xandreed/sdk/node`. Missing services fail in TypeScript before your program
  runs.

## Core vs. contracts vs. plugins

The architecture separates **state**, **contracts**, and **implementations** at
both the package level and the compiler boundary:

| Layer | Entry | Owns | May import |
| --- | --- | --- | --- |
| **Core kernel** | `@xandreed/core` | Ids, `Message`, `StoredEvent` / `LiveEvent`, `JournalStorage`, `Sessions`, `Core`, `ModelSpend`, and their conformance kits | `effect` alone (zero runtime or model imports) |
| **Workflow contracts** | `@xandreed/sdk` (`contracts/*`) | Domain schemas, tagged errors, pure folds (`turnsOf`, `viewsOf`, `loadedOf`, `grantsOf`, `knowledgeOf`), `modelAnswer`, `callTool`, and port conformance kits | `@xandreed/core`, `effect`, `effect/ai`, sibling contracts — **never** a plugin |
| **Stock plugins** | `@xandreed/sdk` (`plugins/*`) | Browser-safe Effect `Layer`s and Freer bundles (`sessions`, `flatMemory`, `summaryMemory`, `withFacts`, `withKnowledge`, `skills` / `defineFreerSkill` / `freerSkills`, `freer*Tools`, `nativeStepBackend`, `durableReplayStepBackend`, `promiseForeignStepBackend`, `autoApprove`, `feed`, `tasks`, `inProcessJournal`, `webStorageJournal`) | `@xandreed/core` and contracts — **never** another plugin |
| **Runtime edges** | `@xandreed/sdk/node` | Node 24 & Bun IO layers (`directoryJournal` / `erasableDirectoryJournal`, `sqliteJournal` / `erasableSqliteJournal`, `postgresJournal` / `erasablePostgresJournal` / `postgresSessionIndex` / `postgresJournalErasure`, `postgresVectors`, `postgresPassages`, `openAiCompatibleModel`, `anthropicModel`, `openAiCompatibleEmbedder`, `diskFiles`, `processShell`, `directoryMedia`, `sseNodePeer`, `otlpTelemetry`) | `@xandreed/core`, `@xandreed/sdk`, runtime modules, SQL/HTTP clients |

Inside every package, [Foundry](/docs/concepts/foundry/) enforces file roles as
static gates on one shared `ts.Program`:

- `*.entity.ts` — `Schema` definitions, branded ids (`effect/branded-id-fields`), and `Schema.TaggedError` types; zero behavior.
- `*.entity.functions.ts` & `*.usecase.ts` — pure folds, prompt framing, and deterministic state transitions; no raw promises, no `node:`/`bun:` imports, and no `Layer`s.
- `*.port.ts` — `Context.Service` interfaces with explicit error and requirement channels (`effect/no-unknown-requirements`).
- `*.adapter.ts` — Effect `Layer` implementations and foreign IO boundaries (`effect/prefer-effect-fn`).
- `*.conformance.ts` — runnable behavioral check suites (`:checkhealth` for ports), each verified against careless stubs that break individual invariants.

## Four ways plugins compose — and no fifth

In Neovim, extensions compose cleanly because every plugin speaks the same
buffer and autocommand primitives instead of monkey-patching globals. In
Efferent ([ADR 0001](/docs/decisions/), practiced hands-on in
[Lesson 3: A plugin of your own](/learn/your-own-plugin)), a plugin participates
in **four ways, and no fifth**:

| Way | Mechanism | Reach for it when… | Stock examples |
| --- | --- | --- | --- |
| **1. Replace** | Provide another `Layer` for a contract | You want different behavior for the whole part | `flatMemory` ↔ `summaryMemory`; `inProcessJournal` ↔ `directoryJournal` ↔ `sqliteJournal` ↔ `postgresJournal`; `scriptedModel` ↔ `anthropicModel` |
| **2. Wrap** | A higher-order function `<E, R>(inner: Layer<C, E, R>) => Layer<C, E, R>` hiding `inner` via `Layer.provide` | A contract method sees the exact moment you want to enrich, guard, or filter | `withFacts`, `withKnowledge`, `withOwnedKnowledgeByMeaning`, `autoApprove` |
| **3. Event** | `Core.on(definition, handler, { name, wait? })` in a layer's scope | Nobody needs a return value back (metrics, UI status, triggers, cross-session reactions) | Turn token meters, UI notifications, `feed` waking on stored announcements |
| **4. Journal** | `session.append(stored(definition, data))` (or `Sessions.note` / `transact`) | Other parts, later turns, branches, or reloads must read the fact back | `summaryMemory` summaries, `showView` UI records, `approve` grants, `loadSkill` results, `enqueue` inputs |

### Choosing the right extension point

1. **Does a contract method already run at the right moment with the open session in hand?** Write a **higher-order wrapper** around that contract. Because `withFacts(flatMemory)` *is* a `Layer<Memory, ...>`, it cannot be wired in the wrong order relative to consumers.
2. **Does the decision sit between two calls inside a turn** (for instance, stopping early, steering between steps, or asking `approveIn` before a write)? Put it directly in **your loop**. When two hosts write the same block, lift that block into a pure contract helper.
3. **Does nobody need an answer back?** Subscribe with **`Core.on`**. By default listeners run in a bounded sliding background queue; `{ wait: true }` holds the publisher in registration order and propagates failures (unless the publisher asks for `{ listenerFailures: "report" }`). Closing the layer's `Scope` detaches its listeners automatically.
4. **Must later turns, branches, or browser reloads observe it?** Append a **`storedEvent` record** to the journal (`skippable: true` when older or simpler readers can safely pass over it) and fold it purely.

```ts
import { Clock, Effect, Layer, Ref } from "effect"
import { assistantMessageEvent, Core, turnEndedEvent } from "@xandreed/core"
import { estimateTokens, hostNote, Memory, messageText } from "@xandreed/sdk"

// 1. An event plugin (Neovim autocmd style): observes turns in its layer scope and stores nothing.
export const tokenMeter = (report: (line: string) => Effect.Effect<void>) =>
  Layer.effectDiscard(Effect.gen(function* () {
    const core = yield* Core
    const totals = yield* Ref.make({ turn: 0, all: 0 })

    yield* core.on(assistantMessageEvent, (event) => {
      const text = event.message === undefined ? "" : messageText(event.message)
      const out = event.data.usage?.outputTokens ?? estimateTokens(text)
      return Ref.update(totals, ({ turn, all }) => ({ turn: turn + out, all: all + out }))
    }, { name: "token-meter", wait: true })

    yield* core.on(turnEndedEvent, (event) =>
      Effect.flatMap(Ref.getAndUpdate(totals, ({ all }) => ({ turn: 0, all })), ({ turn, all }) =>
        report(`turn ${event.data.turn}: ${turn} output tokens (${all} total)`)),
      { name: "token-meter" })
  }))

// 2. A higher-order Memory wrapper: preserves the cached conversation prefix and appends a transient tail note.
export const withUtcClock = <E, R>(inner: Layer.Layer<Memory, E, R>): Layer.Layer<Memory, E, R> =>
  Layer.effect(Memory, Effect.gen(function* () {
    const memory = yield* Memory
    return Memory.of({
      context: (session) => Effect.gen(function* () {
        const prior = yield* memory.context(session)
        const hhmm = new Date(yield* Clock.currentTimeMillis).toISOString().slice(11, 16)
        return [...prior, { role: "user" as const, content: hostNote(`current time is ${hhmm} UTC.`) }]
      }),
    })
  })).pipe(Layer.provide(inner))
```

Notice why `withUtcClock` appends its `[Host note: ...]` **after** `memory.context(session)` and **never stores** it ([ADR 0005](/docs/decisions/)): every model provider caches prompts by exact prefix. Keeping transient per-request context at the tail means turns 1..N stay byte-identical in the prefix cache, verified by `memoryWrapperConformance`.

## Compile-time tool safety (`defineTool` `Req`, `OwnTools`, and `ToolNeeds`)

Tools are code, never stored in the journal ([ADR 0004](/docs/decisions/)). In the
3-tier Free-Algebra engine ([ADR 0053](/docs/decisions/)), `defineTool` infers the
union of Effect services `Req` yielded across every `yield* ctx.port(...)` and
`yield* ctx.approve(...)` call (bundled directly by `defineFreerSkill` /
`freerSkills` and the zero-layer `freer*Tools` stock helpers), so
`interpretAgent` surfaces every missing service in its returned `Effect` type
without separate handler `Layer`s. When a raw `effect/ai` `Tool` / `Toolkit`
declares Effect services (`dependencies: [Approval, CurrentTurn]` or `[Files]`),
`callTool` computes `ToolNeeds<Tools>` across the entire toolkit, provides
`CurrentTurn` itself, and leaves every remaining service in `R`.

If a host forgets to provide `Files` or `Approval`, **the turn fails to
compile**. And if a caller accidentally widens a toolkit to `Tool.Any` (which
would erase its declared dependencies to `any`), `OwnTools<Tools>` rejects the
call at compile time with an explicit diagnostic message. Tool runtime errors
and handler defects never crash a turn: `callTool` records them as failed
`conversation.tool.result` entries so the model can read what went wrong and
recover on the next step.

## Composition discipline & honest trade-offs

Choosing plain Effect `Layer`s over a custom runtime plugin graph eliminates an
entire class of framework bugs, while carrying four deliberate trade-offs every
host author should know:

1. **Build `Base` once; swap `Upper` stacks in child scopes.** Default `kernel()`
   memoizes its `Layer` blueprint so multiple `Layer.provide(kernel())` branches
   inside one build share a single `Core` bus ([ADR 0050](/docs/decisions/)),
   while Effect `Layer`s in general still let nearer providers shadow outer ones
   silently (and `kernel({ capacity })` or stateful store layers build fresh
   instances per call). Build `Base` (`kernel()`, `JournalStorage`, `Sessions`,
   `ModelSpend`) once in your outer scope, and build replaceable upper stacks
   (`Memory`, event listeners, tools) in child scopes (`Scope.fork` /
   `Scope.close`, as pinned in [The guide](/docs/guide/#replacing-a-part)).
2. **Keep higher-order wrappers single-contract.** Because `Layer` outputs are
   contravariant, passing a `Layer<Memory | ExtraService, E, R>` into a wrapper
   typed `<E, R>(inner: Layer<Memory, E, R>) => Layer<Memory, E, R>` compiles
   and hides `ExtraService`. Stack wrappers directly on the single contract
   plugin (`withFacts({ limit: 20 })(withUtcClock(flatMemory))`), then merge sibling layers
   above.
3. **Wrap tool execution with `aroundTools`, or wrap the port a tool calls.**
   Unlike `Memory` or `Approval`, tools are `Toolkit` values rather than a
   kernel `Context.Service`, and step workflows (`enqueue`, `curate`,
   `indexPassages`) are plain Effects over `Sessions` or storage ports. Wrap
   every known call of a `Toolkit.WithHandler` outside-in with
   `aroundTools(wrapper)(toolkit)` (preserving `OwnTools` and `ToolNeeds`; note
   that truncated or non-object JSON argument strings refused upfront by
   `callTool` as `IncompleteArguments` or `ArgumentsNotAnObject` bypass
   `aroundTools` just as they bypass handlers), or
   wrap the port a tool acts on (for example, wrapping `Files` to enforce
   read-only paths, as in [Lesson 16: Workspace](/learn/workspace)).
4. **Choose the journal store and queue that match your topology.**
   `directoryJournal` / `erasableDirectoryJournal` and `sqliteJournal` /
   `erasableSqliteJournal` hold a single-writer lockfile and pair with
   `recoverTurns` on startup ([ADRs 0024, 0050](/docs/decisions/)). Multi-process
   hosts use `postgresJournal`, `postgresSessionIndex`, `postgresJournalErasure`,
   or `erasablePostgresJournal` (`@xandreed/sdk/node`) with compare-and-swap
   sequence keys, database-clock timestamps (`JournalStorage.now`), expiring
   turn claims (`sessions({ claim: { holdFor } })`), transactional turn
   admission (`sessions({ admit })`), and the journal-backed `enqueue` /
   `takeSteers` / `takeNext` queue ([ADRs 0038–0052](/docs/decisions/)), whereas
   `Inbox` serves single-process hosts that want an awaitable in-memory `reply`
   per message.

## Where to go next

- **[Functional design, from scratch](/docs/concepts/functional-design/)**: a
  ground-up TypeScript guide to pure folds, tagged values, Effect `Layer`s,
  generator free algebras, and `.around*` / `.on` composition.
- **[Production multi-tenant host](/docs/concepts/production-host/)**: end-to-end
  Postgres, `pgvector`, SSE feeds, `withSpendCap`, `withMedia`, `modelCurator`,
  and GDPR erasure blueprint.
- **[Lessons learned](/docs/concepts/lessons/)**: the ten design lessons
  distilled from ADRs 0001–0053, mapped to the interactive browser lessons.
- **[Learn by building](/learn/)**: edit and break real kernel programs in your
  browser across 7 progressive arcs.
- **[The guide](/docs/guide/)**: the complete contract-by-contract manual with
  pinned test snippets.
- **[The reviewer](/review/)**: how `@xandreed/review` composes multi-turn pull
  request reviews and bubblewrap sandboxes on the kernel.
