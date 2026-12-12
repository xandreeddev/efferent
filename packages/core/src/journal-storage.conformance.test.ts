import { describe, expect, test } from "bun:test"
import { Array as Arr, Clock, Effect, Ref } from "effect"
import type { StoredEvent } from "./event.entity.js"
import { Owner, Seq, TurnNumber } from "./ids.entity.js"
import type { SessionId } from "./ids.entity.js"
import { JournalStorageError } from "./journal.entity.js"
import type { Journal } from "./journal.entity.js"
import { JOURNAL_FORMAT } from "./session.entity.js"
import { byCreation } from "./session.entity.functions.js"
import { journalStorageConformance } from "./journal-storage.conformance.js"
import type { JournalStorageSubject } from "./journal-storage.conformance.js"
import { JournalStorage } from "./journal-storage.port.js"

/*
 * Core ships no storage. Here the kit runs over a store written in the
 * test, which passes it, and over careless ones, to show that no check
 * passes on a store that keeps nothing and that each refusal is checked.
 * The kit runs over the stock storage plugin where that plugin lives.
 */

type Journals = ReadonlyMap<SessionId, Journal>
/** What a write decided: its answer, and the journals after it. */
type Decided<A> = readonly [Effect.Effect<A, JournalStorageError>, Journals]

const missing = (id: SessionId) => new JournalStorageError({ reason: "SessionMissing", message: `no session ${id}` })

/** A handle on journals kept in a ref: a store that keeps its promises. */
const handleOn = (journals: Ref.Ref<Journals>) => JournalStorage.of({
    create: (header) => Ref.modify(journals, (all): Decided<void> => all.has(header.id)
      ? [Effect.fail(new JournalStorageError({ reason: "SessionExists", message: `session ${header.id} exists` })), all]
      : [Effect.void, new Map([...all, [header.id, { header, events: [] }]])]).pipe(Effect.flatten),
    append: (id, expectedSeq, turn, event, options) => Effect.flatMap(Clock.currentTimeMillis, (at) => Ref.modify(journals, (all): Decided<StoredEvent> => {
      const journal = all.get(id)
      if (journal === undefined) return [Effect.fail(missing(id)), all]
      if (options?.before !== undefined && at >= options.before) return [Effect.fail(new JournalStorageError({ reason: "PastDeadline", message: `${at} is not before ${options.before}` })), all]
      if (journal.events.length !== expectedSeq) return [Effect.fail(new JournalStorageError({ reason: "SeqConflict", message: `the journal is at ${journal.events.length}, not ${expectedSeq}` })), all]
      const stored: StoredEvent = { seq: Seq.make(expectedSeq + 1), at, turn, ...event }
      return [Effect.succeed(stored), new Map([...all, [id, { header: journal.header, events: [...journal.events, stored] }]])]
    })).pipe(Effect.flatten),
    now: Clock.currentTimeMillis,
    read: (id, from) => Effect.flatMap(Ref.get(journals), (all) => {
      const journal = all.get(id)
      return journal === undefined ? Effect.fail(missing(id))
        : Effect.succeed({ header: journal.header, events: journal.events.filter((event) => from === undefined || event.seq >= from) })
    }),
    list: Effect.map(Ref.get(journals), (all) => Arr.sort(Array.from(all.values(), (journal) => journal.header), byCreation)),
    fork: (header) => Ref.modify(journals, (all): Decided<void> => {
      if (all.has(header.id)) return [Effect.fail(new JournalStorageError({ reason: "SessionExists", message: `session ${header.id} exists` })), all]
      const from = all.get(header.branch.of)
      if (from === undefined) return [Effect.fail(missing(header.branch.of)), all]
      if (header.branch.through > from.events.length) return [Effect.fail(new JournalStorageError({ reason: "SeqConflict", message: `the journal is at ${from.events.length}` })), all]
      return [Effect.void, new Map([...all, [header.id, { header, events: from.events.slice(0, header.branch.through) }]])]
    }).pipe(Effect.flatten),
})

/** A store that keeps its promises, in a map; its pair is two handles on one map. */
const honest: JournalStorageSubject = {
  open: Effect.map(Ref.make<Journals>(new Map()), handleOn),
  pair: Effect.map(Ref.make<Journals>(new Map()), (journals) => [handleOn(journals), handleOn(journals)] as const),
}

