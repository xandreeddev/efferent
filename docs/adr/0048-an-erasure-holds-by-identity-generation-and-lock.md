# ADR 0048: An erasure holds by identity, generation and lock

- **Status:** accepted, 26 November 2026
- **Applies to:** `@xandreed/core` (new: `RESERVED_OWNER_PREFIX`, `isReservedOwner`, `branchable`, the
  `SessionRefused` reason `Unbranchable`, `Origin`, `Branch.origins`; changed: `branchHeaderOf`), `@xandreed/sdk`
  (new: `KNOWLEDGE_SESSION`, `OwnerId`, `OWNER_LIMIT`, `ownerIdOf`, `ownerKeyOf`, `OwnerRefused`, `SourceFrom`,
  `plugin.knowledge.tombstone` (`knowledgeTombstoneEvent`, `KnowledgeTombstoneData`, `TombstonedTurn`,
  `ConversationKey`, `conversationKeyOf`), `Erasures`, `Lineage`, `ownLineage`, `originOf`, `tombstoned`,
  `tombstoneOf`, `wholeTombstoneOf`, `unfinishedOf`, `storedKnowledgeOf`, `finishErasures`, `contextHeld`,
  `erasureOfAll`, `Knowledge.withheld`, `NOT_CURATED.call`, `.stale`, `.tombstoned`, `.otherOwner`, `Generation`,
  `unitVector`, `VectorSpaces.generation`, `PassageStore.generation`, the refusal reason `erased` of `VectorsRefused`
  and `PassagesRefused`, the erasure kit's check `redact-changed`; changed: `knowledgeSession`, the owned knowledge
  functions, `curate`, `eraseKnowledgeOf`, `eraseSources`, `erasureOf`, `knowledgeOf`, `Redaction` (`was`),
  `JournalErasure.redact` (a compare and set), `VectorSpaces.space`, `PassageStore` (an `OwnerId` for every owner),
  `Knowledge.erased`, `KnowledgeErasedData`), `@xandreed/sdk/node` (`postgresVectors` and `postgresPassages` keep a
  `generations` table, at `POSTGRES_INDEX_LAYOUT` 3)
- **Edited in place** on 26 November 2026, before release, after a second and a third review: the tombstone, the
  generation of a curation, the owner check of `curate`, the generation row's lock, owners keyed by their hash, unit
  vectors; then a branch's recorded origins, a tombstone that decides at once, the redaction as a compare and set,
  failures in the kernel's words, conversations kept by a key, and the vectors' length in the generation row, at
  layout 3. Nothing of it had shipped.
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

A second review of the fixes found more:

- Inside a host's REPEATABLE READ transaction a put of an index ran as a savepoint, read the generation from the
  host's snapshot, and kept what a drop committed since then had taken out; the advisory lock did not help, since
  the read was the snapshot's.
- A curation of turn 2, shown turn 1 as context, paused while turn 1 was erased, stored its reply, whose dropped
  items or failure could quote turn 1. An erased turn curated again under a new source id (a queue, a retry) was kept
  again, and a branch's copy of it, under another session id, was kept as context.
- Passages took core's `Owner`, which may hold a surrogate alone, and Postgres kept an erased owner's name in its
  generation row; an erased owner's knowledge kept failed turns' reasons; the recall layer kept the last message's
  words and vector after an erasure.
- A schema of the first layout opened, then failed at the missing `generations` table; advisory locks of every
  application shared one 32-bit hash; pgvector's cosine overflowed on numbers like 1e20.

A third review found erased words that could still come back:

- A branch of a branch traced its copied turns by walking the sessions between: erasing the middle one from the store
  broke the chain, and a copy of an erased turn was curated again.
- A tombstone could be stored while its redaction failed (a store's failure, a listener's after the append), and
  every fold went on reading what it erased: recall sent it, and a later curation kept it again.
- A cancel closed an erasure's turn while its body went on; a later erasure ran, and the first one's redaction, made
  from the journal before, wrote a record the later one had erased back as it was.
- A failure stored the curator's words, which could quote an earlier turn an erasure then took out.
- `curate` told the conversation's owner before it waited for the knowledge's turn, and `curateAgain` never did: a
  conversation erased meanwhile still had its turn kept.
