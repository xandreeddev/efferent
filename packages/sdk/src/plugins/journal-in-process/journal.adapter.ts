import { Array as Arr, Clock, Context, Effect, Layer, Option, Ref } from "effect"
import { byCreation, JournalStorage, JournalStorageError, Seq } from "@xandreed/core"
import type { Journal, SessionId, StoredEvent } from "@xandreed/core"
import { draftsByPlace, redactedEvent, refusedChanged, refusedPlaces } from "../../contracts/erasure/erasure.entity.functions.js"
import { JournalErasure } from "../../contracts/erasure/erasure.port.js"
import { SESSION_PAGE_LIMIT } from "../../contracts/session-index/session-index.entity.js"
import { childrenPageOf, ownedPageOf, pageLimitOf } from "../../contracts/session-index/session-index.entity.functions.js"
import { SessionIndex } from "../../contracts/session-index/session-index.port.js"

type Journals = ReadonlyMap<SessionId, Journal>
/** What a write decided: its answer, and the journals after it. */
type Decided<A> = readonly [Effect.Effect<A, JournalStorageError>, Journals]

const missing = (id: SessionId) => new JournalStorageError({ reason: "SessionMissing", message: `no session ${id}` })
const pastDeadline = (at: number, before: number) => new JournalStorageError({ reason: "PastDeadline", message: `an append at ${at} was to be stored before ${before}` })

/** The storage over a map of journals in a `Ref`: every write one change of it. */
const storageOver = (journals: Ref.Ref<Journals>, source?: object) => JournalStorage.of({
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
  read: (id, from, options) => Effect.flatMap(Ref.get(journals), (all) => {
    const journal = all.get(id)
    if (journal === undefined) return Effect.fail(missing(id))
    if (from === undefined && options === undefined) return Effect.succeed(journal)
    const start = Math.max(0, (from ?? 1) - 1)
    const limit = options?.limit
    const bounded = limit !== undefined && Number.isSafeInteger(limit) && limit > 0
    return Effect.succeed({
      header: journal.header,
      events: journal.events.slice(start, bounded ? start + limit : undefined),
      ...(bounded ? { last: Seq.make(journal.events.length) } : {}),
      ...(source !== undefined && options?.checkpoint ? { revision: { source, version: 0 } } : {}),
    })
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

/** The erasure over the same map: a session removed, or events replaced at their places, each in one change of it. */
const erasureOver = (journals: Ref.Ref<Journals>) => JournalErasure.of({
  erase: (id) => Ref.modify(journals, (all): readonly [boolean, Journals] => all.has(id)
    ? [true, new Map([...all].filter(([key]) => key !== id))]
    : [false, all]),
  redact: (id, changes) => Ref.modify(journals, (all): Decided<void> => {
    const journal = all.get(id)
    if (journal === undefined) return [Effect.fail(missing(id)), all]
    const refused = Option.orElse(refusedPlaces(id, journal.events.length, changes), () =>
      refusedChanged(id, (place) => Option.fromNullishOr(journal.events[place - 1]), changes))
    return Option.match(refused, {
      onSome: (refused): Decided<void> => [Effect.fail(refused), all],
      onNone: (): Decided<void> => {
        const drafts = draftsByPlace(changes)
        const events = journal.events.map((event) => Option.match(Option.fromNullishOr(drafts.get(event.seq)), { onNone: () => event, onSome: (draft) => redactedEvent(event, draft) }))
        return [Effect.void, new Map([...all, [id, { header: journal.header, events }]])]
      },
    })
  }).pipe(Effect.flatten),
})

/** An owner's sessions or a parent's direct children over the same map, a page at a time (ADRs 0049 and 0051). */
const indexOver = (journals: Ref.Ref<Journals>) => SessionIndex.of({
  owned: (owner, request = {}) => Option.match(pageLimitOf(request), {
    onNone: () => Effect.die(new Error(`a page of sessions holds a whole number of 1 to ${SESSION_PAGE_LIMIT} sessions, not ${String(request.limit)}`)),
    onSome: (limit) => Effect.map(Ref.get(journals), (all) => ownedPageOf(Array.from(all.values(), (journal) => journal.header), owner, request, limit)),
  }),
  children: (parent, request = {}) => Option.match(pageLimitOf(request), {
    onNone: () => Effect.die(new Error(`a page of sessions holds a whole number of 1 to ${SESSION_PAGE_LIMIT} sessions, not ${String(request.limit)}`)),
    onSome: (limit) => Effect.map(Ref.get(journals), (all) => childrenPageOf(Array.from(all.values(), (journal) => journal.header), parent, request, limit)),
  }),
})

/**
 * Journals kept in the process: the journals of one agent, gone with the
 * layer's scope. It keeps envelopes and knows nothing else. An append
 * copies the journal it adds to, so its cost grows with the journal: a
 * store for tests, lessons and short-lived agents.
 *
 * @public
 */
export const inProcessJournal = (): Layer.Layer<JournalStorage> => Layer.effect(JournalStorage, Effect.map(Ref.make<Journals>(new Map()), (journals) => storageOver(journals, {})))

/**
 * Journals kept in the process, as `inProcessJournal` keeps them, that can also be erased (ADR 0046): its
 * `JournalErasure` removes a session from the same map, or replaces events at their places, each in one change of it.
 * A store of many owners, it lists one owner's sessions too: its `SessionIndex` (ADR 0049) pages them out of the same
 * map.
 *
 * @public
 */
export const erasableInProcessJournal = (): Layer.Layer<JournalStorage | JournalErasure | SessionIndex> => Layer.effectContext(Effect.map(Ref.make<Journals>(new Map()), (journals) =>
  Context.make(JournalStorage, storageOver(journals)).pipe(Context.add(JournalErasure, erasureOver(journals)), Context.add(SessionIndex, indexOver(journals)))))
