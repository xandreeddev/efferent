---
title: Lessons learned
description: Ten architectural lessons from building, auditing, and evolving Efferent — linked to the ADRs that record them and the interactive browser lessons where you can test each one.
---

Efferent's current kernel (`@xandreed/core`, `@xandreed/sdk`, and
`@xandreed/sdk/node`) is the result of building a full 24-package agent harness,
auditing every failure mode in production and evaluations, and distilling what
worked into 48 [architectural decision records (ADRs 0001–0053)](/docs/decisions/) and 21
[interactive browser lessons](/learn/).

Here are the ten core lessons behind the framework — and where you can run and
break each idea yourself.

## 1. Delete bespoke plugin graphs; let Effect `Layer`s and your own loop compose

Earlier releases shipped `Agent.define`, string-keyed `requires` / `provides`
manifests, a custom topological graph resolver, and a configurable `StepLoop`.
Two repository-wide audits showed that userland dependency planners mostly
re-invent what Effect's `Layer` and `Scope` already guarantee — while turning
compile-time missing-service errors into runtime surprises.

- **What replaced it ([ADRs 0001–0004, 0036, 0050](/docs/decisions/)):** Plugins are
  plain `Layer`s, boundaries are checked statically by Foundry, and your program
  writes its own `for` / `while` loop over `modelAnswer` and `callTool` (with
  `aroundTools` for cross-cutting tool wrappers, and `callTool` refusing
  truncated non-JSON or non-object JSON arguments as `IncompleteArguments` or
  `ArgumentsNotAnObject` before reaching the toolkit or any wrapper so the model
  recovers in the same turn).
- **Try it live:** [1. Your first agent](/learn/your-first-agent) ·
  [2. Tools](/learn/tools) · [3. A plugin of your own](/learn/your-own-plugin)

## 2. Sliding context windows destroy prompt caching

Dropping the oldest turn on every new message seems like the simplest way to
stay under a token budget — until you inspect provider cache hits. Once full, a
sliding window shifts byte 0 of the conversation on **every single turn**,
reducing prompt-cache reuse to zero.

- **What replaced it ([ADRs 0008, 0011, 0037](/docs/decisions/)):** Efferent
  retired `windowMemory`. Use `flatMemory` or `flatMemoryWith({ pointers })`
  (stateless render-time clipping of oversized tool results via `pointed`, paged
  on demand with `readResultTool` / `ReadResult`), and `summaryMemory` when a hard token ceiling
  matters: it folds older turns in one batch so the cached prefix holds across
  every turn between folds.
- **Try it live:** [5. Compaction](/learn/compaction) ·
  [8. Pointers](/learn/pointers)

## 3. UI views, active skills, queued inputs, and approvals belong in the journal — not side stores

Whenever state lives in an in-memory `Map` or a separate config file beside the
conversation journal, reloading a process or cutting a branch splits what the
agent *thinks* happened from what the journal recorded.

- **What replaced it ([ADRs 0009, 0012, 0013, 0042](/docs/decisions/)):**
  - **UI surfaces (`showView` / `viewsOf`):** Stored as records tagged `ui`
    bearing no conversation message — clients fold them identically live and on
    reload, and the model never re-reads old UI payloads in its prompt.
  - **Skills (`defineFreerSkill` / `freerSkills`, `defineSkill` / `skills`, `loadedOf`):** Loaded by a `loadSkill`
    tool call whose `SentWhole` result *is* the instructions; `offered(journal)`
    folds active tools directly from the journal with zero side registries.
  - **Approvals (`approve`, `grantsOf`) & Queues (`enqueue`, `takeSteers`, `takeNext`):**
    Standing `"Always"` grants are folded from `plugin.approval.decided`
    records, and a taken queued message is stored as a single
    `conversation.user.message` carrying its `queued` receipt.
- **Try it live:** [6. Render](/learn/render) ·
  [9. Approvals](/learn/approvals) · [10. Skills](/learn/skills)

## 4. Sub-agents, branches, background tasks, and knowledge are all sessions

Agent systems often invent separate storage abstractions for delegated workers,
conversation forks, async jobs, and long-term memory. In Efferent, **a session
is the universal unit of ordered state**:

- **Sub-agents ([ADRs 0006, 0051](/docs/decisions/)):** Child sessions created with
  `parent` set to the caller's session (`CurrentTurn`), bounded by parent-chain
  depth; sub-agents can run under a reserved `plugin.*` owner to stay out of
  `SessionIndex.owned(owner)` while `SessionIndex.children(parent)` pages direct
  child sessions across every owner.