- At REPEATABLE READ, a put read the length of the vectors from its snapshot, and kept a second length beside one
  another connection put since. A tombstone kept the conversations' ids, which a host may make of a person's address.

## Decision

- **A plugin's sessions are its own, and a trusted host's.** Every owner under `RESERVED_OWNER_PREFIX` (`plugin.`)
  is a plugin's (`isReservedOwner`). Such a session is not branched: `Sessions.fork` refuses it, `SessionRefused` with
  the reason `Unbranchable` (`branchable`), so no copy outlives what the plugin does to the session. No feed serves
  one: the feed's owner check (`ownedBy`) refuses a reserved owner whatever a host names. A `plugin.*` session under a
  person's root (a task's) recalls that person's knowledge: it is a trusted host session, and a host never runs one on
  behalf of another person.
- **The shared knowledge session is the one at its own id**, `KNOWLEDGE_SESSION` (`plugin.knowledge`), read and
  created under it through `JournalStorage.create`, never looked for in a list. `knowledgeSession` needs
  `JournalStorage`; `knowledgeJournal` reads the id through `Sessions`.
- **An owner is an `OwnerId`**: not blank, at most `OWNER_LIMIT` (200) code units, well-formed Unicode, and never a
  reserved owner (`ownerIdOf` says why one is none). Every owned knowledge function and every `PassageStore` call
  takes one. What a store keeps per owner is keyed by `ownerKeyOf`, the SHA-256 of the owner's UTF-8 bytes in
  hexadecimal: the owner's session id is `OWNED_KNOWLEDGE_PREFIX` and that hash, always one length, safe as a file's
  name, and no two owners share it; Postgres keys an owner's passages, locks and generation by it, and the store in
  memory its generations, so no store keeps an owner's name. Every read of a knowledge session checks that the store
  gave the session asked for, owned by `KNOWLEDGE_OWNER`, and dies otherwise.
- **A conversation's owner is its root's, and its chain holds no other person.** `conversationOwner` fails with
  `OwnerRefused` (`Mixed`) when a session of the chain is owned by someone other than the root's owner and is no
  plugin's (a task's, `plugin.tasks`, is), and (`NotAnOwner`) when the root's owner is no `OwnerId`. The owned
  wrappers then recall nothing for the request and log why. The rule is read where knowledge is read, not enforced
  where sessions are made: the sessions kit and the learn track make helpers under another owner, which own no
  knowledge.
- **Erasing an owner leaves their session as stubs.** `eraseKnowledgeOf(owner)` redacts, in a turn of the owner's
  knowledge session waited for as a curation's are, every record that is not core's own into
  `plugin.knowledge.erased` (`erasureOfAll`), the stub at each source's own record naming that source, every other
  stub none, so the erasure stores each source once (`erasureOf` names its sources so too), and leaves every failed
  turn's reason as `erased`, since a failure's words are a curation's. The session and its places stay, with no word
  of what it held: a curation asked before finds its source gone and stores nothing (`NOT_CURATED.erased`), and no
  erased source's id is given again, so nothing curated before the erasure is taken for something said after it.
  `JournalErasure.erase` stays for a host's conversations.
- **A branch names its origins.** `branchHeaderOf` records, beside the session a branch is cut from, every session
  before it and the place each was cut (`Branch.origins`, nearest first). A branch's copied records keep their
  places, so where a turn was first said is read from the branch alone (`originOf` over its `Lineage`), whatever
  became of the sessions between; a cut past what the branch copied holds every turn it did copy. A header written
  before `origins` names one session: the sessions before it are read from that one's header, as far as the store
  holds them.
- **Every erasure leaves a tombstone, which decides at once.** `eraseSources` and `eraseKnowledgeOf` append
  `plugin.knowledge.tombstone` (skippable, tagged `memory`) before they redact, in the same turn: the turns they take
  out, each named where it was first said and by its conversation's key (`conversationKeyOf`: the SHA-256 of the
  knowledge session's id and the conversation's, so no conversation's id is kept), whether one source was no turn
  (`unplaced`), the sources (`sources`), the kept sources whose context it takes out (`contexts`), and whether it
  erases everything before it (`whole`). Every fold reads it at once (`knowledgeOf`): what its sources said and what
  was made of it, and the contexts it names, are left out as the redaction would take them out, and the ids of
  records still stored are kept from new ones (`Knowledge.withheld`); `storedKnowledgeOf` is the journal as stored,
  for an erasure to redact from. A redaction that fails after its tombstone exposes nothing: the next erasure, or
  `finishErasures`, redacts what the tombstones decided and the records do not show yet (`unfinishedOf`). The fold
  counts the tombstones (`Knowledge.erasures.generation`).
