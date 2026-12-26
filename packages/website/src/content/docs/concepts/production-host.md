---
title: Production multi-tenant host
description: End-to-end blueprint for deploying a multi-process, multi-owner Efferent agent service over Postgres, pgvector, SSE feeds, scoped spend caps, multimodal media, and GDPR erasure.
---

Running an agent on a developer laptop needs only `inProcessJournal` or
`sqliteJournal`. Shipping a multi-user web service across horizontally scaled
workers or serverless instances adds eight operational requirements:

1. **Multi-writer persistence** with zero local lockfiles and deterministic conflict detection.
2. **Quota admission & expiring turn claims** so crashed workers never wedge a user's conversation.
3. **Cross-process cancellation & live steering** while a turn is mid-flight.
4. **Resumable browser streaming** over SSE with `Last-Event-ID` catch-up and owner checks.
5. **Hierarchical dollar caps** per organization, per user turn, and per background worker.
6. **Multimodal user attachments** (`MediaStore` + `withMedia`) without bloating journal rows.
7. **Per-owner long-term memory & document passages** in Postgres + `pgvector`.
8. **Generation-fenced GDPR erasure** across journals, curated knowledge, and vector spaces.

Here is how the stock `@xandreed/core`, `@xandreed/sdk`, and
`@xandreed/sdk/node` layers fit together in one production architecture.

```mermaid
flowchart TD
  Client["Browser / Mobile Client"] -->|"POST /turns, POST /queue, POST /cancel"| API["Stateless Node 24 / Bun Worker"]
  Client -->|"GET /sessions/:id/feed (Last-Event-ID)"| Feed["Feed + sseNodePeer (403 on wrong owner)"]
  API --> Engine["interpretAgent + nativeStepBackend (or Your Turn Loop)"]
  Engine -->|"scopedModelSpend({ total })"| Spend["ModelSpend Ledger"]
  Engine -->|"sessions({ claim, admit })"| PGJ["erasablePostgresJournal (Postgres)"]
  Engine -->|"withMedia + withOwnedKnowledgeByMeaning"| Mem["Memory Stack"]
  Mem --> Media["MediaStore (S3 / directoryMedia)"]
  Mem --> PGV["postgresVectors + postgresPassages (pgvector)"]
  API -.->|"Background post-turn: curate + modelCurator"| PGV
```

## 1. Multi-writer Postgres stack, expiring claims, and quota admission

Unlike `directoryJournal` and `sqliteJournal` (which acquire an OS writer lock
and run `recoverTurns` once at process boot), `erasablePostgresJournal` takes
**no process lock** ([ADRs 0038, 0043–0045, 0050](/docs/decisions/)). Every
worker builds the same layer over `@effect/sql-pg`:

- **Database clock (`JournalStorage.now`):** Stamps records with Postgres
  `clock_timestamp()` inside each append transaction so clock skew across
  containers never corrupts expiry checks.
- **Expiring claims (`claim: { holdFor }`):** If a container dies mid-turn, the
  next `open`, `turn`, or `note` past `started.at + holdFor` closes the stale
  turn as `Abandoned` (`expired: true`) and proceeds automatically. Never run
  `recoverTurns` on startup in a multi-writer cluster.
- **Transactional admission (`admit`):** Runs around the opening
  `core.session.turn.started` append on the same SQL client so per-owner monthly
  or concurrent turn quotas commit or roll back atomically with the turn start.
- **Least-privilege `pgvector` boot:** `postgresVectors` and `postgresPassages`
  check `pg_catalog.pg_extension` for `vector` first and skip
  `CREATE EXTENSION` when a DBA or migration already installed `pgvector`, so
  application roles run without superuser privileges.

