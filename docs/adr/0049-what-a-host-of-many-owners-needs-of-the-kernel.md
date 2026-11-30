# ADR 0049: What a host of many owners needs of the kernel

- **Status:** accepted, 29 November 2026
- **Applies to:** `@xandreed/core` (new: `NotAdmitted`, `Admission.owner`; changed: `Admit`), `@xandreed/sdk` (new:
  `contracts/session-index`: `SessionIndex`, `SessionCursor`, `SessionPage`, `SessionPageRequest`, `SESSION_PAGE`,
  `SESSION_PAGE_LIMIT`, `ownedPageOf`, `codePointOrder`, `sessionIndexConformance`, `SessionIndexSubject`; changed:
  `erasableInProcessJournal`; `VectorSpaces.keys`, `KeysRequest`, `KeyPage`, `KEYS_PAGE_LIMIT`, the spaces kit's
  `keys`; `CurateOptions.screen`, `SourceScreen`, `NOT_CURATED.screened`; `MemoryData.replaces`, `MemoryReplaces`,
  `CurateOptions.inFlight`, `CURATION_IN_FLIGHT`, `curationRetriedEvent`, `CurationRetriedData`, `curationsUnderWay`,
  `forgottenTexts`, `PASSAGE_PLACE_LIMIT`; changed: `meaningKey`, `VectorKey`, `withOwnedKnowledgeByMeaning`, `draftsOf`, `knowledgeOf`, `keptFrom`, `erasureOf`,
  `curate` and `curateAgain` (they need `JournalStorage`); `KnowledgeTombstoneData.drop`, `KnowledgeTombstoneData.dropped`, `owedDrop`, `paidBy`, `finishOwnedErasures`, `FinishedErasures`; changed: the owned
  erasures; `PassagePiece`, `PassageOffset`, `PassageLength`, the passages kit's `places`; changed:
  `inMemoryVectorSpaces`, `passagesOf`, `PassageEntry`, `FoundPassage`, `FusedPassage`, `inMemoryPassages`),
  `@xandreed/sdk/node` (new: `POSTGRES_PASSAGES_LAYOUT`; changed: `erasablePostgresJournal`, `postgresVectors`,
  `postgresPassages`)
