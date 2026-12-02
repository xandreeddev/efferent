# ADR 0048: An erasure holds by identity, generation and lock

- **Status:** accepted, 26 November 2026
- **Applies to:** `@xandreed/core` (new: `RESERVED_OWNER_PREFIX`, `isReservedOwner`, `branchable`, the
  `SessionRefused` reason `Unbranchable`), `@xandreed/sdk` (new: `KNOWLEDGE_SESSION`, `OwnerId`, `OWNER_LIMIT`,
  `ownerIdOf`, `ownerKeyOf`, `OwnerRefused`, `SourceFrom`, `plugin.knowledge.tombstone` (`knowledgeTombstoneEvent`,
  `KnowledgeTombstoneData`, `TombstonedTurn`, `ConversationKey`, `conversationKeyOf`), `Erasures`, `tombstoneOf`,
  `conversationTombstoneOf`, `wholeTombstoneOf`, `visibleRecords`, `finishErasures`, `eraseConversation`,
  `eraseOwnedConversation`, `ErasedSources.reset`, `Knowledge.withheld`, `NOT_CURATED.call`, `.stale`,
  `.tombstoned`, `.otherOwner`, `ErasureRefused`, `Generation`, `unitVector`, `VectorSpaces.generation`,
  `PassageStore.generation`, the refusal reason `erased` of `VectorsRefused` and `PassagesRefused`, the erasure kit's
  check `redact-changed`; changed: `knowledgeSession`, the owned knowledge functions, `curate`, `eraseKnowledgeOf`,
  `eraseSources`, `erasureOf`, `knowledgeOf`, `keptFrom`, `Redaction` (`was`), `JournalErasure` (a compare and set,
  `ErasureRefused`), `VectorSpaces.space` and `.drop`, `PassageStore` (an `OwnerId` for every owner, `ErasureRefused`
  from `erase`), `Knowledge.erased`, `KnowledgeErasedData`, `withOwnedKnowledgeByMeaning` and
  `withKnowledgeByMeaning`), `@xandreed/sdk/node` (`postgresVectors` and `postgresPassages` keep a `generations`
  table, at `POSTGRES_INDEX_LAYOUT` 3; their erasures and `erasablePostgresJournal`'s refuse a snapshot)
- **Edited in place** on 26 November 2026, before release, after a second, a third and a fourth review: the tombstone,
  the generation of a curation, the owner check of `curate`, the generation row's lock, owners keyed by their hash,
  unit vectors; then a tombstone that decides at once, the redaction as a compare and set, failures in the kernel's
  words, conversations kept by a key, and the vectors' length in the generation row, at layout 3; then the fourth
  review's: erasure by three explicit units with no lineage of branches (the branch's recorded origins of the third
  round are gone), later turns reset rather than kept with their context stripped, every reader through the
  tombstones, erasures refused in a snapshot, and recall that reads again. Nothing of it had shipped.
- **Amends:** ADR 0046 (how the shared and the owned knowledge sessions are found, what erasing an owner leaves, what
  an erasure takes from the later turns of a conversation), ADR 0047 (spaces and passages count their erasures, and
  refuse one in a snapshot), and ADRs 0022 and 0023 (the knowledge session is the one at its own id, no longer the
  first of `KNOWLEDGE_OWNER`)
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
  again.
- Passages took core's `Owner`, which may hold a surrogate alone, and Postgres kept an erased owner's name in its
  generation row; an erased owner's knowledge kept failed turns' reasons; the recall layer kept the last message's
  words and vector after an erasure.
- A schema of the first layout opened, then failed at the missing `generations` table; advisory locks of every
  application shared one 32-bit hash; pgvector's cosine overflowed on numbers like 1e20.

A third review found erased words that could still come back:

- A tombstone could be stored while its redaction failed (a store's failure, a listener's after the append), and
  every fold went on reading what it erased: recall sent it, and a later curation kept it again.
- A cancel closed an erasure's turn while its body went on; a later erasure ran, and the first one's redaction, made
  from the journal before, wrote a record the later one had erased back as it was.
- A failure stored the curator's words, which could quote an earlier turn an erasure then took out.
- `curate` told the conversation's owner before it waited for the knowledge's turn, and `curateAgain` never did: a
  conversation erased meanwhile still had its turn kept.
