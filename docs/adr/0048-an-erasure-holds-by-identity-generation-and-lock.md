# ADR 0048: An erasure holds by identity, generation and lock

- **Status:** accepted, 26 November 2026
- **Applies to:** `@xandreed/core` (new: `RESERVED_OWNER_PREFIX`, `isReservedOwner`, `branchable`, the
  `SessionRefused` reason `Unbranchable`), `@xandreed/sdk` (new: `KNOWLEDGE_SESSION`, `OwnerId`, `OWNER_LIMIT`,
  `ownerIdOf`, `OwnerRefused`, `SourceFrom`, `ErasedTurn`, `ErasedSource`, `contextErased`, `erasureOfAll`,
  `Generation`, `VectorSpaces.generation`, `PassageStore.generation`, the refusal reason `erased` of `VectorsRefused`
  and `PassagesRefused`; changed: `knowledgeSession`, the owned knowledge functions, `eraseKnowledgeOf`,
  `VectorSpaces.space`, `PassageStore.put`, `Knowledge.erased`, `KnowledgeErasedData`), `@xandreed/sdk/node`
  (`postgresVectors` and `postgresPassages` keep a `generations` table)
- **Amends:** ADR 0046 (how the shared and the owned knowledge sessions are found, what erasing an owner leaves, how
  an erasure decides what a later source's context held), ADR 0047 (spaces and passages count their erasures), and
  ADRs 0022 and 0023 (the knowledge session is the one at its own id, no longer the first of `KNOWLEDGE_OWNER`)
- **Skill:** `kernel-architecture` loads this record before an architectural change

## Context

An independent review of ADRs 0046 and 0047 as built found ways knowledge kept per owner could reach another person
or come back after it was erased:

- `Sessions.fork` of an owner's knowledge session made a copy under a minted id, owned by `KNOWLEDGE_OWNER`, which
  the shared lookup (the first session of that owner) could take for the shared knowledge, and which an erasure of the
  original left whole. A host whose tenant was named `plugin.knowledge` passed the feed's owner check on every
  owner's knowledge session.
- A session of one person under another's conversation (`parent`) recalled the root's knowledge.
- Erasing an owner deleted their session; the next curation made it again, and its sources' ids started again at
  `s1`, so a curation asked before the erasure found "its" source and stored the erased words over the new one.
- A request that read an owner's memories and embedded them, or a document's index, put its vectors after the space
  was dropped or the passages erased: what was erased came back. In Postgres an erasure took no lock, and a delete at
  READ COMMITTED does not see a put not yet committed.
- An erasure stripped the context of the sources stored after the erased one: a turn curated before an earlier turn
  kept that turn's words, and the host's next `turnSource` copied them in again.
- An entity an earlier erasure kept, for a memory of another source, stayed once that source was erased too.
- An owner's id was used as the session's id as it was: an owner holding a surrogate alone and one holding U+FFFD
  were one file name, and a long owner made a name past a file system's limit.
- A search in Postgres read the space's length and scored its rows in two statements, each its own snapshot; a
  number past a 32-bit float passed the contract's check and failed pgvector's cast.

## Decision

- **A plugin's sessions are its own.** Every owner under `RESERVED_OWNER_PREFIX` (`plugin.`) is a plugin's
  (`isReservedOwner`). Such a session is not branched: `Sessions.fork` refuses it, `SessionRefused` with the reason
  `Unbranchable` (`branchable`), so no copy outlives what the plugin does to the session. No feed serves one: the
  feed's owner check (`ownedBy`) refuses a reserved owner whatever a host names.
- **The shared knowledge session is the one at its own id**, `KNOWLEDGE_SESSION` (`plugin.knowledge`), read and
  created under it through `JournalStorage.create`, never looked for in a list. `knowledgeSession` needs
  `JournalStorage`; `knowledgeJournal` reads the id through `Sessions`.
- **An owner is an `OwnerId`**: not blank, at most `OWNER_LIMIT` (200) code units, well-formed Unicode, and never a
  reserved owner (`ownerIdOf` says why one is none). Every owned knowledge function takes one. The owner's session id is
  `OWNED_KNOWLEDGE_PREFIX` and the SHA-256 of the owner's UTF-8 bytes in hexadecimal, always: one length, safe as a
  file's name, and no two owners share it. Every read of a knowledge session checks that the store gave the session
  asked for, owned by `KNOWLEDGE_OWNER`, and dies otherwise.
- **A conversation's owner is its root's, and its chain holds no other person.** `conversationOwner` fails with
  `OwnerRefused` (`Mixed`) when a session of the chain is owned by someone other than the root's owner and is no
  plugin's (a task's, `plugin.tasks`, is), and (`NotAnOwner`) when the root's owner is no `OwnerId`. The owned
  wrappers then recall nothing for the request and log why. The rule is read where knowledge is read, not enforced
  where sessions are made: the sessions kit and the learn track make helpers under another owner, which own no
  knowledge.
