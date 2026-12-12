# ADR 0052: Consistent reads for journals and passages

- **Status:** proposed, 12 December 2026
- **Applies to:** `@xandreed/core`, `@xandreed/sdk` and `@xandreed/sdk/node`
- **Amends:** ADRs 0008, 0010, 0039, 0047 and 0048

## Context

A summary bounds the prompt. Replaying a long journal for every request still
requires decoding all the messages it replaced. A feed that fetches the whole
backlog before sending its first page also keeps that backlog for a slow client.
A shortcut through the journal must preserve format checks, mandatory records,
redaction and any filtering the host applies to the session.

A passage can change between ranking by meaning and ranking by words. An
ordinary replacement reuses the same source and positions without advancing
the erasure generation. Fusing those rankings can attribute a replacement's
score to text that has already gone.

## Decision

`JournalStorage.read(id, from, options)` keeps its inclusive start. Stores can
ignore either option. The header and events describe one read.

- With a positive integer `limit`, a store returning a page supplies `last`,
  the last sequence in the journal at that read, including events beyond the
  page. Without `last` it returns the entire suffix. A feed fixes its first
  catch-up boundary at this sequence and checks the owner on every page.
  A changed session header or a truncated continuation stops the feed.
- With `checkpoint: true`, a store may supply `revision`. Equal source
  identity and version for the same id guarantee that every earlier record
  is unchanged. Redaction, deletion and reuse of the id must invalidate this
  guarantee across handles. A store that cannot ensure it omits the revision.

The sessions layer remembers the validated phase, position and any deadline.
It calls `resumeSessionState(initial, events)` only for a verified prefix
or with `newSession` at the start. Summary memory remembers the place through which the last summary replaced
messages. It reads the summary itself and the tail again on each request.
Each layer keeps up to 128 entries. A miss or changed revision requires a
full replay. The optional `readFrom` belongs to the journal Effect so a host
that replaces it with a filtered view also discards its shortcut. There is
no new record or database format.

`PassageStore.hybrid` returns both ranked lists from one snapshot. The stock
in-memory store reads its state once. Postgres keeps the owner's shared
lock through both reads in one transaction. A failed embedding still
allows a search by words alone. For queued jobs, `indexPassages` can read
the document through an Effect after obtaining the owner's generation.

## Consequences

Existing journal implementations can keep replaying and opt into each
optimization separately. The append-only SQLite adapter uses a connection's
data version, so even an unrelated external commit can require a replay.
The append-only in-process store can reuse its prefix through appends.
Erasable stores conservatively omit the revision. The feed bounds memory
for stores supporting pages. Other stores still materialize the suffix.

Custom passage stores must implement `hybrid`. Calling two independent
readers in sequence can still race a replacement. Run the passage store
kit and exercise concurrent replacement and erasure against the actual store.
The host remains responsible for reading fresh document text on retries.