- **Amends:** ADR 0045 (an admission is told the owner, and refuses with `NotAdmitted`), ADR 0046 (a store of many
  owners lists one owner's sessions), ADR 0022 (a replacement holds what it ends), ADR 0047 (a space lists its keys; a passage keeps its place in its text, at a
  layout of the passages' own), ADR 0048 (an owned erasure's tombstone records the drop it owes), ADR 0023 (`curate`
  runs a host's screen first), ADR 0025 (a vector's key is the text's digest, never the text)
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
- **`curate` journaled a source before anything screened it.** The source is stored first, in a turn of its own
  (ADR 0023), then the curator is asked; a source the curator kept nothing of, or one holding what a host must never
  keep (a card's number, a password typed into a chat), stayed in the knowledge session. A host screened by hand
  before it called the step, and nothing tied the screen to the step.
- **A correction could stand beside what it corrected.** Turn 1 says Person A lives in Porto; turn 2 says she moved
  to Braga. Curated at once (two requests, two workers), turn 2's curator was asked before turn 1's memory was
  stored, so it could not end it, and turn 1's memory, stored after, stood beside its replacement. And a replacement
  was two appends, the memory and then `plugin.knowledge.ended`: a crash or a stop between them left both standing.
- **An owed drop was recorded nowhere.** `eraseOwnedSources` and its siblings drop the owner's space after the
  erasure's turn (ADR 0048); one that failed or died between the two left vectors of erased sentences, and nothing in
  the journal said so. `finishErasures` finished the redaction alone, and a host had to infer the drop from
  `Knowledge.erased`.
- **A found passage did not say where it was.** A host that shows a passage in its document (a highlight in an
  attachment) searched the document's text for it again, and a passage that occurs twice was found at the wrong one.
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
  each read from the header's text by a regular expression and the owner compared JSON-escaped, never through `json`
  or `jsonb`, which refuse an escaped NUL (`\u0000`) an owner may hold: one such row would stop the layer opening.
  It is made when the schema has none as the layer is built, under the journal's advisory lock: an index changes no row
  and no answer, so the journal's layout is the same, and a schema an earlier release made gets it as it opens. Its
  kit, `sessionIndexConformance` (`alone`, `order`, `paged`, `ties`, `limit`, `default`).
- **`curate` takes a host's screen, run before anything is journaled** (`CurateOptions.screen`, a `SourceScreen`):
  given the source as the host handed it, it gives the source to keep, the same or with what must not be kept taken
  out, or none. With none, nothing is journaled, not even a turn of the knowledge session, no curator is asked, and
  the step answers `Failed` with `NOT_CURATED.screened` and the id the source would have taken (read, as an erasure's
  refusal answers it, ADR 0046). Otherwise the screened source is the one stored and curated: the curator never sees
  what the screen took out. A screen needs nothing and fails with nothing, as an `Admit` needs nothing (ADR 0045): a
  host whose own check fails keeps nothing. It is a value the host passes to one call, as `Admit` is to `sessions`,
  never a hook registered anywhere or run for a step the host did not call: the list of what not to add (no hooks, no
  registries) is about a mechanism that runs code the caller cannot see, which this is not. What the screen gives
  back decides what is said, never whose it is: the source's `from` is the host's, so a screen that leaves it out
  (one that rebuilds `{ said, at }`) neither stores another person's turn in an owner's knowledge nor lets an erased
  turn back in. `curateAgain` runs the same screen over the stored source it takes up (one stored before the host
  screened, or by a host that did not): what it keeps of what was said is what the curator is shown and the quotes are
  checked against, a context the source no longer holds is never put back, and none asks no curator and answers
  `NOT_CURATED.screened`; the journal keeps the source as it was stored, which a host erases to take out.
- **A source the screen let through is still stored before its curator is asked, whatever the curator keeps of it.**
  Storing it only with what was kept (one turn after the curator answered) was weighed and not taken: the stored
  source is what `curateAgain` takes up after a crash, an interruption or a failed call (a source held only in the
  process would be lost with it, and the turn never curated); its id is what the curation's records name; and it is
  the one record in the store that a curation of it is under way, which another process can read. A source the curator kept nothing of costs the store its words, which the screen is for
  keeping out and an erasure (`eraseSources`) takes out after.
- **A replacement holds what it replaces, in one record.** `plugin.knowledge.memory` takes an optional `replaces`
  (`MemoryReplaces`: the ids it ends, one or more, and why, `changed` or `wrong`), and `draftsOf` writes a memory's
  ends there, never as `plugin.knowledge.ended` records after it: the replacement and the end are one append, which no
  crash or stop splits. The fold ends each memory it names that stands, as an end naming it in `by` did (`endedBy`
  is the same); `keptFrom` reads each as the end it stands for (`KeptRecords.ended`), so a host reads a curation's
  ends as before. `plugin.knowledge.ended` stays for a forgetting (`asked`) and in every journal that holds one.
  Erasing the replacement's source takes the record out, and what it replaced stands again; erasing a replaced
  memory rewrites the replacement without it (`erasureOf`, read so at once by `visibleRecords`), as an end naming an
  erased memory is taken out (ADR 0048). An optional key, so no format change: a journal of today's format decodes as
  it did, and a kernel before this one reads the replacement's record and passes over the key, as it reads a
  cancelled end as interrupted (ADR 0041): it reads the replaced memory as standing beside its replacement, both
  recalled, until a later curation ends it.
- **A curation waits for the one under way before it, in this process or another.** Before its curator is asked,
  `curate` and `curateAgain` read the knowledge session, and wait while a curation of a source stored before theirs
  is under way: its latest start, the source's record or a try again of it, was stored after the session's last
  tombstone and less than `CurateOptions.inFlight` ago (`CURATION_IN_FLIGHT`, two minutes) by the store's clock
  (`JournalStorage.now`, ADR 0043, so the step needs `JournalStorage`), and no `curated` or `failed` came after it
  (`curationsUnderWay`). A try again is a start of its own: `curateAgain` stores `plugin.knowledge.retried`
  (`CurationRetriedData`: the source, the try; skippable, so a kernel that does not know it reads the same knowledge)
  before it asks its curator, once its source is still to be curated and screened, so a source failed or pending
  long ago and taken up again holds a later curation back as one just stored does. They read again after a pause
  that doubles from 25 milliseconds to a second, never past the moment the earliest such start stops counting. So a
  correction curated while the curation of the turn it corrects is under way is curated with what that curation kept
  in view, and ends it: the stored start is the record of the curation under way, which every process reads (above).
  The order is the order the host stored its sources in, which is the order it called `curate`, and it holds only
  within `inFlight` of an earlier start: the lease is counted from the start's record, not from when its curator was
  asked, so it cannot tell a source queued from one with its curator, and the third of three sources stored at once
  whose two curations before it take longer than `inFlight` together does not wait for the second. A curation that
  died, or a source an erasure left waiting (a tombstone after it reset it, or made its curation store nothing),
  holds a later one back `inFlight` at most from its start; a host that knows it dead takes it up with
  `curateAgain`.
- **A tombstone records the drop it owes, and `finishOwnedErasures` makes it.** An owned erasure
  (`eraseOwnedKnowledge`, `eraseOwnedSources`, `eraseOwnedConversation`) reads the owner's space's generation in its
  turn, just before its tombstone, and records there that it owes a drop (`KnowledgeTombstoneData.drop`, with that
  generation, an optional key: a reader that does not know it reads the same knowledge). A drop is paid by a drop of
  the space that began once the tombstone was stored, and by nothing else: a request that read the knowledge before
  the tombstone may have put what it erases at any generation up to the tombstone's, another erasure's drop between
  the read and the tombstone included, and only a later drop takes that out. So the debt is the erasure's own: after
  each drop, the tombstones that owed one when it began (read just before it, `paidBy`) are marked paid in their own
  record (`dropped`, a compare and set of each, in a turn of the owner's session), never a tombstone stored after the
  drop began. `owedDrop(journal)` is a tombstone with `drop` and no `dropped`, pure, decided from the journal alone and
  never from a generation or `Knowledge.erased`. A mark that fails leaves the drop owed, which costs one more drop.
  `finishOwnedErasures(owner)` carries out what a redaction left (`finishErasures`), then drops the space when a
  tombstone owes it, whatever came of the redaction, marks what it paid, and answers what it did (`FinishedErasures`:
  `records`, `dropped`); a second call finds nothing owed and drops nothing. It needs
  `VectorSpaces`, as the owned erasures do; `finishErasures` stays without it (ADR 0046: a host without vectors is not
  made to provide them). The owned erasures still drop after their turn whatever came of it (ADR 0048).

- **A space's keys are listed a page at a time: `VectorSpaces.keys(name, { after?, limit })`**, the keys the space
  holds, in code points (as the sessions are), those after `after`, at most `limit` (1 to `KEYS_PAGE_LIMIT`, 1,000,
  any other refused, `VectorsRefused` `limit`, as a search's limit is), and the key the next page starts after
  (`KeyPage`). Only the space's own, never another's; a dropped space lists none. In Postgres one statement orders
  the space's keys by their UTF-8 bytes (`convert_to`), never a collation (ADR 0047). The spaces kit checks it
  (`keys`), with careless spaces that order by code units or take any limit. `VectorStore` does not change: a key
  listing belongs to a space a host can name.
- **A vector's key holds no sentence, and a forgotten memory's vector goes.** `meaningKey(model, text)` is the
  embedder's model, a line feed and the SHA-256 of the text's UTF-8 bytes in hexadecimal, where it was the text: a
  listing of a space's keys (`keys`, above) held every sentence a person said, the forgotten ones among them. The same
  text keys the same vector in every journal still, so vectors made ahead are found. A memory forgotten (ended
  `asked`, by a curation the person asked) is no candidate of recall, but its vector stayed: `withOwnedKnowledgeByMeaning`
  reads the texts of forgotten memories no candidate holds (`forgottenTexts`) and, when the owner's space still has the
  key of one (`has`), drops the space before it reads, and embeds what stands again. The curation step that forgets
  needs no `VectorSpaces` (every host would provide them): the vector lasts until the owner's next request by meaning.
  A plain `VectorStore` (`withKnowledgeByMeaning`) has no drop, and keeps a forgotten sentence's vector under its
  digest. A store a release before this one filled keeps its plaintext keys, never found again, until it is dropped.
- **A passage says where it sits in its source's text.** `passagesOf` gives each piece with its `offset` and
  `length` in UTF-16 code units (`PassagePiece`), so `text.slice(offset, offset + length)` is the piece, trimmed of
  white space as it was; `PassageEntry` takes both, `PassageStore.put` keeps them (a negative or fractional offset, or
  a length under 1, refused as `text`), and every `FoundPassage` and `FusedPassage` gives them back. Code units are
  what a JavaScript host slices with; a host of another language converts. In Postgres they are two columns of
  `passages`, at a layout of the passages' own, `POSTGRES_PASSAGES_LAYOUT` 4: a schema of layout 3 is refused, never
  migrated, and a host drops it and indexes its documents again, which passages exist for (ADR 0047). The vectors'
  schema stays at `POSTGRES_INDEX_LAYOUT` 3. The passages kit checks it (`places`).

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
- **A source stored only once something was kept from it**, with the curation's records in one turn after the
  curator answered. Above: a crash or a failed call would lose the turn, and a curation under way would be seen by no
  other process.
- **A record of a new name for a replacement** (a memory and its ends, refused by a kernel that does not know it). The
  fold, the erasure, `keptFrom`, the learn track's trace and every reader of memories would learn a second record of
  a memory; an optional key on the one they read is the house's way for a key an older reader may pass over.
- **One append of two records** (a batch on `JournalStorage.append` or `transact`). A change to core's contracts and
  five stores for one pair of records.
- **Serialising curation in the process** (a semaphore per knowledge session). Two processes over one Postgres
  journal would race as before.
- **Holding the knowledge session's turn while the curator is asked.** ADR 0023 asks it outside any turn: every other
  writer of the session (an erasure, another curation) would wait out two model calls, past `whenFree`'s bound.
- **Asking the curator again when another curation stored meanwhile.** A curation of an earlier source made after a
  later correction would be shown the correction and could not end it the other way round: only the order of the
  sources orders the curations.
- **A screen with requirements or a typed failure.** Every curation's type would carry them; a host builds its screen
  where it has what it needs, as it builds its `Admit`.
- **A `VectorSpaces` in `finishErasures`' requirements.** Every host that erases would provide vectors (ADR 0046).
- **A record of the drop made, written after it** (`plugin.knowledge.dropped`). As exact as the mark on the
  tombstone, but a record of a new name a fold, an erasure and every reader would learn; the mark is a key of the
  tombstone itself, which a reader that does not know it passes over.
- **The debt read from the space's generation** (owed while the space is still at the generation the tombstone read).
  Another erasure's drop between this one's read and its tombstone moved the generation and read as the drop paid,
  while a request had put a sentence this one erases after that drop: `keys` listed it until the space's next drop.
- **Dropping inside the erasure's turn alone.** A turn stopped before its body ran would drop nothing, where ADR 0048
  drops whatever came of the erasure.
- **A passage's place in its text worked out when it is found** (the source's text searched for the passage's). The
  store does not keep the text, and a passage that occurs twice has two places.
- **One layout for both index schemas, moved to 4.** A host's vectors' schema would be refused for a change of the
  passages', and the owner's vectors are re-embedded at the embedder's price.

## Consequences

- A host's `Admit` written for ADR 0045 changes: it fails with `NotAdmitted({ message })` where it failed with
  `SessionRefused({ reason: "NotAdmitted", message })`, and any other failure of its own is a `JournalStorageError`.
  What a caller of `turn` or `open` sees is unchanged.
- `erasableInProcessJournal` and `erasablePostgresJournal` provide `SessionIndex` beside what they did; the plain
  journals' types are unchanged. The first open of a large journal schema by this release builds the index once, under
  the journal's statement timeout.
- An owner's curations of sources stored within `inFlight` of each other run in the order the sources were stored: a
  request's curation waits for the one before it, two model calls at most. Past `inFlight` nothing is ordered (above):
  a host that curates a backlog, or takes an old source up with `curateAgain`, does it before it curates new sources,
  or one at a time. A host whose program died inside a curation finds the next one waiting
  up to two minutes, or takes the source up with `curateAgain` first (the learn track does, each turn). `curate` and
  `curateAgain` need `JournalStorage`, which every host that runs them provides. A host or a test that stores sources
  of its own that no curation settles passes `inFlight` (`"0 millis"` turns the wait off).
- A curation's ends are in its memories' records: a host that read `plugin.knowledge.ended` records to find
  replacements reads `replaces` too, or reads the fold (`knowledgeOf`, `endedBy`, `keptFrom`), which reads both.
- A host that keeps a secret out of its knowledge passes a screen to `curate`; one that wants no source the curator
  kept nothing of erases it after (`eraseSources` of the outcome's source when `kept` is empty).
- A host whose owned erasure failed calls `finishOwnedErasures(owner)` (where it called `finishErasures`), and need not
  ask the erasure again. Each owned erasure and `finishOwnedErasures` that drops writes one more turn to the owner's
  knowledge session, the marks of the drops it paid.
- A passages' schema an earlier release made (layout 3) is refused: the host drops it and indexes its documents
  again. A `PassageStore` of a host's own keeps and gives back `offset` and `length`; a host that puts passages by
  hand gives them, and reads `passagesOf`'s pieces where it read texts.
- A `VectorSpaces` of a host's own adds `keys`. A page of keys in Postgres sorts the space's keys each time: a
  space is one owner's memories, thousands of rows (ADR 0047).

## What an erasure does not reach: text recalled into another conversation

An erasure (or a forgetting, `asked`) takes a memory out of the knowledge, so no later request is sent it. It does not
take out what an earlier request was sent and kept elsewhere. The note `withKnowledge` adds is part of one context and
is never stored, but a conversation that recalled a memory may hold it in its own journal: a host's tool that returns
memories (its result stored whole as the call's), and the model's answer that repeats one. A later turn of that
conversation sends them again, and a source curated from it holds them in its `said` (as the assistant's or the tool's
part), and the erasure of the first source resets only the later sources of its own conversation.

The kernel leaves this to the host, on purpose, and adds no code for it:

- **No provenance is kept of where a text went.** `plugin.knowledge.recalled` is live and never stored (ADR 0023);
  storing which memory each request was sent would put a record in every conversation's journal on every request, for
  the case of an erasure.
- **A copy cannot be found by its words.** A tool's result or an answer may hold a memory clipped, translated or said
  another way; a search of every journal of the store for a memory's text is unbounded and still misses them, and a
  redaction that rewrites what a conversation said, on a guess, is worse than none.
- **The other conversation is a unit of its own** (ADR 0048: the owner, the conversation, the source), and a host
  decides whether erasing a memory erases what was said with it in view.

What a host can do, in the order of what it costs:

- Recall through the memory note alone, and give no tool that returns memories: then only what the model wrote from a
  note is kept, and nothing of the memory's text is stored but where the model chose to say it.
- Keep its own record of what it recalled where: a listener of `plugin.knowledge.recalled` (each request's session and
  the memories sent first) writes the host's own table, and an erasure looks the memory's conversations up there.
- Erase those conversations' knowledge too (`eraseOwnedConversation`), so no source curated from them keeps the text,
  and rewrite or erase their journals with `JournalErasure` (`redact`, `erase`), the host deciding what a record becomes.
- Erase the owner whole, the one erasure that reaches every copy by construction, in four steps:
  - their knowledge and its vectors (`eraseOwnedKnowledge`; `finishOwnedErasures` after one that failed);
  - their documents' passages (`PassageStore.erase(owner)`, which no knowledge erasure touches, ADR 0047);
  - their conversations (`JournalErasure.erase` of each session `SessionIndex.owned(owner)` lists, page by page);
  - and the sessions under them that are no person's: `owned` lists the sessions whose header names the owner, and a
    task's session is owned by `plugin.tasks` (a helper's by whoever the host's tool made it under), so it is listed
    by no owner. A host finds them from their parents before it erases those: each `startTask` result stored in a
    conversation names the task's session (`StartedTask`: `task`, `session`), as does a task's report (the user
    message's `from`), and a helper's tool names the child it made; read each owned session's journal, take every
    session it names, and do the same for those, then erase them all. A host that keeps its own list of the
    sessions it made for an owner erases from that list instead.

## What would reopen this

- A host that must reach every copy of an erased memory without keeping its own record: the kernel would store, per
  request, what it recalled, and an erasure would follow it.
- A host whose curations of one owner must run side by side (many sources at once, a backlog): an order that waits
  only for sources of the same conversation, or a lease a curation renews.
- A host that must admit by something the header does not hold (the root's owner, a plan the session names): the
  admission would be handed the journal's chain.

A change to this decision is a new record that supersedes this one; this one is not edited.
