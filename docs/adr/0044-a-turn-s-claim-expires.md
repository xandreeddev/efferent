# ADR 0044: A turn's claim expires, by the store's clock

- **Status:** accepted, 26 November 2026
- **Applies to:** `@xandreed/core` (new: `SessionClaim`, `SessionsSubject.claims`, the kit options' `claim`, the
  sessions kit's `expiry-held`, `expiry` and `expiry-write`; `core.session.turn.started`'s optional `holdFor`;
  `JournalStorage.append`'s `before` (`AppendOptions`), the `JournalStorageError` reason `PastDeadline` and the storage
  kit's `deadline`), the session plugin of `@xandreed/sdk` (`SessionsOptions.claim`), and every store
- **Amends:** ADR 0010 (the journal alone can now say a writer is gone, for a plugin built with a claim), ADR 0024
  (claims that expire, its later work, come for every store; its one-writer rule and `recoverTurns` stay the
  directory's and SQLite's), ADR 0038 (a dead writer's turn need not wait for the host's `recover`), ADR 0041 (a cancel
  by the holding plugin of a turn another writer closed frees the session here)
- **Skill:** `kernel-architecture` loads this record before an architectural change

## Context

A turn whose writer died stays open, and its session busy, until the host calls `Sessions.recover` (ADR 0010). Over a
Postgres schema with many writers (ADR 0038), on serverless instances that come and go, a host often cannot know that
a writer is gone: an instance stopped mid-request leaves no word. Its turn holds the session for good, and the person
who comes back to the conversation is refused as busy.

A host on such instances knows one thing about every turn it runs: how long a run may take. A request has a deadline;
past it, the instance is gone or its work is abandoned. If the journal holds when a turn started and how long it may
hold, and the store tells the time by one clock (ADR 0043), anyone can tell a turn past that deadline from the journal
alone.

## Decision

- **`sessions({ claim: { holdFor } })`.** A turn of a plugin built with a claim holds its session for `holdFor`,
  counted from its start's `at`. `holdFor` is a finite duration above zero; any other dies where the layer is built.
- **The start records the hold.** `core.session.turn.started` takes an optional key, `holdFor`, in milliseconds,
  written by a plugin with a claim. An open turn is expired once the store's `now` is at or past its start's `at` plus
  the `holdFor` that start records, whoever reads it: an instance judges another's turn by that turn's own hold, never
  by its own claim, so instances of a rollout with different claims agree. A start with no `holdFor` (a plugin with no
  claim, or a journal stored before this record) never expires. An optional key, so no format change: a reader that
  does not know it reads the start as before.
- **The next `open`, `turn` or `note` of an expired session closes it**, in a plugin built with a claim (one built
  without looks at no deadline and takes not a step more). It stores `core.session.turn.ended` with the outcome
  `Abandoned` marked `expired` (an optional key, as `cancelled` is on `Interrupted`, so a holder tells it from a
  recovery's: ADR 0041, amended), announced as any end is, and goes on: the `open` or `turn` opens the next turn, the
  note is taken on the free session. It reads the store's `now` only when the journal holds a turn open whose start
  records a hold. It goes the way a cancel goes (ADR 0041), with `Abandoned` for `cancelled`, through the cancel's one
  uninterruptible step (`closeHeld`: the end stored, the turn marked closed, the end put in line): a turn of another
  writer is closed and announced as `recover` closes one; a turn this plugin holds has its `closed` completed at once
  (`expired`), its writes refused and its close storing nothing, a body `turn` runs is stopped through the body's
  phase as a cancel stops it (`turn` failing `NoOpenTurn`, `stop: expired`, `began: true`), a holder under `open` is
  not interrupted, and the session is freed before the end reaches the background; a turn of this plugin opening or
  closing is `SessionBusy` to an `open` (a note goes on beside it). A note asked from inside the session (a waiting
  listener of one of its announcements, by its fiber) does not wait for the end it put in line, which may be waiting
  for that listener; one asked from anywhere else waits for it, so the session is free when it returns.
- **A turn of this plugin that another writer closed is taken back here.** Its body may still run, and its session
  would stay held here for good when the body waits on something other than a write. The next `open`, `turn` or `note`
  of the session finds the journal no longer holds the turn open and closes it here with that writer's end: its
  `closed` completes, its later writes are refused (`NoOpenTurn`), the end is announced here, and the session is free.
  The same holds when this plugin's own expiry or cancel of the turn finds another writer stored the end first: the
  cancel stored nothing and gives false, as ADR 0041 says, and the session is freed here all the same.
- **The store holds the deadline.** Every write of a turn under a claim (an append, a `transact`'s record, its end)
  asks the store to keep it only before the deadline (`JournalStorage.append(…, { before })`). The store decides in
  the step that would store it, by the clock it stamps with: Postgres compares `clock_timestamp()` in the insert's
  transaction, the stores one process writes compare Effect's `Clock` under their lock or in their one synchronous
  step. At or past it the append is refused (`PastDeadline`) and stores nothing. So no record of the turn but its end is
  stamped at or past the deadline, however long a `transact`'s decision took or a write waited at the store. A record
  stamped before the deadline may commit a moment after it (Postgres takes the row's lock after the stamp): it is
  still stored before the end, at the place before it, since whoever stores the end conflicts with it on that place and
  reads the journal again. The start, notes and an `Abandoned` end carry no deadline.
- **The holder learns it at its next write.** A write of a turn the store refused as past the deadline is refused
  (`NoOpenTurn`, `stop: expired`) and its `closed` completes with `expired`. When no one closed the turn yet, the
  holder stores the end itself and closes the turn as a cancel of its plugin would, in the same uninterruptible step
  (`expire`, through `closeHeld`): the end put in line, the session freed, a body `turn` runs stopped, the holder's
  close storing, announcing and freeing nothing, so the next turn of the session opens at once. When another writer
  closed it, the write finds the journal closed, as after any other writer's end (`closed` giving `expired` or
  `recovered`, by the end's mark), and the holder's close adopts that end and announces it. A body that writes nothing
  and returns past its deadline learns nothing: its end is asked before the deadline and, refused, stored `Abandoned`,
  `expired` instead, the journal saying the same whoever closes the turn first; its caller gets the body's own exit,
  since nobody but its scope closed it.
- **No renewal.** A turn's writes do not move its deadline: `holdFor` is the run's whole deadline, counted from the
  start. A renewal by "its own writes" cannot be read from the journal: the envelope names no writer (ADR 0040), so a
  note beside the turn, any other writer's, would renew it as well; and a turn that writes now and then but never ends
  would hold the session for good, which is what claims are for. A host whose runs are long gives a `holdFor` as long
  as its longest run.
- **The kits check it.** The storage kit's `deadline`: an append asked to be stored an hour from now is stored, one
  asked to be stored before now is refused (`PastDeadline`) and stores nothing. The sessions kit, for a subject that
  says its plugin takes the kit's claim (`claims`): a minute short of the deadline, the session is busy to another
  turn, and the holder's writes and a note beside it are stored, and another writer's turn whose start records no hold
  is never closed (`expiry-held`, the holder under `open`, which no expiry interrupts); past it, a turn of the plugin
  is closed `Abandoned` by the next turn, heard once, a body under `turn` stuck in its wait stopped and failing
  `NoOpenTurn`,
  the holder's `closed` completing with it and its next write refused, and another writer's turn is judged by the hold
  its start records, a note past the kit's claim stored beside it and the next note past its own closing it
  (`expiry`); a holder's own write past the deadline is refused and its `closed` completes, the end stored `Abandoned`,
  and a body that returns past its deadline is closed `Abandoned` (`expiry-write`). The kit moves time through the
  store it hands the plugin (`around`): its `now` runs ahead by what the check says has passed, and a deadline asked of
  the store through it is moved back by as much, so the checks need no sleep and run over a database's clock as over
  Effect's. The stop's own check, `stop-expired`, holds that the holder's write is refused saying `expired` and its
  `closed` gives `expired`, whether its own write found it past or another writer expired it (ADR 0041, amended).

## Consequences

- A host on serverless instances needs no list of its live writers: a turn whose instance died is closed by the next
  request on its session once its hold has passed, and `recover` stays for a host that knows sooner.
- A host whose run outlives `holdFor` loses its turn: its writes are refused, which it reads from `closed` or its next
  write. `holdFor` must be at least the run's deadline.
- A rollout that changes `holdFor` is safe: each turn keeps the hold it started with. A plugin with no claim neither
  expires nor is expired.
- A store implements `before`: a store written before this record that leaves it out stores past a deadline, which
  the storage kit's `deadline` check catches.
- The kit's checks that need time to pass take it from `around`: a subject's store is wrapped, never its clock.

## Rejected

- **A check of the store's `now` before each write.** A write that read `now` just before the deadline, a `transact`
  whose decision then took minutes, or an append that waited at the store, would be stored long after it. The store
  decides in the step that stores.
- **The deadline from each reader's own `holdFor`.** During a rollout an instance with a short claim would abandon
  another's live turn, one started with claims off included.
- **Renewal by the holder's writes, or a lease renewed by a heartbeat.** See above: the journal cannot tell whose
  write renews, and a heartbeat is a write every reader would fold.
- **Expiry in `recover`.** `recover` is the host's word that the writer is gone, and refuses a turn this plugin holds;
  an expiry is the journal's word, said by whoever comes next.
- **A writer id on the start.** It tells writers apart, which expiry does not need: a turn past its deadline is
  abandoned whoever holds it.
- **Each writer's own clock.** Two clocks make a deadline meaningless across machines (ADR 0043).

## What would reopen this

- A host whose runs have no deadline it can name, which would need a turn renewed while its writer lives.
- A store with several writers and no clock of its own (ADR 0043).
