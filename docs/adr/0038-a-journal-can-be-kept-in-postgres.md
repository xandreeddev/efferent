# ADR 0038: A journal can be kept in Postgres, by many writers; a dead writer's turn is the host's to close

- **Status:** accepted, 26 November 2026
- **Applies to:** `@xandreed/sdk/node` (new: `postgresJournal`, `PostgresJournalOptions`, `PostgresMarker`,
  `POSTGRES_STORE`, `POSTGRES_LAYOUT`; `JournalOpenFailed` also names a Postgres schema)
- **Amends:** ADR 0010 (the store with several writers by design it names as what would reopen it; no lease yet),
  ADR 0024 (several writers per store, its later work, returns for this store without claims that
  expire; its one-writer rule and `recoverTurns` stay the directory's and SQLite's), ADR 0036 (its row for
  `@xandreed/plugin-knowledge-postgres` no longer says journals are on a disk only)
- **Skill:** `kernel-architecture` loads this record before an architectural change

## Context

The Node entry keeps journals in a directory or a SQLite file (ADR 0024). Both are one process's: the layer takes
the store as it is built and refuses a second live process. A host that runs on several processes at once, or on
serverless instances that come and go, has no disk they share and no one process to be the writer. It has a
database. The old engine had a Postgres store for knowledge (removed with it, ADR 0036); the kernel had none.

The kernel already refuses the second of two writers in one place: a turn opens by appending
`core.session.turn.started` at the next place of the journal, and a store refuses an append that expected another
place (`SeqConflict`), which the session plugin reports as `SessionBusy`. Two session plugins over one store are a
case its tests hold. What is missing is a store whose refusal of that append holds across processes.

## Decision

- **`postgresJournal({ schema? })` is a `Layer<JournalStorage, JournalOpenFailed, SqlClient>`** on the Node entry,
  in a folder and a boundaries layer of its own (`journal-postgres/`). It needs Effect's `SqlClient`
  (`effect/sql`), which the host provides with a Postgres client's layer: the connection, the pool and the
  credentials are the host's, and the store names no driver. `@effect/sql-pg` is the sdk's dev dependency, for its
  tests and the packed consumer, never a dependency. It reads the client without its name transforms.
- **Three tables in a schema** (`efferent` unless the host names another: 1 to 63 lower-case letters, digits and
  underscores, not starting with `pg_`, any other name a defect where the layer is built): `store`, one row saying what the schema holds
  (`POSTGRES_STORE`, `POSTGRES_LAYOUT`), `sessions` (an id and its header as JSON text) and `events` (an event as
  JSON text by its session and place). Text, not `jsonb`: an envelope reads back as it was written, through the core
  schemas (`Schema.fromJsonString`), and a row that does not decode is `Unreadable`, never passed over.
- **The layer makes or checks its schema as it is built**, in one transaction under an advisory lock of the schema's
  name, so layers built at once make the tables once. A schema of another layout or store, one whose `store` table
  has other columns, or one that holds other tables and no store row, is refused (`JournalOpenFailed`, `Format`, `store` the schema) and left as it was; a client
  that is no Postgres client too. Nothing is migrated.
- **An append is one transaction**: the session must be there, the last place must be the one expected, and the
  event is inserted. Of two that race, the events' primary key (`journal_place`) refuses the second, which is
  `SeqConflict` with nothing written. That reading of the error needs a client that reports a unique violation with
  the constraint's name, as `@effect/sql-pg` does; with one that does not, the race's loser is `Unavailable`. `at` is
  Effect's `Clock` of the writer that appends, so across writers it may go down while `seq` goes up; claims that
  expire will take the database's clock.
- **The journal's own transactions run at READ COMMITTED** (opening, append, branch), whatever the host's client or
  the database sets as its default (`SqlClient.BeginTransaction`). Under REPEATABLE READ or SERIALIZABLE the loser of
  a race would be a serialization failure (`Unavailable`, not `SeqConflict`), and a layer that waited on the advisory
  lock would read a snapshot taken before the first layer made the tables. Tests run the race, the turn's claim and a
  build of layers at once under each default. A serialization failure that still reaches the store (a host's
  transaction, below) stays `Unavailable`: it says the database refused the transaction, not that the place was
  taken.
