# ADR 0050: Composition and erasure parity across the kernel

- **Status:** accepted, 1 December 2026
- **Applies to:** `@xandreed/core` (changed: `kernel`), `@xandreed/sdk` (new: `aroundTools`, `ToolWrapper`,
  `WrappedToolCall`; changed: `callTool`, `OwnerId`, `ownerIdOf`, `SessionIndex` doc comment, `Inbox` and `enqueue` doc
  comments), `@xandreed/sdk/node` (new exports: `erasableDirectoryJournal`, `erasableSqliteJournal`,
  `postgresJournalErasure`, `postgresSessionIndex`; changed: `sqliteJournal` module loading on Bun 1.3.0)
- **Takes up:** ADR 0046's "What would reopen this" (`JournalErasure` over the directory and SQLite journals, and the
  kit)
- **Amends:** ADR 0004 (`callTool` forwards `call.id` to `Toolkit.handle`, and `aroundTools` wraps a `Toolkit.WithHandler`
  without type assertions), ADR 0024 (`sqliteJournal` loads its driver through a non-literal specifier so Bun 1.3.0
  never resolves `node:sqlite` at link time), ADR 0046 and ADR 0049 (the directory and SQLite stores have `erasable*`
  layers with `JournalErasure` and `SessionIndex`, and the Postgres erasure and session index are exported on their own
  as well as together), ADR 0048 (`OwnerId` is trimmed and branded as core's `Owner` too)
- **Skill:** `kernel-architecture` loads this record before an architectural change

## Context

Reviewing the 0.24.0 kernel and the 0.25 multi-owner additions (ADRs 0038–0049) together found five places where parts
of the kernel did not compose as cleanly as the rest:

1. **Duplicate `kernel()` calls inside one layer graph built two `Core` buses.** `kernel()` constructed a fresh
   `Layer.effect` wrapper on every call, so `Layer.merge(a.pipe(Layer.provide(kernel())), b.pipe(Layer.provide(kernel())))`
   defeated Effect's reference-based `Layer` memoization and left `a`'s listeners on a bus `b` never published to.
2. **`OwnerId` and core's `Owner` diverged at their edges.** `Owner` is trimmed and non-empty (`Sessions.create`,
   `Feed.frames`, `SessionIndex.owned`), whereas `OwnerId` checked `/\S/` and `/^(?!plugin\.)/` on an untrimmed string
   and carried only its own brand. An untrimmed `" plugin.knowledge"` passed `OwnerId` while failing `Sessions.create`,
   and a validated `OwnerId` could not be passed to `Sessions.create`, `SessionIndex.owned` or `Feed.frames` without
   re-making an `Owner`.
3. **Tool execution had no higher-order wrapper, and handlers never saw `toolCallId`.** `Memory` and `Approval` compose
   outside-in via `(inner: Layer) => Layer`, and `skills` filters which tools are offered, while cross-cutting execution
   policies around a `Toolkit.WithHandler` required wrapping handlers by hand; meanwhile `callTool` did not pass
   `call.id` as the third argument of `toolkit.handle`, leaving `HandlerContext.toolCallId` undefined.
4. **Session indexing was coupled to erasure in Postgres, and absent with erasure on local durable stores.** A
   least-privilege service that lists an owner's sessions (`SessionIndex`) without `JournalErasure` could not wire
   `postgresSessionIndex` alone, and single-process Node and Bun hosts on `directoryJournal` or `sqliteJournal` could
   neither page an owner's sessions nor run `eraseOwned*`.
5. **Literal `import("node:sqlite")` broke `@xandreed/sdk/node` on Bun 1.3.0.** Bun 1.3.0 resolves static literal
   `import("…")` specifiers when linking a module, even inside an untaken branch, failing every import of
   `@xandreed/sdk/node` before any layer was built.

## Decision

- **`kernel()` memoizes its default layer blueprint.** Called with no custom `capacity` (`kernel()` or `kernel({})`),
  `kernel` returns one `Layer<Core>` value (`defaultKernel`). Within one `Effect.provide` build, Effect's `MemoMap`
  shares that single `Core` bus across every branch that provides `kernel()`; separate `Effect.provide` runs still build
  independent `Core` instances, and `kernel({ capacity })` builds a distinct layer as before.
- **`OwnerId` is trimmed and extends `Owner`.** `OwnerId` starts from `Schema.Trimmed.check(Schema.isNonEmpty(), …)` and
  carries both brands (`Brand<"Owner"> & Brand<"OwnerId">`). Untrimmed strings (`" alice "`, `" plugin.knowledge"`) are
  refused by `OwnerId` and `ownerIdOf`; every `OwnerId` is assignable to `Owner` (`Sessions.create`,
  `SessionIndex.owned`, `Feed.frames`), while `Owner` remains unassignable to `OwnerId` so unvalidated session owners
  still cannot enter `PassageStore` or owned knowledge without `ownerIdOf`.
- **`callTool` passes `call.id` to `Toolkit.handle`, and `aroundTools` wraps `Toolkit.WithHandler`.** `handled` passes
  `call.id` as `toolCallId` so handlers receive `context.toolCallId`. `aroundTools(around)(toolkit)` wraps every known
  tool call (parameter decoding and handler execution together, via `Stream.runCollect` and `Stream.unwrap`) outside-in,
  preserving each tool's type (`OwnTools` and `ToolNeeds` unchanged, with no type assertions) and passing unknown tool
  names straight through to fail as before. Amended: a call whose parameters came as text that is no JSON object is
  refused by `callTool` before the toolkit is asked (`IncompleteArguments`, `ArgumentsNotAnObject`), so it reaches no
  wrapper, as it reaches no handler.
- **`postgresSessionIndex` and `postgresJournalErasure` are exported individually, and the directory and SQLite stores
  gain `erasable*` layers.** `@xandreed/sdk/node` exports `postgresSessionIndex` and `postgresJournalErasure` beside
  `erasablePostgresJournal`, and adds `erasableDirectoryJournal` and `erasableSqliteJournal`
  (`Layer<JournalStorage | JournalErasure | SessionIndex, JournalOpenFailed>`), each under its store's single-writer
  lane with no layout or schema version change (`DIRECTORY_LAYOUT` and `SQLITE_SCHEMA` unchanged):
  - `erasableDirectoryJournal` unlinks an erased session's file and flushes `sessions/`, redacts by checking
    `Redaction.was`, writing a synced replacement in `tmp/` and renaming it atomically over the session file, and pages
    `owned` from the header lines alone;
  - `erasableSqliteJournal` deletes or compare-and-set updates rows inside `BEGIN IMMEDIATE` transactions (reading
    redacted places in chunks of 500) and pages `owned` over the `sessions` table;
  - `sqliteJournal` loads `bun:sqlite` or `node:sqlite` through a non-literal specifier with `import type` declarations,
    so both Node 24 and Bun 1.3.0 load `@xandreed/sdk/node` cleanly.

## Consequences

- Hosts still keep one shared `Base` layer as good practice, and an accidental second `Layer.provide(kernel())` in the
  same build no longer splits the `Core` event bus silently.
- One `OwnerId` value serves every multi-owner call across `Sessions`, `Feed`, `SessionIndex`, `PassageStore` and owned
  knowledge without re-wrapping.
- Every durable store in `@xandreed/sdk/node` (`erasableDirectoryJournal`, `erasableSqliteJournal`,
  `erasablePostgresJournal`) passes `journalStorageConformance`, `journalErasureConformance` and
  `sessionIndexConformance` on Node 24 and Bun.
