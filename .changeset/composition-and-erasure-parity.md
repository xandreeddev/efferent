---
"@xandreed/core": minor
"@xandreed/sdk": minor
---

`kernel()` memoizes its default `Layer<Core>` blueprint when `capacity` is omitted so branches of one `Layer` build share one `Core` bus (ADR 0050). `OwnerId` is trimmed and branded as core's `Owner` too (`OwnerId extends Owner`), `callTool` passes `call.id` to `Toolkit.handle`, and `aroundTools` wraps a `Toolkit.WithHandler` outside-in keeping `OwnTools` and `ToolNeeds` intact. `@xandreed/sdk/node` exports `postgresSessionIndex` and `postgresJournalErasure` individually, adds `erasableDirectoryJournal` and `erasableSqliteJournal`, and loads SQLite drivers through a variable specifier on Bun 1.3.0.