- **A redaction is a compare and set.** Each change names the record it was made from (`Redaction.was`), and a
  store makes it only while the record at that place is still that one (its name, data and message), whole or
  nothing: otherwise `SeqConflict`, nothing changed, which the erasure kit checks (`redact-changed`). An erasure then
  reads the journal again and makes its changes anew, so a redaction made from a journal another erasure changed
  since writes nothing back. An erasure whose turn a cancel closed is refused here, whatever its turn allows.
- **A curation stores nothing if an erasure came after it read the knowledge.** `curate` and `curateAgain` read the
  source and the generation from the journal the prompt is made from, and each turn that stores checks both again: a
  source gone stores nothing (`NOT_CURATED.erased`); a generation that moved stores nothing either, not even the
  failure (`NOT_CURATED.stale`), since what the curator was shown, and so its reply, its dropped items and its failure,
  may hold erased words. The source stays pending; `curateAgain` takes it up over the knowledge as the erasure left it.
- **A failure is stored in the kernel's words.** `plugin.knowledge.failed` holds `NOT_CURATED.call`, `.reply` or
  `.review`, never a curator's or a model's words; the host is answered with the curator's own, which are not stored.
  An erasure that takes a source's context out leaves a failure of it stored in other words with `NOT_CURATED.call`.
- **An erased turn is never curated again, nor kept as context.** `curate` stores no source whose turn traces to a
  tombstone, whatever its session or source id (`tombstoned`, `NOT_CURATED.tombstoned`), and stores a new source
  without its context when its own lineage holds a tombstoned turn not after it, or when it has no turn and anything
  was erased (`contextHeld`). An erasure of a source takes with it every other source that is, or copies, the same
  turn (`ErasedSources.sources` names them), and rewrites without its context every kept source whose lineage holds
  an erased turn not after it, whatever their places.
- **An owner's knowledge keeps only its owner's turns.** Into a session of `ownedKnowledgeId`, `curate` stores no
  source whose conversation's owner (`conversationOwner`) is someone else, or cannot be told (a chain of two people,
  a conversation the store no longer holds): `NOT_CURATED.otherOwner`, whoever asks, a trusted host passing the
  owner's session id included. The owner is told in the turn that stores, by `curate` and `curateAgain` alike, so a
  conversation erased while a curation waited is seen. A source that names no conversation is the host's to vouch for.
- **What a store of an index keeps for a name has a generation** (`Generation`, 0 before the first erasure).
  `VectorSpaces.generation(name)` and `PassageStore.generation(owner)` read it; `VectorSpaces.space(name, at)` and
  `PassageStore.put(…, at)` carry the one their writer read, and a put whose generation moved is refused with the
  reason `erased`, keeping nothing. A drop and an erasure count one more in the step that removes. A writer reads the
  generation before it reads what it embeds from (`withOwnedKnowledgeByMeaning` before the owner's journal,
  `indexPassages` before the document's text is embedded), and an erasure of an owner redacts the journal before it
  drops the space: a put made from what an erasure took out is always refused. A request whose put is refused so
  recalls nothing. The recall layer keeps the last message's vector by the message's hash, never its words, for the
  generation it was asked under: kept under an earlier one, it is dropped at the layer's next request and never used,
  and a vector whose embedding ends after the generation moved is not kept.
- **In Postgres, the generation row's lock decides.** A put of a space of `VectorSpaces`, or of passages, locks the
  name's row of `generations` in its own transaction (`SELECT … FOR UPDATE`, or, with no row, an insert of it at 0)
  and checks the generation it carries against it, never against a read of a snapshot; puts write nothing to the row.
  The put's transaction is READ COMMITTED, or a savepoint of the host's: at READ COMMITTED the row read is the latest;
  at REPEATABLE READ or above a drop committed since the host's snapshot fails the statement, which is refused as
  `erased`. The row holds the length of the vectors too, by model (`dims`): the first put after an erasure sets it,
  under the row's lock, and every put checks it there, so two lengths are never kept, whatever the isolation. An
  owner's vectors of a model keep their length until none of that model is left (a source put again too). A drop or
  an erasure counts one more generation first, forgetting the lengths, so it waits for a put that holds the row, then
  deletes. Every advisory lock is taken in the index's own namespace (`INDEX_LOCK_NAMESPACE` and a hash of the
  name): a put, a drop and an erasure take the name's exclusively; a search takes it shared, reads the length and
  scores the rows in one transaction.
