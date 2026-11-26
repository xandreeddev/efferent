# ADR 0045: A host admits a turn around its start

- **Status:** accepted, 26 November 2026
- **Applies to:** `@xandreed/core` (new: `Admit`, `Admission`, the reason `NotAdmitted` of `SessionRefused`, the
  sessions kit's `admit-refused`, `SessionsSubject.admits` and the options `SessionsSubject.open` is handed), the
  session plugin of `@xandreed/sdk` (`SessionsOptions.admit`)
- **Skill:** `kernel-architecture` loads this record before an architectural change

## Context

A host that sells turns, or rations them (a free tier, a team's monthly allowance, a cap per conversation), decides
before a turn runs whether it may. Done before `Sessions.turn`, the decision races the turn's claim: two requests on
two instances both see one allowance left, both decide yes, and both open a turn (of two sessions; of one session the
claim refuses the second, but the allowance was already spent by both). Done after the turn opened, a refusal leaves a
turn in the journal that never should have been. A host over a database wants the count and the claim in one
transaction, or under one advisory lock: the allowance taken if and only if the turn's start is stored.

The turn's claim is one append, `core.session.turn.started` (ADR 0038 makes it hold across processes). A Postgres
journal's append inside the host's own transaction on the same client is a savepoint of it (ADR 0038). What is missing
is a place where the host's code runs around that append and nothing else.

## Decision

- **`sessions({ admit })`.** `admit` is an `Admit`: given the start's append as an effect and the `Admission` (the
  session and the turn it would open), it gives back an effect that runs it, or refuses. The session plugin calls it
  around that append alone, each time it tries one: the claim's read and the busy check come before it, the turn's body
  and every other write after it, and a note, a recovery, a cancel or an expiry (ADR 0044) never calls it. A host runs
  the start inside its transaction (`sql.withTransaction`), next to its own count, so the allowance and the start
  commit or roll back together; a start whose place another writer took fails inside it (`SeqConflict`), the host's
  transaction rolls back with it, and the plugin reads the journal again and calls `admit` again for the next try.
- **A refusal is `SessionRefused` with the reason `NotAdmitted`** and the host's own message, which the host fails
  with from `admit`. Nothing is stored, nothing is announced, the session is not held, and the body never runs. Any
  other failure of `admit` is the turn's failure as it is: `admit` may fail with `SessionRefused` or
  `JournalStorageError` (a host maps its database's failure to `Unavailable`), and with whatever the start fails with.
- **A refusal or a failure after the start was stored closes that start.** On Postgres inside the host's transaction,
  the start rolls back with it, and nothing is left. A store outside the host's transaction (the directory, SQLite,
  the in-process and web storage stores, or a Postgres journal on another client) keeps the start once its append
  returned: an admission that then refuses, fails, dies or is interrupted would leave a start no turn holds, and the
  session busy until a recovery. The plugin reads the journal: a start of its own still there (the place, turn and
  stamp the store reported) is closed with its end, `Abandoned`, stored after it, and both are announced, so the session
  is free; one the host's transaction rolled back is not there, and nothing is done. The caller gets the admission's
  own failure. The start is told by its place, turn and stamp: another writer's start that took the same place, of the
  same turn, in the same millisecond after a rollback would be taken for it, which the journal cannot tell apart.
- **The admission runs where the turn is acquired**, which no interrupt cuts: a host whose admission waits (on a lock,
  a row, a remote count) bounds that wait itself, and refuses or fails when it runs out. A slow admission inside the
  host's transaction holds that transaction's locks, the row of the start's place among them, while it runs, so every
  writer of the session waits behind it: the host's own timeout around its work (`Effect.timeout`, or a statement
  timeout of its client) is the bound, and the plugin sets none.
- **`Admit` has no requirements.** The plugin's layer type stays `Layer<Sessions, never, Core | JournalStorage>`: a
  host whose admission needs a client builds `admit` where it has one, over the same client its journal is given, so
  the start joins its transaction.
- **The sessions kit checks it (`admit-refused`)** for a subject that says its plugin takes the kit's admission
  (`admits`): a refused start stores and announces nothing, runs no body, holds no session, and the turn is refused as
  `NotAdmitted` with the kit's words; the admission runs around the start (the start is in the journal when the start
  it was given returns), once per turn, and a note asks for none. `SessionsSubject.open` is handed the kit's options
  as a third argument (`admit`, and `claim`, ADR 0044); a subject that does not set `admits` is not asked.

## Consequences

- A host on several instances counts turns in its own table under the same transaction as the claim, and never
  spends an allowance on a turn that did not open, nor opens one it did not count.
- `NotAdmitted` is a new reason of `SessionRefused`: a caller that matched every reason must handle it. Nothing
  waits on it or tries again: unlike `SessionBusy` and `Contended`, it says the host refused.
- Stores whose appends cannot join a host's transaction (the directory, SQLite, the in-process and web storage
  stores) still run `admit` around the start, in the same fiber; a host over them counts in the process.

## Rejected

- **An admission before `begin`, as a hook on `turn`.** It runs before the claim's read, so it cannot know the turn's
  number, and a turn refused as busy after it would have spent the allowance.
- **A plugin that wraps `Sessions`.** It sees `turn` and `open`, not the append inside them: it could not put the
  start in the host's transaction.
- **An `Admit` with requirements in the layer's type.** Every stack would carry a type parameter for a rare option.

## What would reopen this

- A host that must admit a note or a write of a turn, not only its start.
- A store whose appends join a host's transaction by another way than the client its layer was given.