- **Branches ([ADR 0016](/docs/decisions/)):** `Sessions.fork(id, { through })`
  copies a journal atomically in storage up to a closed turn (`branch: { of, through }`),
  preserving prior context and `"Always"` approvals without re-announcing old events.
- **Background tasks ([ADR 0018](/docs/decisions/)):** Run in a child session on
  the `tasks` layer scope and deliver their report into the host's single input
  queue (`TaskReports.deliver` → `taskReport`), avoiding `Stream.merge`
  read-ahead hazards.
- **Try it live:** [4. Sub-agents](/learn/sub-agents) ·
  [15. Branches](/learn/branches) · [17. Background tasks](/learn/background-tasks)

## 5. Curate long-term memory *after* the turn, never quote the assistant, and fuse words with meaning

Letting an agent maintain its own knowledge graph via tool calls mid-turn wastes
steps, merges distinct entities when small embeddings score `Lisbon` closer to
`Paris` than `Lisboa`, and lets hallucinated assistant prose launder itself into
permanent memory ([ADR 0019](/docs/decisions/), superseded by
[ADR 0022](/docs/decisions/)).

- **What replaced it ([ADRs 0014, 0021–0025, 0046–0051](/docs/decisions/)):**
  - Lightweight cross-session preferences can use `freerFactTools` (or `factTools`) + `withFacts`.
  - Rich long-term memory runs **post-turn** through `curate(session, source)`
    with a `Curator`. Every extracted memory must cite a verbatim quote from the
    **user, a tool, or the host — never the assistant** (`KNOWLEDGE_CHECKS`
    drops violations item-by-item).
  - Recall (`withKnowledge` / `withOwnedKnowledgeByMeaning`, and standalone
    `recallKnowledgeByMeaning` / `recallOwnedKnowledgeByMeaning` for on-demand
    memory-search tools and endpoints) seeds entities from
    the conversation, fuses entity matches + kernel BM25 + unit-vector cosine
    search (`Embedder` + `VectorStore` / `VectorSpaces`), walks connected
    subjects, and degrades cleanly to words-only if the embedder fails
    (`EmbedFailed`), without failing the turn.
  - Multi-owner hosts isolate each user's knowledge session by SHA-256 owner key
    (`ownedKnowledgeId`), hash vector keys (`meaningKey` stores no raw user
    sentences), screen sources before journaling (`SourceScreen`), and fence
    GDPR erasures by generation (`eraseOwnedKnowledge`, `erasablePostgresJournal`).
- **Try it live:** [11. Remember](/learn/remember) ·
  [18. Connected memory](/learn/connected-memory) ·
  [20. Recall by meaning](/learn/recall-by-meaning)

## 6. Plan streams before the first token, and hold worst-case spend before HTTP

Retrying a streaming model call *after* partial text has already reached the UI
duplicates sentences; checking token budgets *after* a response arrives lets
concurrent calls blow past spend caps.

- **What replaced it ([ADRs 0015, 0020, 0026, 0030, 0032, 0051](/docs/decisions/)):**
  - `planned(plan)` applies Effect's `ExecutionPlan` before `modelAnswer`:
    failures before the first text or tool call retry or fall back across
    providers (`retryable`), whereas any failure after content starts becomes a
    final `AnswerCut`.
  - `openAiCompatibleModel`, `anthropicModel`, and `openAiCompatibleEmbedder`
    acquire a worst-case hold in `ModelSpend` via `Effect.acquireRelease`
    **before** sending HTTP bytes, settle at reported bill/usage on completion,
    write settled `efferent.model.cost` and `efferent.cost.basis` (plus
    `gen_ai.usage.reasoning.output_tokens` on `openAiCompatibleModel`) onto the
    open call span, and release holds on unsent or 4xx-refused requests.
- **Try it live:** [14. Model failures](/learn/model-failures)

## 7. Multi-writer concurrency needs store clocks and expiring claims, not global locks

Single-process agents (`directoryJournal`, `sqliteJournal`) are simplest with an
exclusive holder file and `recoverTurns` on boot ([ADR 0024](/docs/decisions/)).
Multi-server deployments over Postgres cannot rely on local process clocks or
OS lockfiles.

- **What replaced it ([ADRs 0038–0045](/docs/decisions/)):** `postgresJournal`
  takes no process lock: primary-key sequence constraints reject losing writers
  (`SeqConflict` → `SessionBusy`), `JournalStorage.now` stamps with Postgres
  `clock_timestamp()`, `sessions({ claim: { holdFor } })` expires abandoned
  claims automatically, `Sessions.cancel` stops turns through the journal across
  processes, `sessions({ admit })` runs quota checks inside the opening SQL
  transaction, and `Feed` (`serveSse` + `sseNodePeer`) streams owner-checked
  SSE catch-up and live frames with `Last-Event-ID` resumption.
