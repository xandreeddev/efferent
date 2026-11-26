import { Context } from "effect"
import type { Effect } from "effect"
import type { JournalStorageError, SessionId } from "@xandreed/core"
import type { Redaction } from "./erasure.entity.js"

/**
 * What a store gives, beside `JournalStorage`, to erase what it keeps (ADR 0046): a person's right to erasure. A
 * journal only grows; this is the one way anything stored leaves it.
 *
 * - `erase(id)`: the session's header and every event of it are removed, and it gives true; false when the store has
 *   no session under `id`, and nothing changes. A session created under the id afterwards starts again.
 * - `redact(id, changes)`: each event at a change's place is replaced by its draft (its name, data, tags, skip flag
 *   and message), at the same place, with the same turn and time; every other event, the header and the places stay
 *   as they were, so an append, a pointer or a feed's cursor is what it was. Whole or nothing: a place the journal
 *   does not hold is `SeqConflict`, and a session not there `SessionMissing`, with nothing changed. Of two changes
 *   of one place, the last is kept.
 *
 * Nothing is announced: what listeners heard was heard. `journalErasureConformance` is the contract as runnable checks.
 *
 * @public
 */
export class JournalErasure extends Context.Service<JournalErasure, {
  readonly erase: (id: SessionId) => Effect.Effect<boolean, JournalStorageError>
  readonly redact: (id: SessionId, changes: ReadonlyArray<Redaction>) => Effect.Effect<void, JournalStorageError>
}>()("@xandreed/sdk/JournalErasure") {}