- **Each of its own transactions bounds itself** (amended with ADR 0041's rule that a store bounds its own calls): it
  begins with `SET LOCAL statement_timeout` and `SET LOCAL lock_timeout` (`timeouts: { statement, lock }`, 30 and 10
  seconds unless the host gives its own; a bound that is no finite duration above zero is a defect where the layer is
  built), so a call held past either (a row another connection locked, a statement that runs long) fails as
  `Unavailable` with the database having rolled it back: never committed after its caller was told it failed. Inside
  the host's own transaction it sets nothing: the host's bounds are the host's (a test reads them back unchanged).
  A test holds an event row's lock on another connection and finds the append refused within each bound.
- **A call made inside the host's own transaction joins it.** On the same client, an append or a branch inside the
  host's `sql.withTransaction` is a savepoint of it, at the host's isolation: not committed when it returns, and
  committed or rolled back with the host's transaction, so a host may put a turn's claim beside its own writes.
  Outside one, what a call returns is committed. A branch is one transaction with the storage
  contract's errors in the SQLite store's order. `list` sorts by `byCreation` in code, never by a collation. Every
  `SqlError` becomes a `JournalStorageError` in one function (`storageErrorOf`): the two keys' violations are
  `SeqConflict` and `SessionExists`, anything else `Unavailable`.
- **No process lock.** The store has many writers, and the turn's claim is what refuses the second of two that race
  to open a turn of one session (`SessionBusy`), across processes as in one; a test races two stacks, each on its
  own pool, whose reads are held until both read the journal free.
- **The clock is the database's** unless the host asks for Effect's (`clock: "effect"`, ADR 0043, amended).
- **A dead writer's turn is the host's to close.** No process holds the store, so nothing tells a live writer from a
  dead one: a turn whose writer died stays open, and its session busy, until the host calls `Sessions.recover`,
  when it knows that writer is gone (a request that timed out, an instance it saw stop). `recoverTurns` at a process's
  start is the directory's and SQLite's step; over a shared schema it would close the turns of live writers, whose
  next write is then refused (`NoOpenTurn`, ADR 0010). Claims that expire, so the journal alone can say a writer is
  gone, are a later change.

## Consequences

- A host on several processes or serverless instances keeps its conversations in one database, and one turn of a
  session runs at a time across all of them.
- A host's request that loses the race gets `SessionBusy` and decides whether to wait, retry or refuse its caller.
- A writer that dies inside a turn leaves its session busy until the host recovers it: a host without a way to know
  its writers are gone keeps a list of open turns it started, or waits for claims that expire.
- CI runs a Postgres service again (ADR 0036 had removed the old one) and sets `EFFERENT_TEST_POSTGRES_URL`; the tests
  skip without it on a workstation and fail without it in CI, and `verify:packages` runs the store's kits in the
  packed consumer on Node and on Bun when it is set (CI's run) and skips them otherwise (the release's).
- `JournalStorage` and the kits do not change: the store passes `journalStorageConformance` (with `reopens`, two
  pools over one schema) and `sessionsConformance` as they are.

## What would reopen this

- Claims that expire: a turn's start carrying its writer and a lease the writer renews, so `recover` can check it
  and a host need not know which writers died.
- A layout change: a second `POSTGRES_LAYOUT`, and a migration this record says there is none of.

*Amended 26 November 2026 (ADR 0043).* An event's `at` is the database's clock, `clock_timestamp()` read in the
append's transaction, no longer its writer's Effect `Clock`, and the store tells it (`JournalStorage.now`): across
writers `at` follows one clock.

*Amended 26 November 2026 (ADRs 0044 and 0045).* Claims that expire have come, by the database's clock and with no
renewal: a session plugin built with `claim: { holdFor }` closes a turn open past its start's `at` plus `holdFor` as
`Abandoned` at the next turn, open or note of its session, on whatever instance, so a dead writer's turn need not wait
for the host's `recover`. And a host may admit a turn around its start (`admit`), inside its own transaction on the
journal's client, beside its own count.