- **Try it live:** [7. Keep the conversation](/learn/keep-the-conversation) ·
  [The guide: Postgres & Feeds](/docs/guide/#a-store-that-outlives-its-process)

## 8. The workspace is the world the agent acts on — and tools never decide permission

Mixing filesystem reads into prompt-building state blurs what the model saw
when, and baking permission prompts inside file tools couples tools to one UI.

- **What replaced it ([ADRs 0017, 0028](/docs/decisions/)):** `Files`, `Shell`,
  and `Search` are world ports reached only by tools (`freerFileTools` / `fileTools`,
  `freerShellTools` / `shellTools`, `freerSearchTools` / `searchTools`). Permission belongs to the application: wrap `Files` to confine
  paths, call `approveIn` in your loop, or compose `autoApprove` over `Approval`.
  `processShell` passes only explicit `env` maps (never ambient `process.env`)
  and sends `SIGKILL` to the entire process group on timeout, interrupt, or
  scope close.
- **Try it live:** [16. Workspace](/learn/workspace) ·
  [9. Approvals](/learn/approvals)

## 9. Mocks lie; careless-stub conformance kits, calibrated graders, and Foundry gates don't

A mock test only proves your code agrees with your own assumptions, an
uncalibrated LLM-as-judge silently rubber-stamps bad answers, and coding
conventions decay under fast iteration unless the compiler enforces them.

- **What replaced it ([ADR 0010](/docs/decisions/), [Foundry](/docs/concepts/foundry/), [Evals](/docs/concepts/evals/)):**
  - Every stateful port ships a conformance kit tested against **careless stubs**
    (fakes that drop metadata, skip owner checks, or leave child processes
    alive) — if a careless stub passes, the kit itself fails CI.
  - `@xandreed/evals` separates execution from grading, reports Wilson
    confidence intervals across repetitions, and calibrates semantic judges
    (`defineGraderCalibration`) against human-labeled false-pass / false-fail
    cases before a judge can gate a suite.
  - `@xandreed/foundry` enforces zero-baseline Effect & boundary rules
    (`effect/no-try-catch`, `effect/no-nullable-return`,
    `effect/match-over-tag-switch`, `effect/no-as-any`,
    `effect/no-unknown-requirements`, `effect/no-silent-ignore`,
    `effect/require-concurrency-option`), while `@xandreed/review` ([/review/](/review/))
    dogfoods multi-turn PR review on the kernel itself.
- **Try it live:** [7. Keep the conversation](/learn/keep-the-conversation) ·
  [12. Test your agent](/learn/test-your-agent) ·
  [13. Evals](/learn/evals) ·
  [19. Grade the grader](/learn/grade-the-grader)

## 10. Split what an agent specifies from the backend that executes its steps

Locking tool definitions, progressive skills, approval policies, and UI view
emissions inside one framework's proprietary loop prevents teams from running
fair A/B comparisons across execution backends — or reusing their tested harness
when experimenting with another runtime.

- **What replaced it ([ADR 0053](/docs/decisions/), [ADR 0054](/docs/decisions/)):** `defineTool(..., { risk })`,
  `defineCapability` (`withCap`, isolated per-turn `CapState`), staged `flow()` /
  `flow.loop()` statecharts (`P.*` dual-carrier patterns, `flowSlot`, `defineOp`),
  `createAgentSdk` (`defaults` vs non-bypassable `enforced` `SealedFloor` +
  canonical `AgentIr`), and `agent(name).system(...).tools(...).with(...).use(...)`
  capture an agent's tools, progressive `skills`, progressive `promptParts`
  (auto-loading matching partial prompts at the tail while offering `loadPromptPart`
  mid-turn so prompt-cache prefixes stay byte-stable), value-based `ctx.refuse`
  middleware, and turn statecharts as a disconnected Free-Algebra `FacetedAgentSpec`
  (`inspectAgent`, `inspectFlow`), folded by Effect 4.0.7's `interpretAgent`
  across swappable `Layer<StepBackend>` adapters (`nativeStepBackend`,
  `durableReplayStepBackend`, `promiseForeignStepBackend`, `simulatorStepBackend`)
  held to `stepBackendConformance`, `capabilityConformance`, `opConformance`, and
  `flowConformance`.
- **Try it live:** [21. Portable agents](/learn/portable-agents) ·
  [22. Enterprise SDK](/learn/enterprise-sdk) ·
  [Tutorial: Enterprise Agent SDK](/docs/concepts/sdk-tutorial/) ·
  [Production multi-tenant host](/docs/concepts/production-host/)