- At REPEATABLE READ, a put read the length of the vectors from its snapshot, and kept a second length beside one
  another connection put since. A tombstone kept the conversations' ids, which a host may make of a person's address.

A fourth review found that each fix of a branch's lineage opened another hole (a branch of a branch losing the first
conversation, a deleted branch losing where a source was first said), and that what an erasure left was still read:

- A later turn's curation, made with the erased turn in its context, kept what it made of it: a curator that copied a
  name found only in turn 1 into a name of the user kept it after turn 1 was erased, with the context stripped.
- `keptFrom`, the curation shown on the learn track's Graph tab and a failure's reason read the records as stored,
  so a tombstone whose redaction had not run yet hid nothing there.
- In a host's REPEATABLE READ transaction, a drop or an erasure committed its generation while its delete could not
  see a row another connection had just put: the row survived, and a search returned its text. A redaction of more
  than 65,535 places failed every time, in one statement. A request paused while it embedded answered from the
  knowledge it had read before an erasure.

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
- **An erasure has three units, and no lineage: the owner, the conversation, the source.** `eraseKnowledgeOf(owner)`
  takes everything the owner's knowledge holds; `eraseConversation(session, conversation)` (with the owner's vectors,
  `eraseOwnedConversation(owner, conversation)`, which makes the owner's session to hold the tombstone when it has
  none yet) takes every source of a conversation and every turn of it, whenever it comes; `eraseSources(session,
  sources)` takes sources, and with each the other sources of its turn (the turn kept twice, under two ids). A
  conversation is named by its session's id, and a branch is a conversation of its own (ADR 0016): the turns it
  copied are its own turns, and erasing a turn or a conversation in the one it was cut from does not reach it. A host
  erases each conversation it wants gone; erasing the owner takes them all. A source that names no conversation is
  erased alone. Core's sessions keep no lineage of branches for this.
- **Erasing the owner leaves their session as stubs.** `eraseKnowledgeOf(owner)` redacts, in a turn of the owner's
  knowledge session waited for as a curation's are, every record before its tombstone that is not core's own into
  `plugin.knowledge.erased`, the stub at each source's own record naming that source, every other stub none, so an
  erasure stores each source once. The session and its places stay, with no word of what it held: a curation asked
  before finds its source gone and stores nothing (`NOT_CURATED.erased`), no erased source's id is given again, and
  none of its turns is curated again. `JournalErasure.erase` stays for a host's conversations.
- **What was curated with an erased turn in view is curated again without it.** Erasing a source resets every later
  source of the same conversation (a higher turn, wherever it was stored): its context goes, everything its curation
  made goes (memories, entities, names, restatements, ends, what its checks dropped, its failures and its
  `plugin.knowledge.curated`), and it waits, pending, for `curateAgain`, which a host is told to run by
  `ErasedSources.reset`. Its curation is not kept with its context stripped: what the curator made of the context is
  in what it kept. What a reset source's curation stores after the tombstone stands.
- **Every erasure leaves a tombstone, which decides at once.** Each erasure appends `plugin.knowledge.tombstone`
  (skippable, tagged `memory`) before it redacts, in the same turn: the turns it takes out and the conversations it
  takes out whole, each conversation by its key (`conversationKeyOf`: the SHA-256 of the knowledge session's id and
  the conversation's, so no conversation's id is kept), the sources it erases, the sources it resets (`reset`), and
  whether it takes everything before it (`whole`). Every reader goes through it: `visibleRecords(journal)` leaves out
  every record the tombstones take out and each reset source's context, whatever the redaction has done, and
  `knowledgeOf`, `keptFrom` and the learn track's Graph tab read it; the fold of the journal as stored is not
  exported. The ids of records still stored are kept from new ones (`Knowledge.withheld`). A redaction that fails after
  its tombstone exposes nothing: the next erasure, or `finishErasures`, redacts what the tombstones decided and the
  records do not show yet (`erasureOf`). The fold counts the tombstones (`Knowledge.erasures.generation`).
- **A turn or a conversation a tombstone names is never curated again.** `curate` and `curateAgain` store no source of
  one, whatever its source id, and whenever a queued curation of it arrives (`NOT_CURATED.tombstoned`). A new source
  of a later turn of a conversation an erased turn of which came before is stored without the context the host gives,
  which the host read again from the conversation.
