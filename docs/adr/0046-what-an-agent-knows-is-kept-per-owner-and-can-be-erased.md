# ADR 0046: What an agent knows is kept per owner, and can be erased

- **Status:** accepted, 26 November 2026
- **Applies to:** `@xandreed/sdk` (new: `contracts/erasure`, with `JournalErasure`, `Redaction`,
  `journalErasureConformance`, `JournalErasureSubject`, `redactedEvent`; `erasableInProcessJournal`; the knowledge
  contract's `OWNED_KNOWLEDGE_PREFIX`, `ownedKnowledgeId`, `ownedKnowledgeSession`, `ownedKnowledgeJournal`,
  `conversationOwner`, `knowledgeErasedEvent`, `erasureOf`, `eraseSources` (`ErasedSources`), `eraseKnowledgeOf`,
  `eraseOwnedKnowledge`, `eraseOwnedSources`, `Knowledge.erased`, `NOT_CURATED.erased`; the wrappers
  `withOwnedKnowledge` and `withOwnedKnowledgeByMeaning`), `@xandreed/sdk/node` (new: `erasablePostgresJournal`)
- **Takes up:** ADR 0014's "What would reopen this" (two agents on one store that must not share what they know, an
  owner the host names; a request to erase), ADR 0022's (a request to erase what was said) and ADR 0021's (vectors of
  removed items that must be deleted, which ADR 0047 answers for the store of vectors)