/** A store that accepts every write, stamps it as asked and keeps none of it. */
const forgetful: JournalStorageSubject = {
  open: Effect.succeed(JournalStorage.of({
    create: () => Effect.void,
    append: (_id, expectedSeq, turn, event) => Effect.succeed({ seq: Seq.make(expectedSeq + 1), at: 0, turn, ...event }),
    read: (id) => Effect.fail(missing(id)),
    list: Effect.succeed([]),
    fork: () => Effect.void,
    now: Effect.succeed(0),
  })),
}

/** A store that never refuses: a second create starts over, an append lands wherever, an unknown session reads as an empty one, a read ignores its place. */
const trusting: JournalStorageSubject = {
  open: Effect.map(Ref.make<Journals>(new Map()), (journals) => JournalStorage.of({
    create: (header) => Ref.update(journals, (all) => new Map([...all, [header.id, { header, events: [] }]])),
    append: (id, _expectedSeq, turn, event) => Ref.modify(journals, (all) => {
      const journal = all.get(id) ?? { header: { id, owner: Owner.make("nobody"), createdAt: 0, format: JOURNAL_FORMAT }, events: [] }
      const stored: StoredEvent = { seq: Seq.make(journal.events.length + 1), at: 0, turn, ...event }
      return [stored, new Map([...all, [id, { header: journal.header, events: [...journal.events, stored] }]])] as const
    }),
    read: (id) => Effect.map(Ref.get(journals), (all) => all.get(id) ?? { header: { id, owner: Owner.make("nobody"), createdAt: 0, format: JOURNAL_FORMAT }, events: [] }),
    list: Effect.map(Ref.get(journals), (all) => Arr.sort(Array.from(all.values(), (journal) => journal.header), byCreation)),
    fork: (header) => Ref.update(journals, (all) => new Map([...all, [header.id, { header, events: (all.get(header.branch.of)?.events ?? []).slice(0, header.branch.through) }]])),
    now: Effect.succeed(0),
  })),
}

/** A store that stores an append whatever time it is asked to be stored before. */
const lateAppending: JournalStorageSubject = {
  open: Effect.map(honest.open, (storage) => JournalStorage.of({
    ...storage,
    append: (id, expectedSeq, turn, event) => storage.append(id, expectedSeq, turn, event),
  })),
}

/** A store whose now is another clock than the one its appends are stamped with: an hour ahead of them. */
const otherClock: JournalStorageSubject = {
  open: Effect.map(honest.open, (storage) => JournalStorage.of({
    ...storage,
    now: Effect.map(Clock.currentTimeMillis, (millis) => millis + 3_600_000),
  })),
}

/** A store that makes a branch as a copy whose events carry the time of the copy, not the time each was stored. */
const restampingBranch: JournalStorageSubject = {
  open: Effect.map(honest.open, (storage) => JournalStorage.of({
    ...storage,
    read: (id, from) => Effect.map(storage.read(id, from), (journal) => journal.header.branch === undefined ? journal : { ...journal, events: journal.events.map((event) => ({ ...event, at: 0 })) }),
  })),
}

/** A store that copies the whole journal into a branch, wherever it was cut. */
const overcopying: JournalStorageSubject = {
  open: Effect.map(honest.open, (storage) => JournalStorage.of({
    ...storage,
    fork: (header) => Effect.flatMap(storage.read(header.branch.of), (from) => storage.fork({ ...header, branch: { ...header.branch, through: Seq.make(Math.min(from.events.length, Math.max(header.branch.through, from.events.length))) } })),
  })),
}

/** A store that keeps a branch's header without saying where it was cut. */
const branchless: JournalStorageSubject = {
  open: Effect.map(honest.open, (storage) => JournalStorage.of({
    ...storage,
    read: (id, from) => Effect.map(storage.read(id, from), (journal) => {
      const { branch: _branch, ...rest } = journal.header
      return { ...journal, header: rest }
    }),
  })),
}

/** A store that writes a branch's header before it looks at the cut: a branch cut past the end is refused and left half made. */
const halfBranch: JournalStorageSubject = {
  open: Effect.map(honest.open, (storage) => JournalStorage.of({
    ...storage,
    fork: (header) => Effect.flatMap(storage.read(header.branch.of), (from) => header.branch.through > from.events.length
      ? Effect.andThen(storage.create(header), Effect.fail(new JournalStorageError({ reason: "SeqConflict", message: "past the end" })))
      : storage.fork(header)),
  })),
}