- **No failure keeps words.** `plugin.knowledge.failed` holds `NOT_CURATED.call`, `.reply` or `.review`, never a
  curator's or a model's words; the host is answered with the curator's own, which are not stored. Every erasure and
  `finishErasures` leave every failed turn's reason in the knowledge session as `erased`, and an erasure's own turn
  ends as on success whatever its body failed with (a waiting listener of the tombstone that fails quoting what it
  was told, a store's failure), its failure given to the caller after the turn, so no turn's end keeps erased words.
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
  drops the space: a put made from what an erasure took out is always refused. The recall layer keeps the last
  message's vector by the message's hash, never its words, for the epoch it was asked under, and never uses one kept
  under an earlier one.
- **Recall answers from no read an erasure came after.** A request by meaning reads its epoch (the space's
  generation, then the knowledge's, the count of its tombstones) with the knowledge, embeds, and reads the epoch again
  before it answers: if it moved, it reads the knowledge again, at most four times, then recalls nothing. A space
  dropped while it put is the same.
- **In Postgres, the generation row's lock decides.** A put of a space of `VectorSpaces`, or of passages, locks the
  name's row of `generations` in its own transaction (`SELECT … FOR UPDATE`, or, with no row, an insert of it at 0)
  and checks the generation it carries against it, never against a read of a snapshot; puts write nothing to the row.
  The put's transaction is READ COMMITTED, or a savepoint of the host's: at READ COMMITTED the row read is the latest;
  at REPEATABLE READ or above a drop committed since the host's snapshot fails the statement, which is refused as
  `erased`. The row holds the length of the vectors too, by model (`dims`): the first put after an erasure sets it,
  under the row's lock, and every put checks it there, so two lengths are never kept, whatever the isolation. A drop
  or an erasure counts one more generation first, forgetting the lengths, so it waits for a put that holds the row,
  then deletes. Every advisory lock is taken in the index's own namespace (`INDEX_LOCK_NAMESPACE` and a hash of the
  name): a put, a drop and an erasure take the name's exclusively; a search takes it shared, reads the length and
  scores the rows in one transaction.
- **A model's length goes with its last vector, in every store.** An owner's passages of a model keep one length
  until none of that model is left, by an erasure or by a put that replaced a source's: the store in memory measures
  its rows, and Postgres releases the model's length in the step that removed its last row (the passages kit's
  `dimension` holds both). A put inside a host's transaction above READ COMMITTED keeps the lengths it replaced, since
  its snapshot may not see another connection's rows: it refuses more, never keeps two.
- **An erasure refuses a snapshot.** In Postgres, `VectorSpaces.drop`, `PassageStore.erase` and `JournalErasure`'s
  `erase` and `redact` read `transaction_isolation` first: inside a host's transaction above READ COMMITTED each is
  refused, with nothing changed (`ErasureRefused`, `isolation`, in words), since its delete could not see a row another
  connection put since the snapshot. A redaction reads its places 10,000 at a time, under the limit of parameters one
  statement takes, in its one transaction. `JournalErasure`'s transactions are the journal's own (`ownTransaction`),
  under its `timeouts` (`SET LOCAL statement_timeout` and `lock_timeout`, ADR 0038): a session's row held past them
  fails the call as `Unavailable`, with nothing changed.
- **A stopped erasure fails with the stop.** An erasure's turn can be stopped (ADR 0041: a cancel, an expiry, the
  plugin closing) at any point of its body. Its caller's interruption cannot cut it short once begun, but a stop
  does: its own plugin interrupts the body, and another writer's stop is told at the body's next read of the turn
  (`openJournal`, a check-then-append that stores nothing, before each redaction and once after the body). The
  erasure then fails with the stop (`NoOpenTurn` with its `stop`, `stopOf`), never a defect, and never a success: the
  tombstone, stored first, already decides for every reader, each redaction is whole or nothing, and the next
  erasure or `finishErasures` carries out what the stopped one did not. A curation's turns fail the same way. The
  owned erasures drop the owner's space whatever came of the erasure, since a vector is kept under its sentence's
  text, and give the erasure's failure after the drop.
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
- **Refusing a stale search** as a stale put is refused. A search writes nothing; recall reads its epoch again.
- **Relying on the advisory lock and a read of the generation.** Inside a host's REPEATABLE READ transaction the read
  is the snapshot's, which the lock does not move.
