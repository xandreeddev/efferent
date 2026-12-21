import { Effect, Schema } from "effect"
import type { Context, Scope } from "effect"
import { JOURNAL_FORMAT, Owner, Seq, SessionId, stored, storedEvent, TurnNumber, userMessage } from "@xandreed/core"
import type { ConformanceCheck, ConformanceFailure, JournalStorage, SessionHeader, StoredEvent } from "@xandreed/core"
import { expect, refuses, show, unexpected } from "../conformance.entity.functions.js"
import type { JournalErasure } from "./erasure.port.js"

type StorageShape = Context.Service.Shape<typeof JournalStorage>
type ErasureShape = Context.Service.Shape<typeof JournalErasure>

/**
 * A store as the kit opens it: its `JournalStorage` and its `JournalErasure` over one fresh, empty store per check,
 * released with its scope.
 *
 * @public
 */
export interface JournalErasureSubject {
  readonly open: Effect.Effect<{ readonly storage: StorageShape; readonly erasure: ErasureShape }, never, Scope.Scope>
}

const noted = storedEvent("kit", "erasure-noted", { data: Schema.Json, skippable: true, tags: ["kit.erasure"] })
const stub = storedEvent("kit", "erasure-stub", { data: Schema.Json, skippable: true, tags: ["kit.erasure"] })
const turn = TurnNumber.make(1)
const headerOf = (id: string, createdAt = 1): SessionHeader => ({ id: SessionId.make(id), owner: Owner.make("kit"), createdAt, format: JOURNAL_FORMAT })

/** A session of three events: a note, the person's words, a note; what each check erases or redacts. */
const filled = (storage: StorageShape, id: string) => Effect.gen(function* () {
  const header = headerOf(id)
  yield* storage.create(header)
  yield* storage.append(header.id, Seq.make(0), turn, stored(noted, { n: 1 }))
  yield* storage.append(header.id, Seq.make(1), turn, userMessage("the secret words of the person"))
  yield* storage.append(header.id, Seq.make(2), turn, stored(noted, { n: 3 }))
  return header.id
})

const names = (events: ReadonlyArray<StoredEvent>) => events.map((event) => `${event.seq}:${event.name}`)

/** An event a redaction was made from, as the store gave it; one the journal of three always holds. */
const at = (events: ReadonlyArray<StoredEvent>, place: number): StoredEvent => events[place - 1] ?? neverStored

/** An event no store holds, for a redaction refused before it is compared. */
const neverStored: StoredEvent = { seq: Seq.make(1), at: 0, turn, ...stored(noted, { n: 0 }) }

const sameRevision = (
  left: { readonly revision?: { readonly source: unknown; readonly version: number } },
  right: { readonly revision?: { readonly source: unknown; readonly version: number } },
): boolean =>
  left.revision !== undefined
  && right.revision !== undefined
  && left.revision.source === right.revision.source
  && left.revision.version === right.revision.version

