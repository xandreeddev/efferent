# ADR 0042: A session keeps a stored queue of input, built on notes

- **Status:** accepted, 26 November 2026
- **Applies to:** `@xandreed/core` (the optional key `queued` of `conversation.user.message`'s data), `@xandreed/sdk`
  (new: `contracts/queue`: `QueueId`, `Delivery`, `QueueInput`, `queuedEvent`, `QueuedData`, `WaitingInput`,
  `QueueReceipt`, `QueueConflict`, `QueueFull`, `QueueRefused`, `QUEUE_CAPACITY`, `INPUT_LIMIT`, `waitingOf`,
  `enqueued`, `takenDraft`, `steerable`,
  `enqueue`, `takeSteers`, `takeNext`), the development journal fixture and its recorder
- **Amends:** ADR 0018 (a task's report may be delivered through the stored queue), ADR 0040 (the kernel decides where
  a person's message beside a running turn lands)
- **Skill:** `kernel-architecture` loads this record before an architectural change

## Context

The inbox (`plugins/inbox`) queues messages for a session's turns in the process: a message queued there is lost when
the process ends, cannot be queued by another process, and a retry queues it twice. A host whose interface sends input
while the agent answers, from a page or a request served beside the one that runs the turn, needs input that waits in
the store, is queued by any writer, and is taken once.

Notes (ADR 0040) are a check-then-append any `Sessions` over the store makes, beside an open turn or between turns;
`transact` is the same inside a turn. A queue is a note that stores the input, and a `transact` that takes it.

## Decision

- **Queued by a note.** `plugin.queue.queued` (`queuedEvent`) holds `{ id, text, delivery, from? }`. It is tagged
  `ui`, not `conversation`: no memory sends it, and a note of it is taken while a turn is open (`ConversationInTurn`
  refuses only the conversation's records). Not skippable: what waits is rebuilt from it. `enqueued(id, input, {
  capacity })` is the `decide` (`enqueue` the note around it, as the span `queue.enqueue`):
  - an id already queued, waiting or taken, with the same input (text, delivery and `from` alike) is a retry: nothing
    is stored, and the receipt says `fresh: false`;
  - with other content, `QueueConflict`: an id names one input;
  - a new id with a text that is blank, or longer than `INPUT_LIMIT` (24,000 characters), is `QueueRefused`, its
    message saying which: a host's type says nothing of either, so the decision checks; the record that takes the
    input holds the text whole, and every later prompt sends it. The bound is on what is taken, never on a stored
    record: `plugin.queue.queued` reads its text back whatever its length, so a record of another writer, or of a
    later limit, still waits under its id, and its id is never free for other content;
  - with `capacity` inputs waiting (`QUEUE_CAPACITY`, 64), `QueueFull`; a taken input frees its place;
  - otherwise the record.
- **Taken as a real user message.** A turn takes an input by storing `conversation.user.message`, as `userMessage`
  makes it, with the input's id in a new optional key, `queued` (`takenDraft`). That one record is the message and the
  receipt: `waitingOf(journal)` gives the inputs queued and named by no user message's `queued`, in the order queued.
  A record of the queue's own (`plugin.queue.taken`, tagged `conversation`, bearing the message) was the other way. It
  is rejected: `turnsOf`, `questionOf` and `askedOf` (and so `turnSource` and recall) read the person's messages by
  the record's name, `conversation.user.message`, and never by a message's role, on purpose
  (a plugin's record can bear a user-role message). Each would have to learn a second name. With the key, every
  reader is right as it is, and a reader that does not know the key reads a person's message.
- **Delivery.** `steer`: taken by the open turn between its steps (`takeSteers(session)`, a `transact` each, oldest
  first, until none waits). None is taken while a tool call of the turn's last answer waits for its result
  (`steerable`, over the open turn's records, pairing as `paired` does): the kernel decides where a person's message
  lands beside a running turn, after the turn's open calls have their results, which ADR 0040 left open. `next`:
  taken as a turn's first record (`takeNext(session)`, the oldest waiting input of either delivery). A steer no turn
  took before its turn ended waits, and is taken as the next turn's.
- **Only an open turn takes.** Taking is a `transact`, under the turn's write lock, decided on the journal where the
  record is stored: an input taken by an earlier `transact` no longer waits. Two processes draining one session each
  open a turn to take, and the second is refused (`SessionBusy`): an input is taken once.
- **No new service.** The queue is a contract of pure rules and three use-case functions over `Sessions` and the open
  session; nothing is a layer.
- **A user message holds text alone**, so an input does: the brief's `parts` wait for a user message that holds more.

## The readers

- **The memories, `turnsOf`, `questionOf`, `askedOf`, `turnSource`**: a taken input is a `conversation.user.message`,
  read as any. Unchanged.
- **`questionOf` and `askedOf` with `from`**: a task's report queued with `from` (ADR 0018) is taken as the message
  `taskReport` makes, with `queued` beside `from`; recall passes over it, as over any report.
- **`plugin.queue.queued`**: tagged `ui`; no stock reader selects records by that tag (the render contract reads its
  own records by name), so a client that draws `ui` records by name passes over it.
- **`Sessions.fork`**: a branch cut at turn N copies an input queued beside turn N (it names N) and still waiting:
  both journals then hold it waiting, and each delivers it. A host that branches decides which drains it.
- **The journal format** is unchanged. `queued` is an optional key: a reader of 0.24.0 decodes the message (a struct
  passes over a key it does not name), and today's reader decodes 0.24.0's. `journal-compat.test.ts` holds both over the
  development fixture, recorded again with a queued input taken by the next turn.

## Consequences

- A host queues from anywhere that reaches the store and drains in the process that runs the turns. A drainer reads
  `waitingOf` before it opens a turn, rather than opening one to look, which would store an empty turn each time.
- A retry is safe whatever came back: the id makes `enqueue` idempotent, `Contended` included.
- The inbox stays: it is the process's own queue, with replies, for a host that needs no more.

## Rejected

- **`plugin.queue.taken`, a record of the queue's own bearing the message**: every reader of the person's messages
  would learn a second name (above).
- **Two records, the person's message then a receipt**: a process that dies between them leaves an input taken and
  still waiting, delivered twice.
- **A queue in a session of its own**: taking would not be one step with the turn's message, across two journals.

## What would reopen this

- A user message that holds more than text: `QueueInput` gains its parts.
- Writes from several processes to one store (ADR 0024's "later work"): taking stays one turn's, but a drainer would
  want to hear of a queued input without reading the journal.
