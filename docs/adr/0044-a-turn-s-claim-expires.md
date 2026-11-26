# ADR 0044: A turn's claim expires, by the store's clock

- **Status:** accepted, 26 November 2026
- **Applies to:** `@xandreed/core` (new: `SessionClaim`, `SessionsSubject.claims`, the kit options' `claim`, the
  sessions kit's `expiry-held`, `expiry` and `expiry-write`), the session plugin of `@xandreed/sdk`
  (`SessionsOptions.claim`)
- **Amends:** ADR 0010 (the journal alone can now say a writer is gone, for a plugin built with a claim), ADR 0024
  (claims that expire, its later work, come for every store; its one-writer rule and `recoverTurns` stay the
  directory's and SQLite's), ADR 0038 (a dead writer's turn need not wait for the host's `recover`)
- **Skill:** `kernel-architecture` loads this record before an architectural change

## Context

A turn whose writer died stays open, and its session busy, until the host calls `Sessions.recover` (ADR 0010). Over a
Postgres schema with many writers (ADR 0038), on serverless instances that come and go, a host often cannot know that
a writer is gone: an instance stopped mid-request leaves no word. Its turn holds the session for good, and the person
who comes back to the conversation is refused as busy.

A host on such instances knows one thing about every turn it runs: how long a run may take. A request has a deadline;
past it, the instance is gone or its work is abandoned. If the journal holds when a turn started, and the store tells
the time by one clock (ADR 0043), anyone can tell a turn past that deadline from the journal alone.

## Decision

- **`sessions({ claim: { holdFor } })`.** A turn of a plugin built with a claim holds its session for `holdFor`,
  counted from its start's `at`. An open turn is expired once the store's `now` is at or past `started.at + holdFor`.
  `holdFor` is a finite duration above zero; any other dies where the layer is built.
- **The next `open`, `turn` or `note` of an expired session closes it.** It stores `core.session.turn.ended` with the
  outcome `Abandoned`, announced as any end is, and goes on: the `open` or `turn` opens the next turn, the note is
  taken on the free session. It reads the journal and the store's `now` only when the plugin has a claim, and the
  clock only when the journal holds a turn open. It goes the way a cancel goes (ADR 0041), with `Abandoned` for
  `cancelled`: a turn of another writer is closed and announced as `recover` closes one; a turn this plugin holds has
  its `closed` completed at once, its writes refused and its close storing nothing, and the session is freed before
  the end reaches the background; a turn of this plugin opening or closing is `SessionBusy` to an `open` (a note goes
  on beside it).
- **The holder learns it at its next write.** A write of a turn past its deadline (an append, a `transact`) is
  refused (`NoOpenTurn`) and its `closed` completes with `Abandoned`. When no one closed the turn yet, the holder
  stores the end itself and closes the turn as a cancel of its plugin would: the end announced at once on a fiber of
  the plugin, the session freed, the holder's close storing, announcing and freeing nothing, so the next turn of the
  session opens while the holder's body still runs (a start still being announced leaves the end's announcement to
  the holder's close). When another writer closed it, the write finds the journal closed, as after any other
  writer's end, and the holder's close adopts that end and announces it. A body that writes nothing learns it at its close, which stores `Abandoned` rather than its own outcome when it
  comes past the deadline: the journal says the same whoever closes the turn first. The check reads `now` before the
  write: a write whose check came just before the deadline may be stored up to one store's round trip after it, and
  its `at` says when.
- **No renewal.** A turn's writes do not move its deadline: `holdFor` is the run's whole deadline, counted from the
  start. A renewal by "its own writes" cannot be read from the journal: the envelope names no writer (ADR 0040), so a
  note beside the turn, any other writer's, would renew it as well; and a turn that writes now and then but never ends
  would hold the session for good, which is what claims are for. A host whose runs are long gives a `holdFor` as long
  as its longest run.
- **The sessions kit checks it** for a subject that says its plugin takes the kit's claim (`claims`): before the
  deadline, the session is busy to another turn, and the holder's writes and a note beside it are stored
  (`expiry-held`); past it, a turn of the plugin is closed `Abandoned` by the next turn, heard once, the holder's
  `closed` completing with it and its next write refused, and another writer's turn is closed by a note, which is then
  taken on the free session (`expiry`); a holder's own write past the deadline is refused and its `closed` completes,
  the end stored `Abandoned`, and a body that returns past its deadline is closed `Abandoned` (`expiry-write`). The
  kit moves time through the store it hands the plugin (`around`): its `now` runs ahead by what the check says has
  passed, so the checks need no sleep and run over a database's clock as over Effect's.

## Consequences

- A host on serverless instances needs no list of its live writers: a turn whose instance died is closed by the next
  request on its session once `holdFor` has passed, and `recover` stays for a host that knows sooner.
- A host whose run outlives `holdFor` loses its turn: its writes are refused, which it reads from `closed` or its next
  write. `holdFor` must be at least the run's deadline.
- With a claim, every write of a turn reads the store's `now` first: for Postgres, a round trip more per write.
- The kit's checks that need time to pass take it from `around`: a subject's store is wrapped, never its clock.

## Rejected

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