/** A store that stamps every event with the first turn, whatever turn it was appended in. */
const unturned: JournalStorageSubject = {
  open: Effect.map(honest.open, (storage) => JournalStorage.of({
    ...storage,
    append: (id, expectedSeq, _turn, event, options) => storage.append(id, expectedSeq, TurnNumber.make(1), event, options),
  })),
}

/** A store that stamps every event with the same place. */
const unnumbering: JournalStorageSubject = {
  open: Effect.map(honest.open, (storage) => JournalStorage.of({
    ...storage,
    append: (id, expectedSeq, turn, event, options) => Effect.map(storage.append(id, expectedSeq, turn, event, options), (stored) => ({ ...stored, seq: Seq.make(1) })),
  })),
}

/** A store with a column for the id and one for the owner, and no other: a header reads back without its parent. */
const headless: JournalStorageSubject = {
  open: Effect.map(honest.open, (storage) => JournalStorage.of({
    ...storage,
    read: (id, from) => Effect.map(storage.read(id, from), (journal) => ({ header: { id: journal.header.id, owner: journal.header.owner, createdAt: journal.header.createdAt, format: JOURNAL_FORMAT }, events: journal.events })),
  })),
}

/** A store that writes its own format on every header, whatever it was given. */
const reformatting: JournalStorageSubject = {
  open: Effect.map(honest.open, (storage) => JournalStorage.of({
    ...storage,
    read: (id, from) => Effect.map(storage.read(id, from), (journal) => ({ header: { ...journal.header, format: journal.header.format + 1 }, events: journal.events })),
  })),
}

/** A store that restamps the time a session was created at with a time of its own, the same for all. */
const redated: JournalStorageSubject = {
  open: Effect.map(honest.open, (storage) => JournalStorage.of({
    ...storage,
    create: (header) => storage.create({ ...header, createdAt: 5 }),
  })),
}

/** A store that lists its sessions in the order they were created in, whatever their headers say. */
const insertionOrdered: JournalStorageSubject = {
  open: Effect.map(Ref.make<ReadonlyArray<SessionId>>([]), (order) => {
    const journals = Effect.runSync(Ref.make<Journals>(new Map()))
    const storage = handleOn(journals)
    return JournalStorage.of({
      ...storage,
      create: (header) => Effect.tap(storage.create(header), () => Ref.update(order, (ids) => [...ids, header.id])),
      list: Effect.flatMap(Ref.get(order), (ids) => Effect.map(Ref.get(journals), (all) => ids.flatMap((id) => { const journal = all.get(id); return journal === undefined ? [] : [journal.header] }))),
    })
  }),
}

/** A store that lists only the sessions something was appended to. */
const listingWritten: JournalStorageSubject = {
  open: Effect.map(honest.open, (storage) => JournalStorage.of({
    ...storage,
    list: Effect.flatMap(storage.list, (headers) => Effect.map(
      Effect.forEach(headers, (header) => Effect.map(storage.read(header.id), (journal) => journal.events.length > 0 ? [header] : []), { concurrency: 1 }),
      (kept) => kept.flat(),
    )),
  })),
}

/** A store whose handles each keep their events in memory: a second handle finds the headers of the first, and none of its events. */
const forgetsOnReopen: JournalStorageSubject = {
  open: honest.open,
  pair: Effect.map(Ref.make<Journals>(new Map()), (shared) => {
    const handle = () => {
      const own = Effect.runSync(Ref.make<Journals>(new Map()))
      const mine = handleOn(own)
      return JournalStorage.of({
        ...mine,
        create: (header) => Effect.andThen(handleOn(shared).create(header), Effect.ignore(mine.create(header), { log: "Debug", message: "created through the other handle" })),
        read: (id, from) => Effect.catchTag(mine.read(id, from), "JournalStorageError", () => handleOn(shared).read(id, from)),
        append: (id, expectedSeq, turn, event, options) => Effect.flatMap(
          Effect.ignore(Effect.flatMap(handleOn(shared).read(id), (journal) => mine.create(journal.header)), { log: "Debug", message: "known to this handle already" }),
          () => mine.append(id, expectedSeq, turn, event, options),
        ),
        list: handleOn(shared).list,
      })
    }
    return [handle(), handle()] as const
  }),
}