- **Erasing an owner leaves their session as stubs.** `eraseKnowledgeOf(owner)` redacts, in a turn of the owner's
  knowledge session waited for as a curation's are, every record that is not core's own into
  `plugin.knowledge.erased` (`erasureOfAll`), the stub at each source's own record naming that source, every other
  stub none, so the erasure stores each source once (`erasureOf` names its sources so too). The session and its places stay, with no
  word of what it held; its stubs are the generation of the journal: a curation asked before finds its source gone and
  stores nothing (`NOT_CURATED.erased`), and no erased source's id is given again, so nothing curated before the
  erasure is taken for something said after it. `JournalErasure.erase` stays for a host's conversations.
- **What a store of an index keeps for a name has a generation** (`Generation`, 0 before the first erasure).
  `VectorSpaces.generation(name)` and `PassageStore.generation(owner)` read it; `VectorSpaces.space(name, at)` and
  `PassageStore.put(…, at)` carry the one their writer read, and a put whose generation moved is refused with the
  reason `erased`, keeping nothing. A drop and an erasure count one more in the step that removes. A writer reads the
  generation before it reads what it embeds from (`withOwnedKnowledgeByMeaning` before the owner's journal,
  `indexPassages` before the document's text is embedded), and an erasure of an owner redacts the journal before it
  drops the space: a put made from what an erasure took out is always refused. A request whose put is refused so
  recalls nothing. The query vector the layer keeps for a turn is kept for that generation.
- **In Postgres, one lock per name.** A put, a drop and an erasure take the advisory lock of the space or owner
  (exclusive), in one transaction at READ COMMITTED, so an erasure waits for a put not yet committed and removes what
  it put; the generation is checked under the lock. A search takes the same lock shared, reads the length and scores
  the rows in one transaction, so no put commits between its two statements. Each index schema keeps a
  `generations` table.
- **A later source's context is erased by identity.** The stub names, for each erased source that was a turn, its
  conversation and turn (`ErasedTurn`); the fold keeps them (`Knowledge.erased`, `ErasedSource`). An erasure rewrites
  without its context every kept source of the same conversation whose turn is not before the erased one, and every
  source either of whose turns is not known (no `from`), whatever their places. `curate` stores a new source without
  its context when the knowledge holds such an erased turn (`contextErased`): the host's next `turnSource` reads the
  conversation, which still holds the erased words.
- **An entity goes with the last memory about it**, whichever erasure took that memory: an erasure counts the
  sources earlier erasures named among its own when it decides which entities no kept memory is about.
- **A vector holds what a 32-bit float holds.** A number past it is no vector (`notAVector`), refused by every store.

## Rejected

- **The child-owner rule in `Sessions.create`.** It refuses what the core sessions kit and the learn track make (a
  helper under another owner), and protects only knowledge, which is read where the rule now is.
- **Adopting a knowledge session made by an earlier release** (the first session of `KNOWLEDGE_OWNER`) when none is
  at `KNOWLEDGE_SESSION`. It is the lookup this record removes.
- **Hashing an owner only when it is long or unsafe.** An owner that is a hash would then be another owner's id.
- **Deleting an owner's session and counting its erasures elsewhere** (a table of generations beside the journal).
  The journal contract has no such table; the stubs are in every store that can redact.
- **Refusing a stale search** as a stale put is refused. A search writes nothing; a request whose put is refused
  recalls nothing.

## Consequences

- Knowledge an earlier release kept in the shared knowledge session (a session under a minted id) is no longer
  found: `knowledgeSession` makes a new session at `KNOWLEDGE_SESSION`. A host carries its records over itself.
- An owner's erased session stays in the store with its stubs and turn records: no word of what it held, the
  conversations and turns its sources were, and how many records there were.
- A host whose sources carry no `from` loses every later source's context at the first erasure of its knowledge.
- A plugin's session cannot be branched, the memory session of facts and a task's included.
- A host that wants a helper to recall its caller's knowledge makes the helper's session under the caller's owner.

## What would reopen this

- A host that must carry knowledge from an earlier release: a migration of the session to `KNOWLEDGE_SESSION`.
- An owner whose erased session must leave nothing at all, its turn records and stubs included.

A change to this decision is a new record that supersedes this one; this one is not edited.