```ts
import { Duration, Effect, Layer, Redacted } from "effect"
import { PgClient } from "@effect/sql-pg"
import { isSessionBusy, kernel, modelSpendMemory, sessionRefusalReasonOf } from "@xandreed/core"
import { appendUserMedia, flatMemoryWith, modelCurator, sessions, withMedia, withOwnedKnowledgeByMeaning } from "@xandreed/sdk"
import {
  directoryMedia,
  erasablePostgresJournal,
  openAiCompatibleEmbedder,
  openAiCompatibleModel,
  otlpTelemetryFromEnv,
  postgresPassages,
  postgresVectors,
} from "@xandreed/sdk/node"

export const makeClusterBase = (databaseUrl: Redacted.Redacted, mediaDir: string) => {
  const pg = PgClient.layer({ url: databaseUrl, maxConnections: 10 })

  const journal = erasablePostgresJournal({ schema: "app_journals" }).pipe(Layer.provide(pg))
  const vectors = postgresVectors({ schema: "app_vectors" }).pipe(Layer.provide(pg))
  const passages = postgresPassages({ schema: "app_passages" }).pipe(Layer.provide(pg))

  const sessionLayer = sessions({
    // Stale turns from dead containers expire automatically after 5 minutes:
    claim: { holdFor: Duration.toMillis("5 minutes") },
    // Optional atomic quota check around turn start:
    admit: (start, { owner }) =>
      owner.startsWith("suspended:")
        ? Effect.fail({ _tag: "NotAdmitted" as const, message: "Account quota reached." })
        : start,
  }).pipe(Layer.provideMerge(journal), Layer.provideMerge(kernel()))

  return Layer.mergeAll(
    sessionLayer,
    vectors,
    passages,
    directoryMedia({ directory: mediaDir }),
    modelSpendMemory,
    otlpTelemetryFromEnv(),
  )
}
```

When two HTTP requests race on the same `sessionId`, `Sessions.open` / `turn`
fails cleanly with `SessionRefused`. Use `isSessionBusy(error)` (true for
`SessionBusy` and `Contended`) to return HTTP `409 Conflict` or enqueue the
message via `enqueue`, and `sessionRefusalReasonOf(error)` to map
`NotAdmitted` to HTTP `429 Too Many Requests`.

## 2. Scoped sub-budgets (`withSpendCap`) and refusal classification

A production host often maintains an outer `ModelSpend` ledger (for a tenant or
process) while capping an individual HTTP turn at `$0.05` and a background
curation or sub-agent task at `$0.01`.

`scopedModelSpend({ total })` (or the `Layer` wrapper `withSpendCap(0.05)(innerLayer)`) wraps the ambient
`ModelSpend` service in a child ledger: every reservation checks the child cap
**first**, then reserves on the parent ledger, and settles or releases both
atomically. If either cap would be exceeded, the provider fails **before**
sending HTTP bytes, and `isSpendRefusal(error)` (exported from both
`@xandreed/sdk` and `@xandreed/sdk/node`) identifies the refusal across
`LanguageModel`, `Embedder`, and `AgentEngineError.cause`:

```ts
import { Effect } from "effect"
import { scopedModelSpend } from "@xandreed/core"
import { interpretAgent, isSpendRefusal, spendRefusalOf } from "@xandreed/sdk"
import type { AnyAgentSpec } from "@xandreed/sdk"

export const runCappedTurn = <Req>(
  spec: AnyAgentSpec<Req>,
  message: string,
) =>
  interpretAgent(spec, { message }).pipe(
    // Cap this turn at $0.05 while rolling settled spend into the parent ledger:
    Effect.provide(scopedModelSpend({ total: 0.05 })),
    Effect.catchTag("AgentEngineError", (err) =>
      isSpendRefusal(err.cause)
        ? Effect.succeed({ limited: true as const, refusal: spendRefusalOf(err.cause) })
        : Effect.fail(err)),
  )
```

## 3. Live steering, cancellation, and SSE browser feeds

- **Steering & queueing (`enqueue`, `takeSteers`, `takeNext`):** While a turn is
  running, another request can call `enqueue(sessionId, queueId, { text, delivery: "steer" })`
  (stored via `Sessions.note` beside the active turn, [ADR 0042](/docs/decisions/)).
  Between tool steps, your loop calls `takeSteers(openSession)` to fold steering
  messages into the active turn, and `takeNext` after closing a turn to drain
  follow-ups.
