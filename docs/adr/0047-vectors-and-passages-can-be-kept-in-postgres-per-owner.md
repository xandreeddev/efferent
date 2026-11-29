# ADR 0047: Vectors and passages can be kept in Postgres, per owner

- **Status:** accepted, 26 November 2026
- **Applies to:** `@xandreed/sdk` (new: `VectorSpaces`, `SpaceName`, `vectorSpacesConformance`,
  `VectorSpacesSubject`, `inMemoryVectorSpaces`; `contracts/passages`: `PassageStore`, `PassageSource`,
  `PassageText`, `PASSAGE_LIMIT`, `PassageEntry`, `FoundPassage`, `PassageSearch`, `PassagesRefused`,
  `PassagesUnavailable`, `passagesOf`, `PassageSplit`, `indexPassages`, `findPassages`, `FoundPassages`,
  `FusedPassage`, `passageStoreConformance`, `PassageStoreSubject`; `inMemoryPassages`), `@xandreed/sdk/node` (new:
  `postgresVectors`, `postgresPassages`, `PostgresIndexOptions`, `PostgresVectorsOptions`, `IndexOpenFailed`, `POSTGRES_VECTORS_STORE`,
  `POSTGRES_PASSAGES_STORE`, `POSTGRES_INDEX_LAYOUT`), CI's Postgres service
- **Takes up:** ADR 0021's "a store, Postgres with pgvector" and its "What would reopen this" (vectors of removed
  items that must be deleted), ADR 0036's "document retrieval and its Postgres store" (returned as a kernel
  contract), ADR 0046's owner and erasure
- **Leaves as they are:** `VectorStore` and its kit (ADR 0021), recall's lists and weights (ADRs 0023 and 0025)
- **Amended:** 26 November 2026 by ADR 0048: a space and an owner's passages count their erasures as a generation,
  which a put carries and is refused by once it moved; in Postgres a put locks the generation row and checks it
  there, a drop and an erasure count first, then delete, a put, a drop and an erasure take one advisory lock per
  space or owner in the index's own namespace, a search reads its length and scores under it shared, each schema
  keeps a `generations` table, with the vectors' lengths, at layout 3, passages are keyed by the owner's hash and take
  an `OwnerId`, an owner's vectors of a model keep their length until none of that model is left, and vectors are kept
  at length 1; a number past a 32-bit float is no vector; a drop or an erasure inside a host's transaction above READ
  COMMITTED is refused (`ErasureRefused`).
- **Skill:** `kernel-architecture` loads this record before an architectural change

## Context

ADR 0021 drew `VectorStore` and shipped one in memory, and said a database's would come. A host on Postgres (ADR 0038)
has nowhere to keep vectors that outlive a process, and a store in memory is filled again by every process that starts,
at the embedder's price. Two more needs came with owners (ADR 0046):

- **Vectors per owner.** A vector is keyed by the embedder's model and the text (`meaningKey`), so two people who said
  the same sentence share one vector in one store. Recall keeps a search to the owner's keys (`among`), so neither is
  found by the other; but the owner's sentences are in the keys, and erasing an owner must remove them, which a store
  with no delete and keys shared between owners cannot do.
- **Passages.** A host that keeps long documents a person brought (attachments, pages) wants them found by meaning and
  by words, kept per owner, and erased by the document. The kernel's knowledge holds what a curator kept from a
  conversation, a sentence at a time; a document is not curated, and its text is not a memory.

## Decision

