# ADR 0040: A session takes notes beside its turns: a check-then-append outside a turn, which the open turn makes room for

- **Status:** accepted, 26 November 2026
- **Applies to:** `@xandreed/core` (new: `Sessions.note`, `OpenSession.transact`, `Decide`, `Decided`, `Noted`,
  `noteTurn`, the reasons `Contended` and `ConversationInTurn` of `SessionRefused`, the sessions kit's `note-beside`,
  `note-free`, `note-redecide`, `note-reserved`, `transact-in-turn` and `note-conversation`, and its `format` check
  for a note), the session plugin, `RunningTurn` (`transact`), `turnsOf`, the facts handlers and the knowledge step
  of `@xandreed/sdk`
- **Amends:** ADR 0003 (a turn's body is no longer the only writer of a session's records), ADR 0007 (what work does
  with its turn includes a check-then-append), ADR 0010 (a recovery's end is stored after a note that took its place),
  ADR 0016 (what a cut copies of the notes)
- **Skill:** `kernel-architecture` loads this record before an architectural change

## Context

A session's journal was written only by its open turn. The session plugin read the journal when a turn began, kept
the last place it wrote at, and treated any record stored by someone else as the end of its turn: the turn's next
append got `SeqConflict` from the store, read the journal again, found the turn still open and failed with the
conflict (`store` in `sessions.adapter.ts`); an end that conflicted failed the same way and left the turn open; a
`begin` whose claim conflicted reported `SessionBusy` whatever had taken the place.

A host has things to record about a conversation that are not a turn's: what a person did in the host's interface
while the agent was answering, a diagnostic, a rule a later turn must respect.
Some of them are a check, then an append: "record this unless the conversation already says the opposite". A turn
is the wrong vehicle. Opening one waits for the running turn to end, writes a start and an end around one record,
and moves the turn numbers every memory and every client reads by. Writing to the store directly breaks the running
turn, as above. Nothing in between existed.

## Decision

- **A note is a check-then-append outside any turn.** `Sessions.note(id, decide)` reads the journal, calls
  `decide(events)`, which gives `{ draft, result }`, and stores the draft, if any, at the place it read. It opens no
  turn, claims nothing and is allowed whether a turn is open or not. It returns `{ result, stored }`, and announces
  the stored record on `Core` as an append is announced (the same `Stored` announcement, after the store).
- **A note names a turn.** `noteTurn(state)`: the open turn, or on a free session the next one (`turns + 1`), which
  the next `begin` then opens under. So the turns records name never go down along a journal: a record of turn N
  sits after the end of turn N - 1 and before the end of turn N. A note on a free session sits before its turn's
  start; a note beside an open turn sits among its records.
- **A conflict is decided again.** When another writer took the place, the note reads the journal again and calls
  `decide` again on it, at most eight times in all; then it is refused with a new reason, `SessionRefused`
  `Contended`. A failure of `decide` fails the note with nothing stored. Like an append, a note refuses a record
  named under `core.` (`ReservedName`) and a value `stored` did not make (`NotADraft`); like a turn, it refuses a
  journal of another format (`FormatMismatch`).
- **The conversation is the turn's to write while one is open.** A note whose draft is a record of the conversation
  (tagged `conversation`: a person's message, an answer, a tool's result) is refused while a turn is open, with a new
  reason, `ConversationInTurn`, and nothing is stored: beside the turn it could land between a tool call and its
  result, which a provider refuses. On a free session it is a note like any other, before the next turn's start.
- **The same inside a turn: `OpenSession.transact(decide)`.** It runs under the turn's write lock, so no write of
  that turn comes between its read and its store (and `decide` must not append to that turn, which would wait on
  itself); another writer's note between them has `decide` called again, eight times at most. `RunningTurn` gains it
  too, `decide`'s own failure kept and a refused or failed write a defect of the work, as its `append`'s is.
- **The open turn makes room.** When a write of the turn finds its place taken and the journal, read again, still
  holds the turn open, it is stored after what took the place, at most eight tries, then `Contended`; the end does
  the same. A turn another writer closed is still `NoOpenTurn`. A `begin` whose claim finds its place taken reads the
  journal again: a turn open there is `SessionBusy`, as before; a free session is claimed after the note, under the
  number it now opens with. `recover`'s end, whose place a note took while the turn is still open, is stored after
  it: `recover` is the host's word that the turn's writer is gone, so what wrote there is a note's writer.
- **No format change.** A note is an ordinary record of its writer's definition, with the envelope every record has.
  Nothing a reader of today's format reads changes shape.
- **One writer per store still holds.** The durable stores keep one writing process (ADR 0024). Notes are written
  by that process: by the session plugin that runs the turns, by a second `Sessions` over the same store (a request
  served beside the one that runs the turn), or by a host's own code through either.

## The readers

A note is a record no turn wrote, carrying the number of a turn it sits among or before. Each fold that reads `turn`,
or that assumed a turn's records sit between its start and its end, or that only a turn wrote, was looked at:

- **`sessionStateOf`** folds the start and end records alone: a note moves no state. Unchanged; its table test holds
  notes before a turn, beside one and between two.
- **`turnsOf`** groups records by the turn they name. A note beside turn N is among turn N's `records`; a note on a
  free session is among the next turn's, before its start, once that turn opens. Changed: records that name a turn
  no record opened or closed (the notes taken after the last turn) are no turn, and are left out until it opens, so
  the last turn of the list is still the one that ran: a host that reads `turnsOf(journal).at(-1)` as the turn that
  just ran (the learn track's curation program does) reads it whatever notes were taken after it.
- **`paired` and `pairsOf`** read messages. A note that bears none is not among them. A note of a record of the
  conversation is refused while a turn is open (`ConversationInTurn`), so none lands between a call and its result;
  one taken on a free session sits before the next turn's records, where a message belongs.
- **The summary memory** groups messages by the turn they name, in order, and folds whole closed turns. Turn numbers
  never go down along the journal, so the closed turns are still the first groups and the open one the last; a note
  on a free session names the turn that opens next, so it is in the open turn, never folded early. `through` is the
  place of the last message folded: a note that bears no message is passed over. Unchanged.
- **The flat memories** read through the conversation's vocabulary: a note under another prefix is not theirs to
  judge. A pointer (ADR 0011) names its result's place, which a note stored before the result moves: the same
  record, another number. Unchanged.
- **`Sessions.fork`'s cut** (`cutOf`) is the first end of the turn asked for. Everything before it is copied: the
  notes that name that turn and earlier ones. A note between turn N and turn N + 1 names N + 1 and sits after N's
  end, so a branch cut at N does not carry it. Unchanged.
- **`recover` and `recoverTurns`**: changed, as above, so a note that races a recovery no longer fails the host's
  recovery step with `SessionBusy`.
- **`loadedOf`, `grantsOf`, `viewsOf`, `factsOf`, `knowledgeOf`** fold records by name in journal order and read no
  turn: a note of one of their records counts as if a turn had stored it (a grant noted is a grant). Unchanged. Their
  writers assumed the turn was the session's only writer, and are changed to decide where they store: the facts
  handlers make a fact's id (`nextFactId`) and read the fact to forget with `transact`, so another writer's fact
  between the read and the write has them decided again; the knowledge step makes a source's id with `transact`, and
  makes what a curation kept (`draftsOf`, then its `plugin.knowledge.curated`) over the knowledge at the place the
  first record is stored, each record after it stored while the knowledge would still give a new record the ids they
  were made for. Another writer's knowledge between two of a curation's records would give two records one id: that,
  which no kernel writes, is a defect, never stored past.
- **The inbox** serializes the turns it runs and reads no journal. A note takes no session, so it never delays or
  refuses an inbox turn. A turn's write can now fail with `Contended`, which the inbox's caller gets as the turn's
  failure. `Contended` counts as busy where `SessionBusy` is waited on or said: the knowledge step's turns are asked
  for again, and the facts tools say `MEMORY_BUSY`.
- **`askedOf`** (recall) reads the turns of the person's messages: only a note of a conversation record moves it.
- **The journal fixtures** (`journal-compat.test.ts`): the format is unchanged, a note is a record of its writer's
  own, and released fixtures hold none. Unchanged.

`notes.test.ts` holds the readers to it: a conversation with notes beside and between its turns, taken by the plugin
that runs the turns and by a second one over the same store, is sent by each stock memory (flat, flat with pointers,
summary) what it is sent without them, the place a pointer names aside; `turnsOf` reads the same turns with the
notes among their records, the last one the turn that ran; a branch cut after a turn copies the notes of the turns
it copies. `facts.test.ts` and `knowledge.test.ts` hold their writers to it: another writer's fact, forgotten fact,
source and entity between a read and a write, and a place taken until the write is `Contended`.

## Consequences

- **Announcements across writers are not in journal order.** A note is announced after its own store, from its
  writer's fiber. A note and a write of the turn made at once can reach a listener in another order than the
  journal's, as two appends of one turn made at once already could. The ordering a session gives (busy until its
  end was announced) is about turns.
- **A listener still writes nothing to the journal of the turn it hears.** A note is a host's or a request's write,
  not a reaction to the turn's own events; the "do not add" of `kernel-architecture` stands.
- **An end whose place is taken eight times leaves the turn open**, as an end the store refused does: the caller
  gets `Contended`, and `recover` closes it once the host says so.
- A hand-written `Sessions` gains `note`, a hand-written `OpenSession` and `RunningTurn` gain `transact`.
- **A write of a turn takes more steps of the fiber than it did** (a refusal checked as an effect, a conflict read as
  a value, a loop of tries). Effect yields a fiber to the scheduler after a budget of steps, so where a long run of
  writes first yields moved: the learn track's Load the world, run from a call that returns before it ends, first
  yielded after its fifth source's record of curation and now yields after that source, before its curation. The
  page answered a second load "the curator is keeping the last turn" where it had answered "it is running already",
  because it asked whether a curation was in flight before whether its own run was; it now asks about its own run
  first, so the answer no longer depends on where the run yields.
- **What a curation kept is stored a record at a time**, each a `transact` of its own: no store appends several
  records in one step, so the check is that nothing of the knowledge came between them.

## Rejected

- **A note as a turn of its own.** It waits for the running turn, stores a start and an end around one record, and
  moves every later turn's number, which memories and clients read by.
- **Notes queued for the next turn to store.** A free session may see no next turn; what is decided must be decided
  on the journal as it is when it is stored, not when the next turn opens.
- **A journal of notes beside the session's.** Every reader would join two journals, and a check that reads the
  conversation could not append in one step with it.
- **A lease, or a writer id on the envelope.** It tells writers apart, which a note does not need: the store's
  conflict on a place already says that someone else wrote, and the journal read again says what.
- **Retrying without a bound.** A writer that keeps taking the place would hold a turn or a note forever; eight is
  more than a host that notes now and then ever meets, and `Contended` says what happened.

## What would reopen this

- Writes from several processes to one store (ADR 0024's "later work"): notes are one process's.
- A host that must note a message of the conversation beside a running turn, which `ConversationInTurn` refuses: the
  place it lands at would then be decided by the kernel, after the turn's open calls have their results, not where it
  happens to be stored.
- A reader that must tell a note from a turn's record by more than its name.
