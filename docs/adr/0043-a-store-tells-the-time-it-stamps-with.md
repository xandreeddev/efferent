# ADR 0043: A store tells the time it stamps a record with

- **Status:** accepted, 26 November 2026
- **Applies to:** `@xandreed/core` (new: `JournalStorage.now`, the storage kit's `clock`), every store of
  `@xandreed/sdk` and `@xandreed/sdk/node` (`inProcessJournal`, `webStorageJournal`, `directoryJournal`,
  `sqliteJournal`, `postgresJournal`)
- **Amends:** ADR 0038 (an event's `at` in a Postgres schema is the database's clock, not its writer's)
- **Skill:** `kernel-architecture` loads this record before an architectural change

## Context

A store stamps every record it appends with a time, `at`, and nothing else in the contract says what that time is
measured by. Each store took Effect's `Clock` of the process that appended. One process has one clock, so that was
enough. A Postgres schema has many writers (ADR 0038), on machines whose clocks differ: across writers, `at` could go
down while `seq` goes up.

Claims that expire (ADR 0044) compare a turn's start, stamped by one writer, with the time another writer reads. Two
clocks make that comparison meaningless: a writer whose clock runs ahead would take a turn whose holder is well within
its time. The comparison is sound only when both times come from one clock, and the only clock every writer of a
store shares is the store's.

## Decision

- **`JournalStorage.now: Effect<number, JournalStorageError>`** is the store's clock, in milliseconds since the epoch:
  the clock `append` stamps a record's `at` with. A reader that compares a stored `at` with the time now reads `now`
  from the same store, never its own clock.
- **Postgres reads the database's clock.** `now` is `clock_timestamp()`, and an append reads it inside its own
  transaction, after the place is checked and before the insert, so `at` is the database's time too: across writers,
  `at` follows the database's one clock. `clock_timestamp()`, not `now()`: inside a host's transaction `now()` is the
  time the transaction began, which can be long before the append.
- **Or Effect's, when the host says so.** `postgresJournal({ clock: "effect" })` stamps `at`, tells `now` and holds an
  append's `before` by Effect's `Clock` instead, all three by the one clock, so a host that pins or moves its clock
  (`TestClock`) moves the store's; the default is `"database"`. A host whose writers do not share one clock keeps the
  default: claims that expire compare their clocks otherwise. Both kits run over either (`clock`, `deadline`).
- **The other stores read Effect's `Clock`**, as their appends already did: one process (or one tab) writes them, and
  its clock is the store's. A test that moves Effect's clock (`TestClock`) moves theirs.
- **The storage kit checks it (`clock`):** an append's `at`, as returned and as read back, lies between `now` read
  before it and `now` read after it. A careless store whose `now` is another clock than its stamps fails it, and
  the kit's `deadline` (ADR 0044), which reads a deadline by `now`.

## Consequences

- A store written by hand gains `now`. Over Effect's `Clock`, it is `Clock.currentTimeMillis`.
- In a Postgres schema `at` no longer depends on which writer appended: a host that orders or compares records by time
  across processes can rely on it. Two records of one session still order by `seq`, which `at` follows only as far
  as the database's clock does.
- Reading `now` from Postgres is a round trip. The session plugin reads it only for claims that expire (ADR 0044).

## Rejected

- **A clock the host passes to the session plugin.** Every writer would have to be given the same one, which is the
  store's anyway; a host that forgot would compare two clocks without a word.
- **`now()` for Postgres.** It is the start of the transaction: an append inside a host's long transaction would be
  stamped with a time before the records the host wrote in it earlier.

## What would reopen this

- A store whose medium has no clock of its own and several writers (a shared file system): its writers would have to
  agree on one, or claims that expire would not be offered over it.