- **`VectorSpaces`**, a contract beside `VectorStore`: `space(name)` gives a `VectorStore` that holds only that space's
  vectors (its length is its own first vector's), and `drop(name)` removes every vector of the space, so it holds
  nothing, takes a vector of any length again, and leaves every other space as it was. A space's name is any text of
  one or more characters (`SpaceName`). `vectorSpacesConformance` runs every check of `vectorStoreConformance` in a
  space of its own, then `apart` (two spaces find, have and measure only their own) and `drop`.
  `inMemoryVectorSpaces()` is the stock one. `VectorStore` does not change: a host without owners keeps it, and a
  space is one.
- **`withOwnedKnowledgeByMeaning`** (ADR 0046) searches the space `ownedKnowledgeId(owner)` of the conversation's
  owner. Erasing an owner with its vectors drops it (`eraseOwnedKnowledge`). Erasing sources with them drops it too
  (`eraseOwnedSources`): vectors are an index of the journal (ADR 0021), so the next request embeds the owner's
  memories again (a call for each 32 of them), and no vector of an erased memory's text stays.
- **`postgresVectors({ schema?, space? })`** on the Node entry, in a folder and a boundaries layer of its own
  (`vectors-postgres/`): a `Layer<VectorSpaces | VectorStore, IndexOpenFailed, SqlClient>` over the host's client,
  read without its name transforms, as the journal is (ADR 0038). Its `VectorStore` is the space `space` (`default`
  unless named). Vectors are pgvector's `vector`, one row a key of a space, passed as text and never through a driver's
  type. A search is exact: the cosine of every candidate row (`among` given, only those), worked out by the database
  (`1 - <=>`, and 0 for a vector of zeros, which pgvector gives no cosine for); the rows at or above the score of the
  `limit`-th are read, and ordered by score and key in code, so ties are in code-unit order whatever the database's
  collation. No approximate index: it would find other rows than the kit's `among` and `limit` ask for. A put is one
  transaction at READ COMMITTED under an advisory lock of its space, so the first vector of a space sets its length
  once; a put refused keeps nothing.
- **`PassageStore`**, a contract of its own (`contracts/passages`): `put(owner, source, model, entries)` keeps a
  document's passages in order (places from 0), replacing every passage the source had, whole or nothing; each
  passage is a `PassageText` (1 to `PASSAGE_LIMIT`, 4,000, characters) with its vector, made by `model`. A store keeps
  the model beside each vector and compares vectors of one model only; an owner's vectors of one model are of one
  length. `nearest(owner, model, vector, { limit, sources? })` finds by cosine, best first, ties by source then
  place; `matching(owner, words, { limit, sources? })` finds the passages that hold any of the words, by the store's
  own score, those that hold more of the words first, and none that holds none; `sources(owner)` lists what an owner
  has; `erase(owner, source?)` removes one source's passages, or the owner's. No owner sees another's.
  `passageStoreConformance` holds what an in-memory store and Postgres's text search can both meet: which passages
  are found and which are not, never the exact order of a words' score; words of ASCII letters and digits, compared
  without case. The kernel holds no language: Postgres reads words with its `simple` configuration (no stemming, no
  stop words), and the store in memory splits on what is no letter, digit or mark, lower case.
- **The use cases**: `passagesOf(text, { size?, overlap? })`, pure, splits a text into passages of at most `size`
  characters (1,000), each from a word's start where it can, with `overlap` (100) characters of the one before, never
  half a character; `indexPassages(owner, source, text, options?)` splits, embeds them as passages (32 a call), and puts
  them in one step, so a failure leaves what the source had; `findPassages(owner, query, { limit?, pool?, sources? })`
  embeds the query, takes `pool` (50) by meaning and `pool` by words, and fuses them by rank (`1 / (10 + p)` each,
  ADR 0023's), the first `limit` (8). An embedder that fails skips the list by meaning and says why (`skipped`), as
  ADR 0025's recall does. There is no memory wrapper and no tool: a host's own tool or program sends what it found.
- **`inMemoryPassages()`** and, on the Node entry, **`postgresPassages({ schema? })`** (`Layer<PassageStore,
  IndexOpenFailed, SqlClient>`, the same folder): rows of an owner, a source, a place, the text, the model and the
  vector, with the text's `tsvector` (`simple`) kept beside it; a words' search is one `OR` of the words, ranked by
  `ts_rank`; a put replaces the source's rows in one transaction.
- **Their schemas are their own** (`efferent_vectors` and `efferent_passages` unless the host names another), each with
  a `store` row (`POSTGRES_VECTORS_STORE`, `POSTGRES_PASSAGES_STORE`, `POSTGRES_INDEX_LAYOUT`) checked as the layer is
  built, under an advisory lock, as the journal's is: a schema of another store or layout, or with other tables and no
  row, is refused (`IndexOpenFailed`, `Format`), left as it was. The journal's schema is never theirs: the journal
  refuses a schema that holds tables it did not make, and these refuse its row.
- **The extension is the database's.** As the layer is built it runs `CREATE EXTENSION IF NOT EXISTS vector` under a
  database-wide advisory lock, before its own schema is made, and reads the schema pgvector lives in, which every type
  and operator it writes is qualified with. A role that may not create it gets `IndexOpenFailed`, `Unavailable`, with
  the server's words: a database admin creates it once.
- **Not a store beside the journal.** A space is an index of a journal (ADR 0021). Passages are an index of documents
  the host keeps, as a workspace is the world the agent acts on (ADR 0017) and media are bytes kept for the model (ADR
  0034): no part of the agent rebuilds its state from them, and a host makes them again from its documents.
- **CI's Postgres service is pgvector's image** (Postgres 17 with the extension), pinned by its digest, for the
  journal's tests as for these, under the one `EFFERENT_TEST_POSTGRES_URL`.

## Rejected

- **A space as a parameter of `VectorStore`'s methods.** Every store a host wrote would have to learn it, and a call
  that forgot it would read the shared space.
- **An owner's prefix in each key.** A key is the model and the text, within `KEY_LIMIT`; a prefix would cut it, and
  vectors shipped ahead under `meaningKey` would no longer be found.
- **Removing an erased memory's keys from the owner's space.** The keys are the model and the text, and the eraser
  would need every model that ever embedded them. Dropping the space costs a re-embedding of one owner's memories.
- **An approximate index (HNSW, IVFFlat).** Its results are not the kit's; it can come as an option, measured, with a
  kit check that allows it.
- **Passages as knowledge sources.** A curator would be asked to read a document whole, every memory would rest on a
  quote of it, and a search by words would go through recall's choices for a conversation.
- **A words' score the kit pins.** BM25 in memory and `ts_rank` order alike in the cases the kit holds and differently
  in others.

## Consequences

- A host on Postgres keeps its conversations (ADR 0038), its people's knowledge (ADR 0046), their vectors and their
  documents' passages in one database, each in its own schema, erasable by owner and by source.
- A search scans every row of the space or owner it is asked of. That is the price of exact results; an owner's
  memories and documents are thousands of rows, not millions.
- The first request after an owner's vectors were dropped embeds that owner's memories again.
- CI's Postgres is 17 where it was 16.

## What would reopen this

- An owner with so many passages or memories that an exact scan is too slow: an approximate index, measured.
- A language whose words Postgres's `simple` configuration does not split (a script written without spaces).
- A store of vectors whose rows must say which owner they are, beside the space.

A change to this decision is a new record that supersedes this one; this one is not edited.