- **Locking the generation row by rewriting it** (`ON CONFLICT DO UPDATE` that keeps the value). Every put then
  changes the row, and at REPEATABLE READ an ordinary put of another connection fails the host's next put as erased.
- **Naming erased turns in the stubs.** A stub is at the erased source's place; a turn curated again has none. One
  tombstone per erasure names them once.
- **Refusing a source that names no conversation** from an owner's knowledge. A host keeps an owner's notes and
  documents there too; it vouches for them as it does for the session id it passes.
- **Tracing a branch's turns to where they were first said**, by its parents or by origins recorded in its header.
  Each way lost the first conversation of some chain (a branch between erased, a branch of a branch, a header an
  earlier release wrote), and every fix was a new rule in core. A branch is a conversation of its own, which a host
  erases as it erases any.
- **Keeping a later turn's curation with its context stripped.** What the curator made of the context is in its
  memories, its names and its ends; only curating it again leaves none of it.
- **Trusting the redaction to run after its tombstone.** A store or a listener can fail between them; every reader
  reads the tombstone instead, and the redaction is finished later.
- **Refusing a cancelled erasure's writes alone.** The session's turn refuses them once its own work lands; a store's
  compare and set refuses them whatever the turn does.
- **Erasing at the host's isolation.** At REPEATABLE READ the generation commits and the delete misses a row put since
  the snapshot; refusing is the one answer that never leaves the row.

## Consequences

- Knowledge an earlier release kept in the shared knowledge session (a session under a minted id) is no longer
  found: `knowledgeSession` makes a new session at `KNOWLEDGE_SESSION`. A host carries its records over itself.
- An owner's erased session stays in the store with its stubs, turn records and tombstones: no word of what it held,
  but its records' times and turn numbers, how many records there were, the ids of its sources and, in the
  tombstones, a key of each conversation its turns were said in (never the conversation's id) and their turn
  numbers. That is the cost of never curating an erased turn again.
- An erasure whose redaction failed is finished by the next erasure or `finishErasures`; until then the store holds
  the words, which no reader shows. An erasure asked again of sources its tombstone already names finishes it, and
  answers none among `sources`; `eraseOwnedKnowledge`, `eraseOwnedSources` and `eraseOwnedConversation` drop the
  space whatever came of the erasure, so a host asks one again only when the drop itself failed.
- A stop of a curation's turn between two of its records leaves the records stored before it, without
  `plugin.knowledge.curated`: the source is not curated, and `curateAgain` keeps it over them.
- Erasing a turn costs a model call for each later turn of its conversation that was curated: they are curated again
  (`curateAgain` of each of `ErasedSources.reset`), and recall leaves them out until then.
- A host that branches a conversation and wants a turn gone from both erases it in both, or erases the branch
  whole. A curation of a branch's copied turn stores it again under the branch.
- A source that names no conversation is erased alone: no later source is reset for it, and a context that quotes it
  is the host's to vouch for.
- A source whose conversation was erased from the store is never curated again (`NOT_CURATED.otherOwner`).
- A curation that overlaps any erasure of its knowledge stores nothing, and its source waits for `curateAgain`: one
  more model call for each source in flight when an erasure lands.
- In Postgres at REPEATABLE READ, a host's put into a space or an owner's passages that another connection put into
  for the first time since the host's snapshot, or put the first vector of a model into after an erasure, is refused
  as `erased` though nothing was: the row written then cannot be told from a drop's. The host retries in a new
  transaction. The layer's own `VectorStore` can be refused so too. A host erases outside such a transaction, or in
  one at READ COMMITTED.
- A plugin's session cannot be branched, the memory session of facts and a task's included.
- A host that wants a helper to recall its caller's knowledge makes the helper's session under the caller's owner.

## What would reopen this

- A host that must carry knowledge from an earlier release: a migration of the session to `KNOWLEDGE_SESSION`.
- An owner whose erased session must leave nothing at all, its turn records and stubs included.
- A curation shown an erased memory of another conversation (by `shownFor`, not as context) whose reply echoes it:
  this record resets only the later turns of the same conversation.

A change to this decision is a new record that supersedes this one; this one is not edited.