- **An index schema is at layout 3** (`POSTGRES_INDEX_LAYOUT`): `generations` with the lengths, owners keyed by
  their hash. A schema of layout 1 or 2 is refused (`IndexOpenFailed`, `Format`), never migrated.
- **An entity goes with the last memory about it**, whichever erasure took that memory: an erasure counts the
  sources earlier erasures named among its own when it decides which entities no kept memory is about.
- **A vector holds what a 32-bit float holds, and its cosine is always finite.** A number past it is no vector
  (`notAVector`), refused by every store. `cosine` divides each vector by its largest number before it squares;
  Postgres keeps each vector at length 1 (`unitVector`), and normalises the one searched, so pgvector never squares
  a number like 1e20.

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
- **Relying on the advisory lock and a read of the generation.** Inside a host's REPEATABLE READ transaction the read
  is the snapshot's, which the lock does not move.
- **Locking the generation row by rewriting it** (`ON CONFLICT DO UPDATE` that keeps the value). Every put then
  changes the row, and at REPEATABLE READ an ordinary put of another connection fails the host's next put as erased.
- **Naming erased turns in the stubs.** A stub is at the erased source's place; a turn copied, curated again or read
  again has none. One tombstone per erasure names them once, where they were first said.
- **Refusing a source that names no conversation** from an owner's knowledge. A host keeps an owner's notes and
  documents there too; it vouches for them as it does for the session id it passes.
- **Walking a branch's parents for its lineage.** A session between that the store no longer holds ends the walk; the
  branch records what it was cut from as it is cut.
- **Trusting the redaction to run after its tombstone.** A store or a listener can fail between them; the fold reads
  the tombstone instead, and the redaction is finished later.
- **Refusing a cancelled erasure's writes alone.** The session's turn refuses them once its own work lands; a store's
  compare and set refuses them whatever the turn does.

## Consequences

- Knowledge an earlier release kept in the shared knowledge session (a session under a minted id) is no longer
  found: `knowledgeSession` makes a new session at `KNOWLEDGE_SESSION`. A host carries its records over itself.
- An owner's erased session stays in the store with its stubs, turn records and tombstones: no word of what it held,
  but its records' times and turn numbers, how many records there were, the ids of its sources and, in the
  tombstones, a key of each conversation its turns were said in (never the conversation's id) and their turn
  numbers. That is the cost of never curating an erased turn again.
- An erasure whose redaction failed is finished by the next erasure or `finishErasures`; until then the store holds
  the words, which nothing reads. An erasure asked again of sources its tombstone already names finishes it, and
  answers none among `sources`; `eraseOwnedKnowledge` and `eraseOwnedSources` that failed before they dropped the
  space are asked again.
- A source whose conversation was erased from the store is never curated again (`NOT_CURATED.otherOwner`).
- A host whose sources carry no `from` loses every later source's context at the first erasure of its knowledge.
- A curation that overlaps any erasure of its knowledge stores nothing, and its source waits for `curateAgain`: one
  more model call for each source in flight when an erasure lands.
- In Postgres at REPEATABLE READ, a host's put into a space or an owner's passages that another connection put into
  for the first time since the host's snapshot, or put the first vector of a model into after an erasure, is refused
  as `erased` though nothing was: the row written then cannot be told from a drop's. The host retries in a new
  transaction. The layer's own `VectorStore` can be refused so too.
- A branch whose header an earlier release wrote, cut from one the store no longer holds, traces its turns no further
  than the missing one.
- A plugin's session cannot be branched, the memory session of facts and a task's included.
- A host that wants a helper to recall its caller's knowledge makes the helper's session under the caller's owner.

## What would reopen this

- A host that must carry knowledge from an earlier release: a migration of the session to `KNOWLEDGE_SESSION`.
- An owner whose erased session must leave nothing at all, its turn records and stubs included.

A change to this decision is a new record that supersedes this one; this one is not edited.
