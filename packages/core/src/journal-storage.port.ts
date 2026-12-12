import { Context } from "effect"
import type { Effect } from "effect"
import type { StoredDraft, StoredEvent } from "./event.entity.js"
import type { Seq, SessionId, TurnNumber } from "./ids.entity.js"
import type { Journal, JournalStorageError } from "./journal.entity.js"
import type { Branch, SessionHeader } from "./session.entity.js"

/**
 * How an append is to be stored: `before`, a time by the store's clock (`now`) it must be stored before, or not at
 * all (ADR 0044): the deadline of the claim of the turn it is a record of.
 *
 * @public
 */
export interface AppendOptions {
  readonly before?: number
}

/**
 * Optional read optimizations. A store can always return the complete suffix.
 * A bounded page carries the journal's last sequence at that read, including
 * records past the page. A revision identifies an immutable prefix by source
 * identity and version. Change either before a record can be rewritten or an
 * id reused, across all handles. Omit it when that guarantee is unavailable.
 * These fields are transient and never stored in the journal.
 *
 * @public
 */
export interface JournalRead extends Journal {
  readonly last?: Seq
  readonly revision?: { readonly source: object; readonly version: number }
}

/**
 * Where journals are kept: a header and its events per session, in order.
 * The store sees every event as an envelope and never decodes its data. Every
 * refusal is a `JournalStorageError`: a session created twice (`SessionExists`),
 * one never created (`SessionMissing`), an append that expected another
 * journal than the stored one (`SeqConflict`), which writes nothing, a
 * stored value that is not a journal's (`Unreadable`), and a branch cut past
 * the end of the journal it is cut from (`SeqConflict`). `now` is the clock
 * its appends are stamped with.
 * `journalStorageConformance` is the contract as runnable checks.
 *
 * A store's error means the write did not happen: a store never reports a
 * failure for a write it kept, or may still keep. A store must bound its
 * own calls, atomically: a call that runs out of time has not committed and
 * will not (a database's statement and lock timeouts set inside the write's
 * own transaction, say). Whoever calls a store waits for its answer and
 * never gives up on a call that may still commit (the session plugin does
 * not). A store in memory, in a browser's storage or in a SQLite file
 * answers in one step and needs no bound; a store whose medium can stop
 * answering (a remote database) bounds each call itself, and one that
 * cannot (`directoryJournal`'s writes on a local disk) holds its callers
 * for as long as the medium does. One exception is known: a medium that
 * took the bytes and then failed to flush them (`directoryJournal`'s
 * append, whose line reached the file before its sync failed) reports a
 * failure for a write a later read may find. A caller treats a failed
 * write's place as unknown and reads the journal before its next write,
 * as the session plugin does.
 */
export class JournalStorage extends Context.Service<JournalStorage, {
  /** Store a new session's header; refuses an id that already has one. */
  readonly create: (header: SessionHeader) => Effect.Effect<void, JournalStorageError>
  /**
   * Append an event of turn `turn` after `expectedSeq`, the place of the last stored event (0 for none): stamp it
   * with the next place, the turn and the time, and return it as stored. With `before` (ADR 0044), only while the time
   * it would be stamped with is before it, decided in the same step as the store: at or past it, the append is refused
   * (`PastDeadline`) and stores nothing.
   */
  readonly append: (id: SessionId, expectedSeq: Seq, turn: TurnNumber, event: StoredDraft, options?: AppendOptions) => Effect.Effect<StoredEvent, JournalStorageError>
  /** From the given place inclusive. A positive integer limit requests a page, checkpoint asks for a revision. */
  readonly read: (id: SessionId, from?: Seq, options?: { readonly limit?: number; readonly checkpoint?: boolean }) => Effect.Effect<JournalRead, JournalStorageError>
  /**
   * The header of every session the store holds, in the order of `byCreation`: by `createdAt`, then by id. The
   * order is a function of the headers alone, so a store keeps no index of its own, and a host finds its
   * sessions here.
   */
  readonly list: Effect.Effect<ReadonlyArray<SessionHeader>, JournalStorageError>
  /**
   * Store a branch (ADR 0016): a new session, `header`, whose journal starts as the events of `header.branch.of` up
   * to `header.branch.through`, each as it was stored (its place, turn, time and envelope). In one step: a store
   * that fails part way leaves no session under `header.id`, and the session it copies from is unchanged. Refuses
   * an id that already has a header (`SessionExists`), a session to copy from that does not exist
   * (`SessionMissing`), and a cut past its last event (`SeqConflict`). Nothing is announced: a store has no events
   * to publish.
   */
  readonly fork: (header: SessionHeader & { readonly branch: Branch }) => Effect.Effect<void, JournalStorageError>
  /**
   * The store's clock, in milliseconds since the epoch: the clock `append` stamps a record's `at` with (ADR 0043). A
   * reader that compares a stored `at` with the time now reads it here, never from a clock of its own: a store with
   * many writers (a database) reads its own, which every writer shares; a store one process writes reads Effect's
   * `Clock`.
   */
  readonly now: Effect.Effect<number, JournalStorageError>
}>()("@xandreed/core/JournalStorage") {}