const checks: ReadonlyArray<readonly [string, string, (subject: { readonly storage: StorageShape; readonly erasure: ErasureShape }) => Effect.Effect<void, ConformanceFailure>]> = [
  ["erase", "an erased session is gone from read and list, and the others are as they were", ({ storage, erasure }) => Effect.gen(function* () {
    const erased = yield* filled(storage, "kit-erased")
    const kept = yield* filled(storage, "kit-kept")
    const before = yield* storage.read(kept)
    const answered = yield* erasure.erase(erased)
    yield* expect("erase", answered, "the erase of a session the store holds gave false")
    yield* refuses("erase", "a read of the erased session", storage.read(erased), (error) => error._tag === "JournalStorageError" && error.reason === "SessionMissing")
    const listed = (yield* storage.list).map((header) => header.id)
    yield* expect("erase", show(listed) === show([kept]), `after the erase, the store lists ${show(listed)}, not only ${show([kept])}`)
    const after = yield* storage.read(kept)
    yield* expect("erase", show(after) === show(before), `the session not erased changed: ${show(before)} became ${show(after)}`)
  }).pipe(unexpected("erase"))],
  ["erase-missing", "the erase of a session the store does not hold gives false, and changes nothing", ({ storage, erasure }) => Effect.gen(function* () {
    const kept = yield* filled(storage, "kit-kept")
    const answered = yield* erasure.erase(SessionId.make("kit-never"))
    yield* expect("erase-missing", !answered, "the erase of a session never created gave true")
    const listed = (yield* storage.list).map((header) => header.id)
    yield* expect("erase-missing", show(listed) === show([kept]), `after the erase of a session never created, the store lists ${show(listed)}`)
  }).pipe(unexpected("erase-missing"))],
  ["erase-again", "a session created under an erased id starts again, with none of the erased events", ({ storage, erasure }) => Effect.gen(function* () {
    const id = yield* filled(storage, "kit-again")
    const before = yield* storage.read(id, undefined, { checkpoint: true })
    yield* erasure.erase(id)
    yield* storage.create(headerOf("kit-again", 2))
    const read = yield* storage.read(id, undefined, { checkpoint: true })
    yield* expect("erase-again", read.events.length === 0 && read.header.createdAt === 2, `the session created again reads ${show(read)}`)
    yield* expect("erase-again", !sameRevision(before, read), "the session created again kept the checkpoint revision of the erased session")
    const appended = yield* storage.append(id, Seq.make(0), turn, stored(noted, { n: 1 }))
    yield* expect("erase-again", appended.seq === 1, `the first append to the session created again was stored at ${appended.seq}`)
  }).pipe(unexpected("erase-again"))],
  ["redact", "each redacted event is its draft at its place, with its turn and time; the others, and the next append, are as they were", ({ storage, erasure }) => Effect.gen(function* () {
    const id = yield* filled(storage, "kit-redacted")
    const before = yield* storage.read(id, undefined, { checkpoint: true })
    yield* erasure.redact(id, [
      { place: Seq.make(1), was: at(before.events, 1), draft: stored(noted, { n: "overwritten" }) },
      { place: Seq.make(2), was: at(before.events, 2), draft: stored(stub, { erased: true }) },
      { place: Seq.make(1), was: at(before.events, 1), draft: stored(noted, { n: "one, rewritten" }) },
    ])
    const after = yield* storage.read(id, undefined, { checkpoint: true })
    yield* expect("redact", show(names(after.events)) === show(["1:plugin.kit.erasure-noted", "2:plugin.kit.erasure-stub", "3:plugin.kit.erasure-noted"]), `after a redaction of places 1 and 2 the journal reads ${show(names(after.events))}`)
    const [one, two, three] = after.events
    const [oneBefore, twoBefore, threeBefore] = before.events
    yield* expect("redact", show(three) === show(threeBefore), "an event that was not redacted changed")
    yield* expect("redact", one !== undefined && oneBefore !== undefined && one.at === oneBefore.at && show(one.data) === show({ n: "one, rewritten" }),
      `the event at place 1 reads ${show(one)}: not its own draft at its place and time`)
    yield* expect("redact", two !== undefined && twoBefore !== undefined && two.turn === twoBefore.turn && two.at === twoBefore.at && show(two.data) === show({ erased: true }) && two.message === undefined,
      `the redacted event reads ${show(two)}: not the stub at the event's place, turn and time`)
    yield* expect("redact", !show(after).includes("secret"), "the journal still holds the words of the redacted event")
    yield* expect("redact", show(after.header) === show(before.header), "the header changed")
    yield* expect("redact", !sameRevision(before, after), "a redacted journal kept the checkpoint revision it had before the redaction")
    const appended = yield* storage.append(id, Seq.make(3), turn, stored(noted, { n: 4 }))
    yield* expect("redact", appended.seq === 4, `the append after the redaction was stored at ${appended.seq}`)
  }).pipe(unexpected("redact"))],
  ["redact-whole", "a redaction of a place the journal does not hold is refused, and changes nothing", ({ storage, erasure }) => Effect.gen(function* () {
    const id = yield* filled(storage, "kit-whole")
    const before = yield* storage.read(id)
    const erased = stored(stub, { erased: true })
    const two = at(before.events, 2)
    yield* refuses("redact-whole", "a redaction of places 2 and 9 of a journal of three",
      erasure.redact(id, [{ place: Seq.make(2), was: two, draft: erased }, { place: Seq.make(9), was: { ...two, seq: Seq.make(9) }, draft: erased }]),
      (error) => error._tag === "JournalStorageError" && error.reason === "SeqConflict")
    const after = yield* storage.read(id)
    yield* expect("redact-whole", show(after) === show(before), "a refused redaction changed the journal")
  }).pipe(unexpected("redact-whole"))],
  ["redact-changed", "a redaction made from an event another redaction changed since is refused whole, and changes nothing", ({ storage, erasure }) => Effect.gen(function* () {
    const id = yield* filled(storage, "kit-changed")
    const read = yield* storage.read(id)
    // Another writer takes the person's words out after this redaction read them.
    yield* erasure.redact(id, [{ place: Seq.make(2), was: at(read.events, 2), draft: stored(stub, { erased: true }) }])
    const between = yield* storage.read(id)
    yield* refuses("redact-changed", "a redaction of places 1 and 2 made from the journal before the other",
      erasure.redact(id, [
        { place: Seq.make(1), was: at(read.events, 1), draft: stored(noted, { n: "one, rewritten" }) },
        { place: Seq.make(2), was: at(read.events, 2), draft: stored(noted, { words: "the secret words of the person" }) },
      ]),
      (error) => error._tag === "JournalStorageError" && error.reason === "SeqConflict")
    const after = yield* storage.read(id)
    yield* expect("redact-changed", show(after) === show(between), `a redaction made from a changed event changed the journal: ${show(names(after.events))}`)
  }).pipe(unexpected("redact-changed"))],
  ["redact-missing", "a redaction of a session the store does not hold is refused", ({ erasure }) =>
    refuses("redact-missing", "a redaction of a session never created", erasure.redact(SessionId.make("kit-never"), [{ place: Seq.make(1), was: neverStored, draft: stored(stub, { erased: true }) }]),
      (error) => error._tag === "JournalStorageError" && error.reason === "SessionMissing")],
]

/**
 * The `JournalErasure` contract as checks (ADR 0046), each on a fresh, empty store: an erased session is gone from
 * `read` and `list`, and the others are as they were (`erase`); the erase of a session the store does not hold gives
 * false and changes nothing (`erase-missing`); a session created under an erased id starts again, empty
 * (`erase-again`); each redacted event is its own draft at its place, with its turn and time, the words it held
 * gone, the other events, the header and the next append as they were (`redact`); a redaction of a place the journal does not
 * hold is `SeqConflict`, and changes nothing (`redact-whole`); one made from an event another redaction changed since
 * is `SeqConflict` too, and changes nothing (`redact-changed`, ADR 0048); one of a session the store does not hold is
 * `SessionMissing` (`redact-missing`).
 *
 * @public
 */
export const journalErasureConformance = (subject: JournalErasureSubject): ReadonlyArray<ConformanceCheck> =>
  checks.map(([id, name, run]) => ({ id, name, run: Effect.scoped(Effect.flatMap(subject.open, run)) }))