- **Amends:** ADR 0022 and ADR 0023 (the knowledge session is the first of `KNOWLEDGE_OWNER` but never an owner's),
  ADR 0010 (a store may be given a way to erase, beside `JournalStorage`)
- **Amended:** 26 November 2026 by ADR 0048: the shared knowledge session is the one at `KNOWLEDGE_SESSION`; an
  owner is an `OwnerId` and their session's id is the SHA-256 of it; a plugin's sessions are not branched or fed;
  an erasure takes an owner, a conversation or a source, a branch being a conversation of its own; erasing an owner
  leaves their session as stubs; erasing a source no longer rewrites the later sources' contexts: it resets every
  later source of its conversation, whose curation goes whole and is made again; every erasure appends a tombstone of
  what it decides, which every reader reads at once, its turns and conversations named by a key, and whose count is
  the knowledge's generation: a curation that overlaps an erasure stores nothing, an erased turn or conversation is
  never curated again, and an owner's knowledge refuses another person's conversation; a redaction is a compare
  and set, finished later when it failed (`finishErasures`); a failure is stored in the kernel's words; vectors and
  passages carry a generation, and passages take an `OwnerId`.
- **Skill:** `kernel-architecture` loads this record before an architectural change

## Context

The knowledge session (ADR 0022) is the first session of the store whose owner is `KNOWLEDGE_OWNER`: every
conversation of the store reads it and adds to it. A host that serves many people from one database (a web
assistant, a back office where each operator has a memory of their own) must keep what is learned from one person's
conversations away from every other's, find it again quickly among thousands of sessions, and remove it when the
person asks: their right to erasure. Three things were missing.

- **An owner.** Nothing says whose knowledge a record is. Recall reads the one knowledge session.
- **A lookup that does not grow with the store.** `knowledgeSession` lists every header of the store (`Sessions.list`)
  for each request; over Postgres (ADR 0038) that is every conversation of every person.
- **Erasure.** A journal only grows. `JournalStorage` has no delete, a memory is ended and never removed, and ADR
  0022 says a source and its ended memories stay. Ending is not erasure: the words are still stored.

## Decision

- **One knowledge session per owner**, never an owner key on the records. Its id is the owner's
  (`ownedKnowledgeId(owner)`: `OWNED_KNOWLEDGE_PREFIX`, `plugin.knowledge/`, then the owner, core's `Owner`), so it is
  read by its id and never looked for in a list. `ownedKnowledgeSession(owner)` reads it and creates it when the store
  has none, through `JournalStorage.create` with that id (`Sessions.create` mints its ids); a `SessionExists` from a
  second writer that created it first is the session found. Its header's owner is `KNOWLEDGE_OWNER`, like the shared
  knowledge session's: a host that lists a person's conversations by their owner does not find it among them.
  `ownedKnowledgeJournal(owner)` reads it and creates none. The records, the fold, the prompts, the checks, `curate`
  and `curateAgain` are the same: a host curates into `ownedKnowledgeSession(owner)`.
- **The shared knowledge session is never an owner's.** `knowledgeSession` and `knowledgeJournal` pass over a session
  whose id is under `OWNED_KNOWLEDGE_PREFIX`, whoever created it first.
- **Whose a conversation is, is its root's owner** (`conversationOwner(id)`): the header's owner, after its `parent`
  to the first session that has none, so a task's session (`TASKS_OWNER`) and a helper's are their caller's person's.
  A branch keeps its owner and parent. A host gives each conversation its person as the owner, as the feed already
  reads it (ADR 0039).
- **Recall reads the conversation's owner's knowledge, and no other's.** `withOwnedKnowledge(options)` and
  `withOwnedKnowledgeByMeaning(options)` are `withKnowledge` and `withKnowledgeByMeaning` with the knowledge read from
  `ownedKnowledgeJournal(conversationOwner(session))`; the second ranks by meaning among the vectors of the owner's
  space (`VectorSpaces`, ADR 0047), named `ownedKnowledgeId(owner)`. Neither takes an owner from the host: recall
  cannot be pointed at another owner's knowledge, and curation and recall agree when the host curates into
  `ownedKnowledgeSession(conversationOwner(conversation))`, as the tests do. The options, the lists, the note and the
  event are those of ADRs 0023 and 0025.
- **Erasing is a contract of its own, `JournalErasure`**, beside `JournalStorage`, which does not change:
  `erase(id)` removes a session's header and every event of it (true, or false when there was none), so a later
  create under the id starts again; `redact(id, changes)` replaces the event at each change's place with its draft
  (`Redaction`: its name, data, tags and message) at the same place, with the same turn and time, every other event
  unchanged, whole or nothing (a place the journal does not hold is `SeqConflict`, a session not there
  `SessionMissing`). A draft per place, not one stub: a record that keeps standing may have to be rewritten without
  what it held of an erased one. Places never
  move, so an append, a pointer or a feed's cursor is what it was. Nothing is announced: what listeners heard was
  heard. `journalErasureConformance` holds it (`erase`, `erase-missing`, `erase-again`, `redact`, `redact-whole`,
  `redact-missing`). The stores that have it: `erasableInProcessJournal`, and on the Node entry
  `erasablePostgresJournal({ schema? })`, `postgresJournal` with its erasure over the same tables, built after it and
  checking its store row (a redaction holds the session's row for its transaction); the directory, SQLite and web
  storage journals do not, yet.
- **Erasing an owner** (`eraseKnowledgeOf(owner)`) erases the owner's knowledge session. A host that recalls by
  meaning erases with `eraseOwnedKnowledge(owner)`, which also drops the owner's space of `VectorSpaces` (ADR 0047),
  and `eraseOwnedSources(owner, sources)`, which drops it after `eraseSources`: each needs `VectorSpaces`, as the
  wrapper that keeps the vectors does, so a host with vectors cannot erase the journal and forget them, and a host
  without them is not made to provide them. Passages are their own contract's (`PassageStore.erase`), which a host
  that keeps documents calls beside.
- **Erasing sources** (`eraseSources(session, sources)`) changes, in a turn of the knowledge session (so no curation
  stores between the read and the redaction), every record that holds what a source said or what was made of it
  (`erasureOf`). Taken out, each replaced by `plugin.knowledge.erased` (`knowledgeErasedEvent`: tagged `memory`,
  skippable, no data but the ids of the sources erased): the source; every record that names it (entities, names,
  memories, restatements, ends, `curated` with what its checks dropped, `failed` with its reason); every restatement
  or end that names a memory erased; and every name of an entity erased. Rewritten: every kept source stored after
  the first erased one, without its `context` (the turns before it, which a host's `turnSource` fills, so a later
  turn's source holds an earlier turn's words), and its `curated` record without what its checks dropped (the
  curator's words, made over that context). A context is read by nothing but its source's curation; a kept source
  not yet curated is curated without it. A session the store does not hold is no failure: nothing is erased. An entity a source named stays while a memory of
  another source is about it, since that memory names it, and the fold keeps an entity whose source an erasure named
  (`Knowledge.erased`); a memory a kept source said again goes with the source that first said it, with the
  restatement. A memory a source ended stands again. The fold of the redacted journal is the fold of a journal in
  which the sources were never said, but for those two cases, and no erased source's id is given again (`nextIds`).
  A host finds the sources of a conversation in the fold (`source.from.session`).
- **A curation of an erased source stores nothing.** The records a curation makes are made over the knowledge as it
  stands when they are stored (ADR 0040); a source that is no longer there by then stores neither its records nor a
  `failed` record, and the step answers `Failed` with the reason `NOT_CURATED.erased`: a third case of
  `CurationOutcome` would break every host that matches on the two it has, for a case only an erasure makes. Erasing an owner while a curation runs leaves that curation's
  session missing: its later turn fails as the store does, and stores nothing.

## Rejected

- **An owner key on every record, in one shared session.** It changes the eight records' shapes (each a new name), the
  fold of every request reads every person's knowledge, every curation of every person waits on one turn's claim, and
  erasing a person rewrites the one journal all the others are written to.
- **A delete on `JournalStorage`.** Core's API, five stores and the storage kit for a capability two stores need now,
  while other work changes those stores. A store gives `JournalErasure` beside it when it can.
- **Erasing by deleting events.** Places would move: an append that read the last place, a pointer to a result and a
  feed's cursor would be wrong, and a store that checks that each event is at its place (the directory's) would find
  the journal damaged.
- **Ending, or a record that says a source was erased, with the records left.** The words would still be stored.
- **Rebuilding the session without the source** (a new session, the old one deleted). Two steps a failure can split,
  and the owner's id must name the new one.
- **Re-attributing a memory said again by a kept source**, by rewriting its record with the kept source's quote. A
  record's content is the curator's work over a source; making a new one is a curation, which the host can ask for.

## Consequences

- A host serving many people curates into `ownedKnowledgeSession(owner)` and recalls with `withOwnedKnowledge`: one
  read of the conversation's header chain and one read of the owner's session a request, whatever the store holds.
- Turns that store a curation's records for one person never wait on another's.
- After `eraseKnowledgeOf(owner)` the store holds nothing of the owner's knowledge; after `eraseSources`, nothing the
  sources said and nothing made of it but an entity another memory is about. A redacted record keeps its place, its
  turn and its time: the journal says that something was stored then, not what.
- What listeners and feeds were sent before an erasure stays with them. A conversation's own journal still holds what
  the person said in it: erasing a conversation is `JournalErasure.erase` of it, the host's call.
- The directory, SQLite and web storage journals cannot erase yet, so the journal fixture the compatibility test
  replays (recorded on a directory) holds no `plugin.knowledge.erased`; the test knows its definition.
- An owner's session erased while a turn of it is open: that turn's end cannot be stored and its close fails as the
  store does, and the next curation, in the same process, opens a turn of the session made again (a test holds it).
- An erasure while another connection appends to the session, in Postgres, waits for that append and erases it
  too: the erase holds the session's row first, which the event's key checks.
- Erasing sources re-embeds the owner's standing memories on the next request by meaning: one embedder call for each
  32 of them.
- An entity's or a memory's id can be given again after the highest was erased (`nextIds` is one more than the
  highest held): no record that stands names an erased one.

## What would reopen this

- A store that must erase the directory's or SQLite's journals: `JournalErasure` over them, and the kit.
- A person whose knowledge must be shared with another (a team's memory): an owner that is a group, or a read of two
  owners' sessions.
- A host that wants what a kept source said again kept after the first source is erased.

A change to this decision is a new record that supersedes this one; this one is not edited.
