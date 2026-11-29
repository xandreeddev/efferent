---
"@xandreed/sdk": minor
---

`postgresJournal` bounds its own calls: each of its transactions sets `statement_timeout` and `lock_timeout` for itself (`timeouts: { statement, lock }`, `PostgresTimeouts`, 30 and 10 seconds by default), so a call held past either fails as `Unavailable` having committed nothing; inside the host's own transaction it sets none. `clock: "effect"` stamps, tells the time and holds a deadline by Effect's `Clock` instead of the database's, the default (`"database"`).
