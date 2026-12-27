---
title: Packages that are no longer published
description: The eighteen packages of the engine before 0.23.0, their last version, and what a host writes instead of each.
---

Up to 0.22.0, Efferent was an engine: `Agent.define` composed `@xandreed/plugin-*`
packages through a plugin graph (`@xandreed/runtime`) and ran a turn engine of
its own. From 0.23.0 the kernel replaces it: a host composes plain Effect layers
and writes its own loop over `modelAnswer` and `callTool`
([ADR 0036](https://github.com/xandreeddev/efferent/blob/main/docs/adr/0036-the-old-engine-goes-and-the-kernel-takes-the-package-roots.md)).
The six packages that are still published are `@xandreed/core`, `@xandreed/sdk`
and the four eval packages.

The eighteen packages below shipped their final functional engine release at
**0.22.0**, followed by a one-time **0.23.0** deprecation-notice stub pointing
new installs and `npm` search results to `@xandreed/core` and `@xandreed/sdk`.
Existing hosts pinned to `0.22.0` (including `^0.22.0` and `~0.22.0`, which stay
below `0.23.0` under SemVer `0.y.z`) continue to resolve `0.22.0` unchanged;
nothing of `0.23.0` or later can be mixed with them, since `@xandreed/core` and
`@xandreed/sdk` no longer export the old engine.

| Package | Last engine version | Deprecation notice | What a host writes instead |
| --- | --- | --- | --- |
| `@xandreed/runtime` | 0.22.0 | 0.23.0 | Nothing: each part is an Effect layer, composed with `Layer.provideMerge` or provided to the program; or define a `FacetedAgentSpec` with `agent(...).system(...).tools(...).with(...).use(...)` (or `createAgentSdk`) and `interpretAgent` |
| `@xandreed/process-host` | 0.22.0 | 0.23.0 | None yet |
| `@xandreed/plugin-agent-loop` | 0.22.0 | 0.23.0 | `agent(...).use(flow(...) \| reactLoop(...))` with `interpretAgent` and `StepBackend` (or a custom loop over `modelAnswer` and `callTool`); `defineCapability` / `.aroundTool` / `aroundTools` for wrapping tool calls; `planned` / `plannedStepBackend` for retries and fallbacks |
| `@xandreed/plugin-memory-window` | 0.22.0 | 0.23.0 | `summaryMemory` over the host's `Summarizer`, for a conversation kept to a budget; `flatMemory` for the whole of it |
| `@xandreed/plugin-memory-summary` | 0.22.0 | 0.23.0 | `summaryMemory` over the host's `Summarizer` |
| `@xandreed/plugin-memory-digest` | 0.22.0 | 0.23.0 | None yet; a long tool result is sent as its start and a pointer (`pointed`, `readResultTool` / `ReadResult`) |
| `@xandreed/plugin-memory` | 0.22.0 | 0.23.0 | `curate` and `withKnowledge` (memory kept by a curator); `withFacts` with `freerFactTools` / `factTools` (facts the model keeps itself); for its embedding model, an `Embedder`: `openAiCompatibleEmbedder` on `@xandreed/sdk/node` |
| `@xandreed/plugin-rag` | 0.22.0 | 0.23.0 | `withKnowledgeByMeaning` / `withOwnedKnowledgeByMeaning` and standalone `recallKnowledgeByMeaning` / `recallOwnedKnowledgeByMeaning` over an `Embedder` and a `VectorStore` / `VectorSpaces` recall memories by meaning; document passage indexing and hybrid retrieval: `PassageStore` (`passagesOf`, `indexPassages`, `findPassages`, `inMemoryPassages`, and `postgresPassages` on `@xandreed/sdk/node`) |
| `@xandreed/plugin-knowledge-postgres` | 0.22.0 | 0.23.0 | `postgresVectors` (`VectorSpaces` over pgvector) and `postgresPassages` (`PassageStore` over pgvector), multi-writer `postgresJournal`, `erasablePostgresJournal`, `postgresJournalErasure` and `postgresSessionIndex` on `@xandreed/sdk/node`, as well as on a disk (`directoryJournal` / `erasableDirectoryJournal`, `sqliteJournal` / `erasableSqliteJournal`) |
| `@xandreed/plugin-tool-discovery` | 0.22.0 | 0.23.0 | Progressive skills: `defineFreerSkill` and `freerSkills(baseTools, ...skills)` (or `defineSkill`, `skills(base, ...skills)` and `LoadSkill`) |
| `@xandreed/plugin-models` | 0.22.0 | 0.23.0 | `openAiCompatibleModel` and `anthropicModel` on `@xandreed/sdk/node`, which charge the spend ledger; the router, the credential and settings stores and the subscription sign-ins: none yet |
| `@xandreed/plugin-session-files` | 0.22.0 | 0.23.0 | `directoryJournal` and `erasableDirectoryJournal`; `directoryMedia` for its media folder |
| `@xandreed/plugin-session-sqlite` | 0.22.0 | 0.23.0 | `sqliteJournal` and `erasableSqliteJournal`, on Node and on Bun |
| `@xandreed/plugin-sessions` | 0.22.0 | 0.23.0 | `sessions({ claim: { holdFor }, admit })` over a journal, `Sessions.cancel`, `Sessions.note` and `session.transact`, `recoverTurns`, `SessionIndex` (`owned`, `children`), the stored input queue (`enqueue`, `takeSteers`, `takeNext`), and the inbox (`inbox`, `inboxOf`) |
| `@xandreed/plugin-tasks` | 0.22.0 | 0.23.0 | `tasks(run)` with `freerTaskTools` (`startTaskTool`, `cancelTaskTool`) or `taskTools` |
| `@xandreed/plugin-render` | 0.22.0 | 0.23.0 | View records (`showView`, `viewsOf`) and live progress (`progressEvent`); the feed over SSE: `Feed` with `feed`, `serveSse` and `sseNodePeer` on `@xandreed/sdk/node`; a WebSocket transport and a snapshot fold for a cold client: none |
| `@xandreed/plugin-workspace` | 0.22.0 | 0.23.0 | `diskFiles`, `processShell` and `filesSearch`, with `freerFileTools`, `freerShellTools` and `freerSearchTools` (or `fileTools`, `shellTools` and `searchTools`); image resizing and a skills directory: none yet |
| `@xandreed/plugin-telemetry` | 0.22.0 | 0.23.0 | The kernel's own spans and metrics, exported with `otlpTelemetry` or `otlpTelemetryFromEnv` |

`@xandreed/core` and `@xandreed/sdk` are still published, but what they held
of the engine is gone: core's old root, `./conformance` and `./internal` (the
old entities, ports and kits), and the sdk's `Agent.define`, `Agent.turn`, the
turn engine and `./conformance`. Their roots are the kernel now, with the sdk's
Node entry at `@xandreed/sdk/node`. A local embedder that runs in a Node or Bun
process has no replacement yet: `openAiCompatibleEmbedder` also reaches a local
server that speaks the OpenAI-compatible wire.

To move a host over, start from [getting started](/docs/getting-started/), then
[the guide](/docs/guide/); the [learn track](/learn/) builds an agent on the
kernel one part at a time.