/** The ids of the checks that fail; a failure that names another check than the one it came from is told apart. */
const failedChecks = (subject: JournalStorageSubject) => Effect.runPromise(Effect.forEach(journalStorageConformance(subject), (check) =>
  Effect.result(check.run).pipe(Effect.map((result) => result._tag === "Failure" ? [result.failure.check === check.id ? check.id : `${check.id} reported as ${result.failure.check}`] : [])))).then((failed) => failed.flat().toSorted())

const everyCheck = ["append", "clock", "conflict", "create", "deadline", "fork", "list", "missing", "read-from"]

describe("the storage kit", () => {
  test("a store that truncates its answer without returning the last place fails read-from", async () => {
    expect(await failedChecks({
      open: Effect.map(honest.open, (store) => JournalStorage.of({
        ...store,
        read: (id, from, options) => Effect.map(store.read(id, from), (journal) => ({ ...journal, events: journal.events.slice(0, options?.limit) })),
      })),
    })).toEqual(["read-from"])
  })

  test("its checks have the ids its doc comment lists, in that order", () => {
    expect(journalStorageConformance(honest).map((check) => check.id)).toEqual(["create", "append", "conflict", "read-from", "missing", "list", "fork", "clock", "deadline", "reopens"])
    // A store with no medium beside its handle gives no pair, and is not asked what a second handle reads.
    expect(journalStorageConformance({ open: honest.open }).map((check) => check.id)).toEqual(["create", "append", "conflict", "read-from", "missing", "list", "fork", "clock", "deadline"])
  })

  test("a store that stores an append past the time it was asked to be stored before fails the check of a deadline", async () => {
    expect(await failedChecks(lateAppending)).toEqual(["deadline"])
  })

  test("a store whose now is another clock than its appends' fails the check of the clock, and of a deadline read by it", async () => {
    expect(await failedChecks(otherClock)).toEqual(["clock", "deadline"])
  })

  test("a store that keeps its promises passes every check", async () => {
    expect(await failedChecks(honest)).toEqual([])
  })

  test("a store that keeps nothing fails every check", async () => {
    expect(await failedChecks(forgetful)).toEqual(everyCheck)
  })

  test("a store that never refuses fails every check of a refusal or a place, a branch's among them", async () => {
    expect(await failedChecks(trusting)).toEqual(["conflict", "create", "deadline", "fork", "list", "missing", "read-from"])
  })

  test("a store that loses a header's parent, or rewrites its format, fails the checks of a creation and of a branch", async () => {
    expect(await failedChecks(headless)).toEqual(["create", "fork"])
    expect(await failedChecks(reformatting)).toEqual(["create", "fork"])
  })

  test("a store that restamps a header's creation time fails the checks of a creation, of the list and of a branch", async () => {
    expect(await failedChecks(redated)).toEqual(["create", "fork", "list"])
  })

  test("a store that lists in the order of creation calls, or lists only what was written to, fails the check of the list (and the first, which lists no branch, the check of a branch)", async () => {
    expect(await failedChecks(insertionOrdered)).toEqual(["fork", "list"])
    expect(await failedChecks(listingWritten)).toEqual(["list"])
  })

  test("a store whose second handle does not read what the first wrote fails the check of a reopening", async () => {
    expect(await failedChecks(forgetsOnReopen)).toEqual(["reopens"])
  })

  test("a store that does not stamp the next place fails the checks of an append and of a branch, which goes on from its cut", async () => {
    expect(await failedChecks(unnumbering)).toEqual(["append", "fork"])
  })

  test("a store whose branch restamps the events it copies, copies past the cut, forgets where it was cut, or is left half made by a refusal fails the check of a branch", async () => {
    expect(await failedChecks(restampingBranch)).toEqual(["fork"])
    expect(await failedChecks(overcopying)).toEqual(["fork"])
    expect(await failedChecks(branchless)).toEqual(["fork"])
    expect(await failedChecks(halfBranch)).toEqual(["fork"])
  })

  test("a store that stamps every event with the first turn fails the check of an append", async () => {
    expect(await failedChecks(unturned)).toEqual(["append"])
  })
})
