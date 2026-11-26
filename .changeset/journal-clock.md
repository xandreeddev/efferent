---
"@xandreed/core": minor
"@xandreed/sdk": minor
---

`JournalStorage.now` is the store's clock, the one its appends stamp `at` with, and the storage kit checks it (`clock`): an append's `at` lies between `now` read before it and after it (ADR 0043). The stores one process writes read Effect's `Clock`; `postgresJournal` reads the database's `clock_timestamp()` and stamps an append with it inside the append's transaction, so every writer of a schema stamps by one clock. A hand-written `JournalStorage` must add `now`.
