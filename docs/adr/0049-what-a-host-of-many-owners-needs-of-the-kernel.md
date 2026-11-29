# ADR 0049: What a host of many owners needs of the kernel

- **Status:** accepted, 29 November 2026
- **Applies to:** `@xandreed/core` (new: `NotAdmitted`, `Admission.owner`; changed: `Admit`), `@xandreed/sdk` (new:
  `contracts/session-index`: `SessionIndex`, `SessionCursor`, `SessionPage`, `SessionPageRequest`, `SESSION_PAGE`,
  `SESSION_PAGE_LIMIT`, `ownedPageOf`, `codePointOrder`, `sessionIndexConformance`, `SessionIndexSubject`; changed:
  `erasableInProcessJournal`; `VectorSpaces.keys`, `KeysRequest`, `KeyPage`, `KEYS_PAGE_LIMIT`, the spaces kit's
  `keys`; changed: `inMemoryVectorSpaces`), `@xandreed/sdk/node` (changed: `erasablePostgresJournal`,
  `postgresVectors`)
- **Amends:** ADR 0045 (an admission is told the owner, and refuses with `NotAdmitted`)
- **Skill:** `kernel-architecture` loads this record before an architectural change

## Context

A host built on the kernel keeps an operator's long-term memory per owner (ADRs 0046 and 0048), the passages of the
files people attach (ADR 0047), and erases by owner, conversation and source. Building it found places where the host
had to reach past the contracts, or could not do what it needed at all:

- **An admission could not decide per owner.** `Admit` was told the session and the turn, not whose it is, so a host
  that rations turns per person read the header again inside its transaction. Its type was generic in the error of
  the start it wraps, so a host's own refusal was any `SessionRefused`, which a host made by hand with a reason of the
  kernel's.
- **Sessions could not be listed by owner.** `Sessions.list` gives every header of the store; a host read them all to
  find one person's conversations, which over Postgres is every conversation of every person, for each request.
- **A space's keys could not be listed.** A host or an eval that wanted to know what an owner's space holds (how many
  memories are embedded, which model's) read the vectors' table of the database directly.

## Decision

- **An admission is told the owner, and refuses in a type of its own.** `Admission` carries `owner`, the session's
  owner as its header names it: the session's own, never its root's (a helper's or a task's session is admitted under
  the owner it was created with, as the host made it). `Admit` is `<A>(start: Effect<A, JournalStorageError>,
  admission) => Effect<A, JournalStorageError | NotAdmitted>`: the start's error is what a store's append fails
  with, and a host says no with `NotAdmitted` and its own words, which the session plugin turns into `SessionRefused`
  with the reason `NotAdmitted`. The value stays generic, so an admission cannot make a start up: it lets a turn
  through only by running the start. The sessions kit's admission records the owner it was told
  (`admit-refused`), and a careless plugin that hands it another owner fails that check alone.
- **A store of many owners lists one owner's sessions, a page at a time: `SessionIndex`**, a contract of the sdk's
  beside `JournalStorage`, as `JournalErasure` is (ADR 0046). `owned(owner, { after?, limit? })` gives the sessions
  whose header names the owner (the header's own owner, never a root's), by when each was created, then by id in
  the order of its code points (its UTF-8 bytes, so a database pages them as the store in memory does, whatever its
  collation), at most `limit` (100 when none is asked, `SESSION_PAGE`; 1 to `SESSION_PAGE_LIMIT`, 500, any other a
  defect of the call), with the cursor (`SessionCursor`: the last one's `createdAt` and id) the next page starts after,
  none when no more follow. A session made between two pages is listed once: after the cursor it is on a later page,
  before it on none. `erasableInProcessJournal` and `erasablePostgresJournal` give it, the stores a host of many
  owners keeps (ADR 0046); `ownedPageOf` is the page over a list of headers, for a store of a host's own with no
  index. In Postgres it reads the `sessions` table by an expression index of the header's owner and creation time,
  made when the schema has none as the layer is built, under the journal's advisory lock: an index changes no row
  and no answer, so the journal's layout is the same, and a schema an earlier release made gets it as it opens. Its
  kit, `sessionIndexConformance` (`owned`, `paged`, `limit`).
- **A space's keys are listed a page at a time: `VectorSpaces.keys(name, { after?, limit })`**, the keys the space
  holds, in code points (as the sessions are), those after `after`, at most `limit` (1 to `KEYS_PAGE_LIMIT`, 1,000,
  any other refused, `VectorsRefused` `limit`, as a search's limit is), and the key the next page starts after
  (`KeyPage`). Only the space's own, never another's; a dropped space lists none. In Postgres one statement orders
  the space's keys by their UTF-8 bytes (`convert_to`), never a collation (ADR 0047). The spaces kit checks it
  (`keys`), with careless spaces that order by code units or take any limit. `VectorStore` does not change: a key
  listing belongs to a space a host can name.

## Rejected

- **The root's owner in the admission.** Admission is around a turn of one session, before any chain is read; a host
  that rations by the root reads `conversationOwner` itself. The header is what the plugin already holds.
- **Keeping `SessionRefused` as the host's refusal.** A host had to name a reason of the kernel's, and could name any
  other (`SessionBusy`, which the plugin and every caller read as "try again").
- **A list by owner on `JournalStorage` and `Sessions`.** Every store and every hand-written `Sessions` would have to
  learn it for a need of the stores of many owners; ADR 0046 kept erasure off `JournalStorage` for the same reason.
  The directory, SQLite and web storage journals are one person's or one process's.
- **An `owner` column in the `sessions` table.** A new layout, which would refuse every journal an earlier release
  made; the expression index reads the same header and changes none.
- **Pages by offset.** A session made between two pages would move every later one by a place.

## Consequences

- A host's `Admit` written for ADR 0045 changes: it fails with `NotAdmitted({ message })` where it failed with
  `SessionRefused({ reason: "NotAdmitted", message })`, and any other failure of its own is a `JournalStorageError`.
  What a caller of `turn` or `open` sees is unchanged.
- `erasableInProcessJournal` and `erasablePostgresJournal` provide `SessionIndex` beside what they did; the plain
  journals' types are unchanged. The first open of a large journal schema by this release builds the index once, under
  the journal's statement timeout.
- A `VectorSpaces` of a host's own adds `keys`. A page of keys in Postgres sorts the space's keys each time: a
  space is one owner's memories, thousands of rows (ADR 0047).

## What would reopen this

- A host that must admit by something the header does not hold (the root's owner, a plan the session names): the
  admission would be handed the journal's chain.

A change to this decision is a new record that supersedes this one; this one is not edited.
