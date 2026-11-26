import { Array as Arr, Clock, Effect, Layer, Ref } from "effect"
import { byCreation, JournalStorage, JournalStorageError, Seq } from "@xandreed/core"
import type { Journal, SessionId, StoredEvent } from "@xandreed/core"

type Journals = ReadonlyMap<SessionId, Journal>
/** What a write decided: its answer, and the journals after it. */
type Decided<A> = readonly [Effect.Effect<A, JournalStorageError>, Journals]

const missing = (id: SessionId) => new JournalStorageError({ reason: "SessionMissing", message: `no session ${id}` })
const pastDeadline = (at: number, before: number) => new JournalStorageError({ reason: "PastDeadline", message: `an append at ${at} was to be stored before ${before}` })

/**
 * Journals kept in the process: the journals of one agent, gone with the
 * layer's scope. It keeps envelopes and knows nothing else. An append
 * copies the journal it adds to, so its cost grows with the journal: a
 * store for tests, lessons and short-lived agents.
 *
 * @public
 */
export const inProcessJournal = (): Layer.Layer<JournalStorage> => Layer.effect(JournalStorage, Effect.gen(function* () {
  const journals = yield* Ref.make<Journals>(new Map())
  return JournalStorage.of({
    create: (header) => Ref.modify(journals, (all): Decided<void> => all.has(header.id)
      ? [Effect.fail(new JournalStorageError({ reason: "SessionExists", message: `session ${header.id} exists` })), all]
      : [Effect.void, new Map([...all, [header.id, { header, events: [] }]])]).pipe(Effect.flatten),
    append: (id, expectedSeq, turn, event, options) => Effect.flatMap(Clock.currentTimeMillis, (at) => Ref.modify(journals, (all): Decided<StoredEvent> => {
      const journal = all.get(id)
      if (journal === undefined) return [Effect.fail(missing(id)), all]
      if (options?.before !== undefined && at >= options.before) return [Effect.fail(pastDeadline(at, options.before)), all]
      if (journal.events.length !== expectedSeq) {
        return [Effect.fail(new JournalStorageError({ reason: "SeqConflict", message: `the journal is at ${journal.events.length}, not ${expectedSeq}` })), all]
      }
      const stored: StoredEvent = { seq: Seq.make(expectedSeq + 1), at, turn, ...event }
      return [Effect.succeed(stored), new Map([...all, [id, { header: journal.header, events: [...journal.events, stored] }]])]
    })).pipe(Effect.flatten),
    read: (id, from) => Effect.flatMap(Ref.get(journals), (all) => {
      const journal = all.get(id)
      return journal === undefined ? Effect.fail(missing(id))
        : Effect.succeed(from === undefined ? journal : { header: journal.header, events: journal.events.filter((event) => event.seq >= from) })
    }),
    list: Effect.map(Ref.get(journals), (all) => Arr.sort(Array.from(all.values(), (journal) => journal.header), byCreation)),
    // A branch: the events it is cut from, as they were stored, under a new header, in one change of the map.
    fork: (header) => Ref.modify(journals, (all): Decided<void> => {
      if (all.has(header.id)) return [Effect.fail(new JournalStorageError({ reason: "SessionExists", message: `session ${header.id} exists` })), all]
      const from = all.get(header.branch.of)
      if (from === undefined) return [Effect.fail(missing(header.branch.of)), all]
      if (header.branch.through > from.events.length) {
        return [Effect.fail(new JournalStorageError({ reason: "SeqConflict", message: `the journal is at ${from.events.length}, not ${header.branch.through}` })), all]
      }
      return [Effect.void, new Map([...all, [header.id, { header, events: from.events.slice(0, header.branch.through) }]])]
    }).pipe(Effect.flatten),
    // The clock its appends are stamped with: Effect's, the one process's that holds the store (ADR 0043).
    now: Clock.currentTimeMillis,
  })
}))
