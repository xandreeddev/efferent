---
"@xandreed/sdk": minor
---

`postgresJournal({ schema? })` on `@xandreed/sdk/node` keeps journals in a Postgres schema (`efferent` by default), over the `SqlClient` the host provides (a Postgres client's layer, such as `@effect/sql-pg`'s), on Node and Bun. Many processes may write one schema at once: an append checks the place and inserts in one transaction, and the events' primary key refuses the second of two that race, so of two writers that race to open a turn of one session one gets `SessionBusy`. The schema is made, or checked, as the layer is built; one of another layout, or one holding other tables, is refused (`JournalOpenFailed`, `Format`). No process holds the store, so a turn a writer that died left open is the host's to close with `Sessions.recover` (ADR 0038).