- **Cross-process cancellation (`Sessions.cancel`):** Any worker handling
  `POST /sessions/:id/cancel` calls `sessions.cancel(sessionId, turnNumber)`
  ([ADR 0041](/docs/decisions/)). The holder sees the cancellation immediately
  in-process or on its next write across Postgres (`OpenSession.closed`).
- **Browser SSE feed (`Feed` + `sseNodePeer`):** `feed()` streams stored
  records and live events (`onReasoning`, `onToolStart`, `onText`) to browsers
  via `serveSse(feed.frames(sessionId, viewerOwner, afterSeq, project), peer)`
  ([ADR 0039](/docs/decisions/)). Wrong owners receive `403` before any bytes
  leave, and reconnecting tabs pass `Last-Event-ID` (`afterOf`) to catch up
  from Postgres seamlessly.

## 4. Multimodal attachments (`MediaStore` + `withMedia`)

Never base64-encode megabytes of images or PDFs into journal JSON rows. Store
raw bytes once in `MediaStore` (`directoryMedia` or an S3 adapter passing
`mediaStoreConformance`), record only the content-addressed SHA-256 hash on the
turn with `appendUserMedia` (or `attachMedia`), and wrap memory with
`withMedia`:

```ts
import { Effect } from "effect"
import type { OpenSession } from "@xandreed/core"
import { appendUserMedia, MediaStore } from "@xandreed/sdk"

// Inside an open turn: store bytes once in MediaStore, then append `conversation.user.message`
// + `plugin.media.attached` linked by `forSeq`:
export const sendReceipt = (openSession: OpenSession, uploadedPngBytes: Uint8Array) =>
  Effect.gen(function* () {
    const hash = yield* (yield* MediaStore).put(uploadedPngBytes)
    return yield* appendUserMedia(openSession, "Check the totals on this receipt.", [
      { hash, mediaType: "image/png", fileName: "receipt.png" },
    ])
  })
```

At prompt-build time, `withMedia(innerMemory)` resolves each attachment from
`MediaStore` into Effect AI `FilePartEncoded` blocks on that user message.
Older turns remain byte-identical in the provider's prompt cache, `summaryMemory`
compacts older turns cleanly, and if a blob was deleted from `MediaStore`,
`withMedia` substitutes a fixed `[Host note: the attached file … is no longer in the media store.]`
instead of crashing the conversation.

## 5. Post-turn curation (`modelCurator`), passages, and GDPR erasure

- **Screened background curation:** After a turn closes, fork background
  curation using `turnSource(turnsOf(events), turnNumber)` and
  `curate(yield* ownedKnowledgeSession(ownerId), source, { screen })`
  over `modelCurator()` (the stock `Curator` layer over any cheaper or dedicated
  `LanguageModel`) capped with `withSpendCap(0.01)` (or
  `scopedModelSpend({ total: 0.01 })`). Recall on the next turn with
  `withOwnedKnowledgeByMeaning({ speaker, stopWords })` (which derives the owner
  from the conversation's root session header so recall can never be pointed at
  another tenant's knowledge).
- **Document passages (`PassageStore`):** Index per-owner reference documents
  with `indexPassages(ownerId, source, text)` and retrieve hybrid BM25 + cosine
  excerpts via `findPassages(ownerId, query)` ([ADR 0047](/docs/decisions/)).
- **Idempotent GDPR erasure ([ADRs 0046, 0048](/docs/decisions/)):**
  - Erase one conversation: `eraseOwnedConversation(ownerId, sessionId)` +
    `JournalErasure.erase(sessionId)`.
  - Erase specific sources: `eraseOwnedSources(ownerId, sourceIds)`. Retrying a
    completed source or conversation erasure is a safe no-op that will not
    re-drop newly indexed vectors, and `resetSourcesOf(journal)` lists sources
    ready to re-curate after an index reset.
  - Erase an entire tenant/user: `eraseOwnedKnowledge(ownerId)` +
    `PassageStore.erase(ownerId)` + paging `SessionIndex.owned(ownerId)`
    into `JournalErasure.erase`.
