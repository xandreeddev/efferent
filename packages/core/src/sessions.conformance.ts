import { Array as Arr, Cause, Deferred, Duration, Effect, Exit, Fiber, Option, Predicate, Ref, Schema, Scope, Stream } from "effect"
import type { Context } from "effect"
import { expect, refuses, show, unexpected } from "./conformance.entity.functions.js"
import type { ConformanceCheck } from "./conformance.entity.js"
import { makeCore } from "./core.adapter.js"
import type { Core } from "./core.port.js"
import { dataOf, liveEvent, stored, storedEvent } from "./event.entity.functions.js"
import type { EventDefinition, KernelEvent, StoredDraft, StoredEvent } from "./event.entity.js"
import { Owner, Seq, SessionId, TurnNumber } from "./ids.entity.js"
import type { JournalStorageError } from "./journal.entity.js"
import type { JournalStorage } from "./journal-storage.port.js"
import { byCreation, stopOf } from "./session.entity.functions.js"
import { assistantMessage, userMessage } from "./conversation.entity.functions.js"
import { assistantMessageEvent, userMessageEvent } from "./conversation.entity.js"
import { NotAdmitted, SessionRefused } from "./session.entity.js"
import type { Admission, Admit, SessionClaim, Sessions } from "./sessions.port.js"
import { turnEnded, turnStarted } from "./vocabulary.entity.functions.js"
import { listenerFailedEvent, turnEndedEvent, turnStartedEvent } from "./vocabulary.entity.js"
import type { TurnOutcome } from "./vocabulary.entity.js"
import type { TurnStop } from "./session.entity.js"

type CoreShape = Context.Service.Shape<typeof Core>
type SessionsShape = Context.Service.Shape<typeof Sessions>
type JournalStorageShape = Context.Service.Shape<typeof JournalStorage>

/**
 * A session plugin as the kit opens it: a fresh one per check, over an
 * empty store of its own and the `Core` the kit hands it, released with
 * its scope. It gives that store too: the kit writes to it what another
 * writer would have left there (a turn never closed, a journal of another
 * format, an end stored under an open turn). It builds the plugin over the
 * store as `around` gives it back, and gives the kit the store itself: the
 * kit uses `around` to have another writer take a place at the moment the
 * plugin asks for it (ADR 0040), and a check that needs it fails when the
 * plugin never asked through it. `around` also passes the kit's time: the
 * store's `now`, read through it, runs ahead by what a check says has
 * passed, and a deadline an append asks of the store through it is moved
 * back by as much, so the store refuses by the time the plugin reads. A
 * plugin built with the options the kit hands `open` says so:
 * `admits`, built with the kit's `admit` (ADR 0045), whose check is then
 * run (`admit-refused`); `claims`, built with the kit's `claim` when it
 * hands one (ADR 0044), whose checks are then run (`expiry-held`, `expiry`,
 * `expiry-write`).
 *
 * @public
 */
export interface SessionsSubject {
  readonly open: (core: CoreShape, around: (store: JournalStorageShape) => JournalStorageShape, options: SessionsSubjectOptions) => Effect.Effect<{ readonly sessions: SessionsShape; readonly storage: JournalStorageShape }, never, Scope.Scope>
  /** Whether `open` builds the plugin with the `admit` the kit hands it, so the kit checks it (`admit-refused`). */
  readonly admits?: boolean
  /** Whether `open` builds the plugin with the `claim` the kit hands it, when it hands one, so the kit checks it (`expiry-held`, `expiry`, `expiry-write`, `stop-expired`). */
  readonly claims?: boolean
  /**
   * Whether the kit closes the plugin's scope under a held turn (`stop-closing`): `open` builds the plugin in the scope
   * it is given, and a plugin that never tells its turn it is closing holds that close for its whole `closeWait`.
   */
  readonly closes?: boolean
}

/**
 * What the kit hands a subject's `open` to build its plugin with: `admit`, the kit's own admission of a turn
 * (ADR 0045), which lets every turn through unless the check refuses it; and, for the checks of a claim alone,
 * `claim` (ADR 0044).
 *
 * @public
 */
export interface SessionsSubjectOptions {
  readonly admit: Admit
  readonly claim?: SessionClaim
}

/**
 * The kit's admission: every start let through, and the journal as the start left it read once it returned, until a
 * check has it refuse with words of its own; each turn it was asked to admit, kept.
 */
const kitAdmission = Effect.map(
  Effect.all([Ref.make(Option.none<string>()), Ref.make<ReadonlyArray<string>>([]), Ref.make(Option.none<JournalStorageShape>())], { concurrency: 1 }),
  ([refusing, asked, reader]) => ({
    admit: (<A>(start: Effect.Effect<A, JournalStorageError>, admission: Admission) => Effect.andThen(
      Effect.flatMap(Ref.get(refusing), (refusal) => Option.match(refusal, {
        onNone: () => Effect.void,
        onSome: (message) => Effect.andThen(
          Ref.update(asked, (all) => [...all, `turn ${admission.turn} of ${admission.owner}: refused`]),
          Effect.fail(new NotAdmitted({ message })),
        ),
      })),
      Effect.tap(start, () => Effect.flatMap(Ref.get(reader), (storage) => Option.match(storage, {
        onNone: () => Effect.void,
        onSome: (store) => Effect.flatMap(store.read(admission.id), (journal) =>
          Ref.update(asked, (all) => [...all, `turn ${admission.turn} of ${admission.owner}: ${journal.events.filter((event) => event.name === STARTED).length} started`])),
      }))),
    )) satisfies Admit,
    refuse: (message: Option.Option<string>) => Ref.set(refusing, message),
    readWith: (storage: JournalStorageShape) => Ref.set(reader, Option.some(storage)),
    asked: Ref.get(asked),
  }),
)

/**
 * Another writer at the store, as the kit arms it: before the plugin's next append of a record named `name`, it
 * stores `draft` at the place that append was to take, once. And time, as the kit passes it: the store's `now`, as
 * the plugin reads it, runs ahead of the store's own by what the kit said has passed (ADR 0044), whatever clock the
 * store keeps.
 */
const anotherWriter = Effect.map(
  Effect.all([Ref.make(Option.none<{ readonly name: string; readonly draft: StoredDraft }>()), Ref.make(0)], { concurrency: 1 }),
  ([armed, passed]) => ({
    around: (inner: JournalStorageShape): JournalStorageShape => ({
      ...inner,
      // A deadline is the plugin's, read by the time it is told: the store, whose own clock is behind it by what has
      // passed, is asked for it that much earlier.
      append: (id, place, turn, event, options) => Effect.andThen(
        Effect.flatMap(Ref.modify(armed, (now) => Option.exists(now, (one) => one.name === event.name) ? [now, Option.none()] as const : [Option.none(), now] as const), (fired) =>
          Option.match(fired, { onNone: () => Effect.void, onSome: (one) => Effect.asVoid(inner.append(id, place, turn, one.draft)) })),
        Effect.flatMap(Ref.get(passed), (ahead) => inner.append(id, place, turn, event, options?.before === undefined ? options : { ...options, before: options.before - ahead })),
      ),
      now: Effect.flatMap(Ref.get(passed), (ahead) => Effect.map(inner.now, (millis) => millis + ahead)),
    }),
    arm: (name: string, draft: StoredDraft) => Ref.set(armed, Option.some({ name, draft })),
    fired: Effect.map(Ref.get(armed), Option.isNone),
    pass: (millis: number) => Ref.update(passed, (ahead) => ahead + millis),
  }),
)

const owner = Owner.make("kit-owner")

/** The kit's own record: any plugin's event, as far as a session plugin knows. */
const noted = storedEvent("kit", "noted", { data: Schema.Struct({ text: Schema.String }), skippable: true, tags: ["trace"] })
const note = (text: string) => stored(noted, { text })
/** A record of the kit's that a turn's body never appends: what a note, or another writer, stores beside a turn. */
const markedEvent = storedEvent("kit", "marked", { data: Schema.Struct({ text: Schema.String }), skippable: true, tags: ["trace"] })
const mark = (text: string) => stored(markedEvent, { text })
/** A note's decision: `draft`, and the length of the journal it was decided on. */
const noting = (draft: StoredDraft) => (events: ReadonlyArray<StoredEvent>) => Effect.succeed({ draft: Option.some(draft), result: events.length })
/** The kit's own live event: what a part holding the open session says of its turn. */
const glanced = liveEvent("kit", "glanced", { data: Schema.Struct({ text: Schema.String }), tags: ["trace"] })
/** A record as an object written by hand, with every field a draft has: what `stored` alone may make. */
const handBuilt: Omit<StoredEvent, "seq" | "at" | "turn"> = { name: noted.name, data: { text: "by hand" }, skippable: noted.skippable, tags: noted.tags }

/** What a body fails with in the checks of a failing turn. */
class KitFailure extends Schema.TaggedError<KitFailure>()("KitFailure", { message: Schema.String }) {}

const STARTED = turnStartedEvent.name
const ENDED = turnEndedEvent.name

/** How long the kit's claim holds a turn (ADR 0044): never reached unless a check passes it on the store's clock. */
const HOLD = 3_600_000
const MINUTE = 60_000
const CLAIM: SessionClaim = { holdFor: Duration.millis(HOLD) }
const watched: ReadonlyArray<EventDefinition<Schema.Json>> = [turnStartedEvent, noted, markedEvent, glanced, userMessageEvent, assistantMessageEvent, turnEndedEvent]

/**
 * The sessions contract as checks, each over a fresh session plugin: a
 * created session reads back empty, and two creations give two ids
 * (`create`); a turn stores `core.session.turn.started`, what its body
 * appends and `core.session.turn.ended`, at consecutive places, its body
 * reading what it appended, and the next turn is numbered after it
 * (`turn`); a turn opened with `open` closes when its scope closes, with
 * the scope's outcome (completed, failed, interrupted), and every record
 * names the turn it was stored in (`open`); every stored event is announced on `Core` after it is in the
 * journal, under the same name, with its session and turn (`announce`); a
 * turn asked for while one is open is refused and stores nothing (`busy`);
 * a turn of one session does not hold another (`isolated`);
 * a body that fails still closes the turn, with the failure as its outcome
 * and the caller's own error, and the next turn runs (`closes`); so does a
 * body that is interrupted, whose session is free once the end of its turn
 * reached the stream (`interrupt`); a waiting listener that fails on
 * an appended event fails the append after the event is stored, and the
 * turn closes (`listener`); a listener that fails on the turn's end fails
 * nothing, leaves the session free and is reported as
 * `core.listener.failed` (`close-listener`); the session stays busy until
 * the end of its turn was announced, so its events reach listeners in
 * journal order (`ordered`); an open session kept after its turn closed
 * appends nothing (`closed-append`); a body's append of a record named
 * under `core.` is refused with `ReservedName`, and nothing is stored or
 * announced (`reserved-name`); a value `stored` did not make, an object
 * written by hand or a copy of a draft, is refused with `NotADraft`
 * (`not-a-draft`); a live event published through the open session is heard
 * on `Core` with its session and turn and stored nowhere, and refused once
 * the turn closed (`publish`); a session never created is refused
 * before any body runs (`missing`); a session asked for with an empty
 * owner, or a parent that is no id, is refused with `InvalidSession`
 * (`invalid-session`); every session is listed with its header, by
 * creation (`list`); a turn a writer that is gone left open is closed by
 * `recover` as `Abandoned` and announced, the session free by the time a
 * background listener hears of it, a free session is left as it is, and a
 * turn this plugin holds is refused (`recover`); a turn another writer closed in the store stores nothing
 * more: its append is refused, its close adds no second end and is heard
 * once, and the next turn opens (`recovered-writer`); a journal of another
 * format reads back and is listed, and no turn opens, is recovered or is
 * branched on it (`format`); a branch is cut at the end of the last closed
 * turn, never in a turn still open, or at the end of the turn asked for,
 * with the same owner and its header saying where it was cut; its journal
 * is that much of the session's, as stored, nothing is announced, its next
 * turn follows the copied one, the session it came from goes on unchanged,
 * and a turn not closed, or a session with no closed turn, is refused with
 * `NoClosedTurn` (`fork`); a note written while a turn is open, by the
 * plugin or by another writer, names that turn and sits among its records,
 * and the turn's next append and its end still succeed (`note-beside`); a
 * note on a free session names the next turn, opens none, and the next turn
 * opens under that number (`note-free`); a note whose place another writer
 * took is decided again, on the journal holding that writer's record
 * (`note-redecide`); a note named under `core.`, or a value `stored` did not
 * make, is refused, and a decision that fails, or that appends nothing,
 * stores nothing (`note-reserved`); a check-then-append in a turn stores
 * its record right after what it read, an append of the turn made while it
 * decides waiting for it, appends nothing when nothing was decided, and is
 * refused once the turn closed (`transact-in-turn`); a note of a record of the
 * conversation is refused with `ConversationInTurn` while a turn is open, and
 * nothing is stored or announced, and taken on a free session
 * (`note-conversation`); a turn whose claim finds its place taken by a note
 * at that moment opens after it (`claim-note`); a turn whose end finds its
 * place taken so is closed after it, completed (`end-note`); a turn left open
 * with a note beside it, and one taking the place of the recovery's end, is
 * recovered after both (`recover-note`). The ADR is 0040. A cancel (ADR
 * 0041) of a turn the journal holds open, another writer's or the plugin's
 * own while its holder writes under `open`, stores its end as interrupted
 * and cancelled, heard once, and the holder's next write is refused
 * (`cancel`); a holder waiting on its turn's `closed` learns of the cancel
 * at once, with no write (`cancel-closed`); a body `turn` runs that a cancel
 * of the plugin finds running is interrupted, nothing of it running after
 * the cancel, and `turn` fails with `NoOpenTurn` (`cancel-interrupts`); a
 * cancel of a free session, a closed turn or
 * another turn's number gives false and stores nothing (`cancel-other-turn`);
 * a cancel asked by a waiting listener of a record of the turn, saying so
 * (`fromListener`), returns before the end is heard, the end stored as
 * cancelled and heard after that record (`cancel-ordered`); a turn its own scope closed leaves its `closed`
 * pending, and a cancel asked by a waiting listener of its end gives false
 * (`closed-pending`). For a subject that `admits` (ADR
 * 0045): a turn the kit's admission refuses fails with `SessionRefused`
 * `NotAdmitted` in the kit's words, runs no body, stores, announces and
 * holds nothing, the next turn opening as turn 1; the admission is asked once
 * per turn, around its start (the start is stored when the start it was
 * handed returns), of the session's owner (ADR 0049), and never for a note
 * (`admit-refused`). For a subject
 * that `claims` (ADR 0044), over the kit's claim of an hour, its time passed
 * through `around`: within it, a minute short of it, another turn of the
 * session is busy, and the holder's writes and a note beside it are stored,
 * and a turn whose start records no hold is never closed (`expiry-held`);
 * past it, the next turn of the session closes the turn as `Abandoned`, its
 * end heard once, the holder's `closed` completing with it and its next
 * write refused (`NoOpenTurn`), and another writer's turn is judged by the
 * hold its start records, two hours: a note past the kit's claim is stored
 * beside it, and the next note past its own closes it and is taken on the
 * free session (`expiry`); a
 * holder's own write past it is refused and its `closed` completes, the turn
 * ended `Abandoned` and heard once, and a body that returns past it has its
 * turn ended `Abandoned` (`expiry-write`).
 *
 * @public
 */
export const sessionsConformance = (subject: SessionsSubject): ReadonlyArray<ConformanceCheck> => {
  /** One check over a fresh `Core` and session plugin, with every watched event as the kit's waiting listener saw it. */
  const check = (
    name: string,
    id: string,
    body: (parts: {
      readonly core: CoreShape
      readonly sessions: SessionsShape
      readonly storage: JournalStorageShape
      readonly seen: Effect.Effect<ReadonlyArray<KernelEvent>>
      /** Have another writer take the place of the plugin's next append of `name`, and say whether it did. */
      readonly takeBefore: (name: string, draft: StoredDraft) => Effect.Effect<void>
      readonly taken: Effect.Effect<boolean>
      /** Have the kit's admission refuse every turn with these words, or let them through again; and what it was asked. */
      readonly refuseAdmission: (message: Option.Option<string>) => Effect.Effect<void>
      readonly admitted: Effect.Effect<ReadonlyArray<string>>
      /** Have `millis` pass on the store's clock, as the plugin reads it. */
      readonly pass: (millis: number) => Effect.Effect<void>
    }) => Effect.Effect<void, { readonly _tag: string; readonly message: string }, Scope.Scope>,
    claim?: SessionClaim,
  ): ConformanceCheck => ({
    id,
    name,
    run: Effect.scoped(Effect.gen(function* () {
      const core = yield* makeCore()
      const seen = yield* Ref.make<ReadonlyArray<KernelEvent>>([])
      const writer = yield* anotherWriter
      const admission = yield* kitAdmission
      const { sessions, storage } = yield* subject.open(core, writer.around, { admit: admission.admit, ...(claim === undefined ? {} : { claim }) })
      yield* admission.readWith(storage)
      yield* Effect.forEach(watched, (definition) =>
        core.on(definition, (event) => Ref.update(seen, (all) => [...all, event]), { wait: true, name: "kit-watch" }), { concurrency: 1, discard: true })
      yield* body({ core, sessions, storage, seen: Ref.get(seen), takeBefore: writer.arm, taken: writer.fired, refuseAdmission: admission.refuse, admitted: admission.asked, pass: writer.pass })
    })).pipe(unexpected(id)),
  })
  const names = (events: ReadonlyArray<{ readonly name: string }>) => events.map((event) => event.name)
  /** A journal as the kit reads it back: the text of each of its own records, the name of any other. */
  const said = (events: ReadonlyArray<StoredEvent>) => events.map((event) => Option.getOrElse(
    Option.orElse(Option.map(dataOf(noted, event), (data) => data.text), () => Option.map(dataOf(markedEvent, event), (data) => data.text)),
    () => event.name,
  ))
  const turns = (events: ReadonlyArray<StoredEvent>) => events.map((event) => event.turn)
  /**
   * The next end of a turn as the stream hands it over, read from now. A
   * session is free by the time its end is there, so this is what to wait
   * for before the turn after one whose caller did not wait. A careless
   * subject may never hand it over: none after two seconds.
   */
  const endOnStream = (core: CoreShape) => Effect.map(
    Effect.forkScoped(Stream.runHead(Stream.filter(core.events, (event) => event.name === ENDED)), { startImmediately: true }),
    (reader) => Effect.timeoutOption(Fiber.join(reader), "2 seconds"),
  )
  /** Wait for a signal a careless subject may never give: none after two seconds. */
  const within = <A>(signal: Deferred.Deferred<A>) => Effect.timeoutOption(Deferred.await(signal), "2 seconds")
  const outcomeOf = (event: Option.Option<{ readonly name: KernelEvent["name"]; readonly data: Schema.Json }>) =>
    Option.match(Option.flatMap(event, (ended) => dataOf(turnEndedEvent, ended)), { onNone: () => "none", onSome: (data) => data.outcome._tag })
  /** Whether a record is an end a cancel stored: interrupted, marked `cancelled` (ADR 0041). */
  const cancelledEnd = (event: Option.Option<{ readonly name: KernelEvent["name"]; readonly data: Schema.Json }>) =>
    Option.exists(Option.flatMap(event, (ended) => dataOf(turnEndedEvent, ended)), (data) => data.outcome._tag === "Interrupted" && data.outcome.cancelled === true)
  /**
   * A turn held by a body that appends "before", waits until it is released, then appends "after" and gives what
   * came of it (`stored`, or the reason it was refused) and, when asked, what its `closed` gave (`pending` after two
   * seconds). Released, it is joined: none for a careless subject whose turn never returns.
   */
  const holding = (sessions: SessionsShape, id: SessionId, waitClosed: boolean) => Effect.gen(function* () {
    const inside = yield* Deferred.make<void>()
    const go = yield* Deferred.make<void>()
    // Held under `open`, whose holder a cancel or an expiry never interrupts: it learns of it from its writes and `closed`.
    const fiber = yield* Effect.forkScoped(Effect.scoped(Effect.gen(function* () {
      const session = yield* sessions.open(id)
      yield* session.append(note("before"))
      yield* Deferred.succeed(inside, undefined)
      yield* Deferred.await(go)
      const late = yield* session.append(note("after")).pipe(Effect.as("stored"), Effect.catchTag("SessionRefused", (refused) => Effect.succeed(refused.reason)))
      const closed = waitClosed ? Option.getOrElse(yield* Effect.timeoutOption(session.closed, "2 seconds"), () => "pending") : "not asked"
      return { late, closed }
    })), { startImmediately: true })
    yield* within(inside)
    return { release: Effect.andThen(Deferred.succeed(go, undefined), Effect.timeoutOption(Fiber.join(fiber), "3 seconds")) }
  })

  return [
    check("a created session reads back empty, and two creations give two ids", "create", ({ sessions }) => Effect.gen(function* () {
      const first = yield* sessions.create({ owner })
      const second = yield* sessions.create({ owner, parent: first })
      yield* expect("create", first !== second, `two sessions were created with the id ${first}`)
      const journal = yield* sessions.read(first)
      yield* expect("create", journal.header.id === first && journal.header.owner === owner && journal.events.length === 0, `a new session read back as ${show(journal)}`)
      const child = yield* sessions.read(second)
      yield* expect("create", child.header.parent === first, `a session created with a parent read back as ${show(child.header)}`)
    })),
    check("a turn stores its start, what its body appends and its end, in order", "turn", ({ sessions }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const value = yield* sessions.turn(id, (session) => Effect.gen(function* () {
        const first = yield* session.append(note("one"))
        const inside = yield* session.journal
        yield* expect("turn", session.turn === 1 && first.seq === 2 && show(names(inside)) === show([STARTED, noted.name]),
          `in its first turn (${session.turn}) a body that appended at ${first.seq} read ${show(names(inside))}`)
        yield* session.append(note("two"))
        return "done"
      }))
      yield* expect("turn", value === "done", `the turn returned ${show(value)}, not its body's value`)
      const journal = yield* sessions.read(id)
      yield* expect("turn", show(names(journal.events)) === show([STARTED, noted.name, noted.name, ENDED]), `one turn stored ${show(names(journal.events))}`)
      yield* expect("turn", show(journal.events.map((event) => event.seq)) === show([1, 2, 3, 4]), `one turn stored at ${show(journal.events.map((event) => event.seq))}`)
      yield* expect("turn", show(journal.events[0]?.data) === show({ turn: 1 }) && show(journal.events[3]?.data) === show({ turn: 1, outcome: { _tag: "Completed" } }),
        `the turn's start and end hold ${show(journal.events[0]?.data)} and ${show(journal.events[3]?.data)}`)
      const second = yield* sessions.turn(id, (session) => Effect.succeed(session.turn))
      const after = yield* sessions.read(id)
      yield* expect("turn", second === 2 && show(after.events.map((event) => event.seq)) === show([1, 2, 3, 4, 5, 6]), `the next turn was ${second}, stored at ${show(after.events.map((event) => event.seq))}`)
    })),
    check("every stored event is announced after it is stored, under the same name", "announce", ({ core, sessions, seen }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const storedFirst = yield* Ref.make<ReadonlyArray<boolean>>([])
      yield* core.on(noted, (event) => Effect.flatMap(sessions.read(id), (journal) =>
        Ref.update(storedFirst, (all) => [...all, event._tag === "Stored" && journal.events.some((kept) => kept.seq === event.seq && kept.name === event.name)])), { wait: true, name: "kit-order" })
      yield* sessions.turn(id, (session) => session.append(note("one")))
      const announced = yield* seen
      yield* expect("announce", show(names(announced)) === show([STARTED, noted.name, ENDED]), `one turn announced ${show(names(announced))}`)
      yield* expect("announce", announced.every((event) => event._tag === "Stored" && event.session === id && event.turn === 1),
        `the announced events were ${show(announced.map((event) => [event._tag, event.session, event.turn]))}`)
      const journal = yield* sessions.read(id)
      yield* expect("announce", show(announced.map((event) => event._tag === "Stored" ? event.seq : 0)) === show(journal.events.map((event) => event.seq)),
        `the announced places were ${show(announced)}, the stored ones ${show(journal.events.map((event) => event.seq))}`)
      yield* expect("announce", show(yield* Ref.get(storedFirst)) === show([true]), "an event was announced before the journal held it")
    })),
    check("a turn asked for while one is open is refused and stores nothing", "busy", ({ sessions }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const ran = yield* Ref.make(false)
      yield* sessions.turn(id, () => refuses("busy", "a second turn inside an open one", sessions.turn(id, () => Ref.set(ran, true)),
        (error) => error._tag === "SessionRefused" && error.reason === "SessionBusy"))
      yield* expect("busy", !(yield* Ref.get(ran)), "the body of a refused turn ran")
      const journal = yield* sessions.read(id)
      yield* expect("busy", show(names(journal.events)) === show([STARTED, ENDED]), `a refused turn left the journal as ${show(names(journal.events))}`)
    })),
    check("a turn of one session does not hold another session", "isolated", ({ sessions }) => Effect.gen(function* () {
      const first = yield* sessions.create({ owner })
      const second = yield* sessions.create({ owner })
      const inside = yield* sessions.turn(first, () => sessions.turn(second, (session) => Effect.as(session.append(note("in the other session")), session.turn)))
      yield* expect("isolated", inside === 1, `a turn of another session, run inside a turn, was turn ${inside}`)
      const [one, other] = [yield* sessions.read(first), yield* sessions.read(second)]
      yield* expect("isolated", show(names(one.events)) === show([STARTED, ENDED]) && show(names(other.events)) === show([STARTED, noted.name, ENDED]),
        `two sessions hold ${show(names(one.events))} and ${show(names(other.events))}`)
    })),
    check("a turn opened in a scope closes with the scope, and its records name their turn", "open", ({ core, sessions }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      yield* Effect.scoped(Effect.flatMap(sessions.open(id), (session) => session.append(note("answered"))))
      yield* Effect.exit(Effect.scoped(Effect.flatMap(sessions.open(id), () => Effect.fail(new KitFailure({ message: "the turn failed" })))))
      const running = yield* Deferred.make<void>()
      const handedOver = yield* endOnStream(core)
      const fiber = yield* Effect.forkChild(Effect.scoped(Effect.flatMap(sessions.open(id), () => Effect.andThen(Deferred.succeed(running, undefined), Effect.never))))
      const started = yield* within(running)
      yield* expect("open", Option.isSome(started), "a turn opened in a scope never ran what followed the open")
      yield* Fiber.interrupt(fiber)
      yield* handedOver
      const journal = yield* sessions.read(id)
      const ends = journal.events.filter((event) => event.name === ENDED).map((event) => outcomeOf(Option.some(event)))
      yield* expect("open", show(ends) === show(["Completed", "Failed", "Interrupted"]), `three turns opened in a scope ended ${show(ends)}`)
      yield* expect("open", show(journal.events.map((event) => event.turn)) === show([1, 1, 1, 2, 2, 3, 3]),
        `the records of three turns name the turns ${show(journal.events.map((event) => event.turn))}`)
    })),
    check("a body that fails still closes the turn, and the next turn runs", "closes", ({ sessions }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      yield* refuses("closes", "a turn whose body failed", sessions.turn(id, () => Effect.fail(new KitFailure({ message: "the body failed" }))), (error) => error._tag === "KitFailure")
      const journal = yield* sessions.read(id)
      const ended = Option.fromNullishOr(journal.events.at(-1))
      yield* expect("closes", show(names(journal.events)) === show([STARTED, ENDED]) && outcomeOf(ended) === "Failed", `a failed turn left ${show(journal.events)}`)
      yield* expect("closes", show(journal.events.at(-1)?.data).includes("KitFailure"), `the outcome of a failed turn is ${show(journal.events.at(-1)?.data)}, without the failure's tag`)
      const next = yield* sessions.turn(id, (session) => Effect.succeed(session.turn))
      yield* expect("closes", next === 2, `the turn after a failed one was ${next}`)
    })),
    check("a body that is interrupted still closes the turn, and the next turn runs once its end reached the stream", "interrupt", ({ core, sessions }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const running = yield* Deferred.make<void>()
      const handedOver = yield* endOnStream(core)
      const fiber = yield* Effect.forkChild(sessions.turn(id, () => Effect.andThen(Deferred.succeed(running, undefined), Effect.never)))
      yield* Deferred.await(running)
      yield* Fiber.interrupt(fiber)
      const journal = yield* sessions.read(id)
      yield* expect("interrupt", show(names(journal.events)) === show([STARTED, ENDED]) && outcomeOf(Option.fromNullishOr(journal.events.at(-1))) === "Interrupted",
        `an interrupted turn left ${show(journal.events)}`)
      // The interrupted caller did not wait for the end to be announced. Once the stream has it, the session is free.
      yield* handedOver
      const next = yield* sessions.turn(id, (session) => Effect.succeed(session.turn))
      yield* expect("interrupt", next === 2, `the turn after an interrupted one was ${next}`)
    })),
    check("a waiting listener that fails on an appended event fails the append, and the turn closes", "listener", ({ core, sessions }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      yield* core.on(noted, () => Effect.fail(new KitFailure({ message: "the listener failed" })), { wait: true, name: "kit-failing" })
      yield* refuses("listener", "a turn whose append a waiting listener failed", sessions.turn(id, (session) => session.append(note("one"))),
        (error) => error._tag === "ListenerFailed" && error.listener === "kit-failing" && error.event === noted.name)
      const journal = yield* sessions.read(id)
      yield* expect("listener", show(names(journal.events)) === show([STARTED, noted.name, ENDED]) && outcomeOf(Option.fromNullishOr(journal.events.at(-1))) === "Failed",
        `a turn failed by a listener left ${show(journal.events)}`)
      const next = yield* sessions.turn(id, (session) => Effect.succeed(session.turn))
      yield* expect("listener", next === 2, `the turn after one a listener failed was ${next}`)
    })),
    check("a listener that fails on the turn's end fails nothing and is reported", "close-listener", ({ core, sessions }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const reported = yield* Deferred.make<{ readonly listener: string; readonly event: string }>()
      yield* core.on(listenerFailedEvent, (failure) => Deferred.succeed(reported, failure.data), { name: "kit-watch" })
      yield* core.on(turnEndedEvent, () => Effect.fail(new KitFailure({ message: "the listener failed" })), { wait: true, name: "kit-failing" })
      const value = yield* sessions.turn(id, () => Effect.succeed("done"))
      yield* expect("close-listener", value === "done", `a turn whose end a listener failed returned ${show(value)}`)
      const failure = yield* within(reported)
      yield* expect("close-listener", Option.exists(failure, (data) => data.listener === "kit-failing" && data.event === ENDED), `the failure was reported as ${show(Option.getOrNull(failure))}`)
      const next = yield* sessions.turn(id, (session) => Effect.succeed(session.turn))
      yield* expect("close-listener", next === 2, `the turn after one whose end a listener failed was ${next}`)
    })),
    check("the session stays busy until its turn's end was announced, so its events are announced in journal order", "ordered", ({ core, sessions, seen }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const entered = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      const ends = yield* Ref.make(0)
      // The first end is held by a listener the publisher waits for; the ones after it are not.
      yield* core.on(turnEndedEvent, () => Effect.flatMap(Ref.updateAndGet(ends, (count) => count + 1), (count) =>
        count === 1 ? Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(go)) : Effect.void), { wait: true, name: "kit-slow" })
      const first = yield* Effect.forkChild(sessions.turn(id, (session) => session.append(note("one"))))
      yield* expect("ordered", Option.isSome(yield* within(entered)), "the end of a turn never reached a listener that waits for it")
      yield* refuses("ordered", "a turn asked for while the end of the turn before is being announced", sessions.turn(id, () => Effect.void),
        (error) => error._tag === "SessionRefused" && error.reason === "SessionBusy")
      yield* Deferred.succeed(go, undefined)
      yield* Fiber.join(first)
      yield* sessions.turn(id, (session) => session.append(note("two")))
      const announced = (yield* seen).map((event) => event._tag === "Stored" ? event.seq : 0)
      const journal = yield* sessions.read(id)
      yield* expect("ordered", show(announced) === show(journal.events.map((event) => event.seq)), `the events were announced at ${show(announced)}, stored at ${show(journal.events.map((event) => event.seq))}`)
    })),
    check("an open session kept after its turn closed appends nothing", "closed-append", ({ sessions }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const kept = yield* sessions.turn(id, (session) => Effect.succeed(session))
      yield* refuses("closed-append", "an append to a session whose turn closed", kept.append(note("late")), (error) => error._tag === "SessionRefused" && error.reason === "NoOpenTurn")
      const journal = yield* sessions.read(id)
      yield* expect("closed-append", show(names(journal.events)) === show([STARTED, ENDED]), `an append after the turn closed left ${show(names(journal.events))}`)
    })),
    check("a record named under core. is refused, and nothing is stored or announced", "reserved-name", ({ sessions, seen }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const drafts = [turnEnded(TurnNumber.make(1), { _tag: "Completed" }), turnStarted(TurnNumber.make(2))]
      yield* sessions.turn(id, (session) => Effect.forEach(drafts, (draft) => refuses("reserved-name", `an append of ${draft.name}`, session.append(draft),
        (error) => error._tag === "SessionRefused" && error.reason === "ReservedName"), { concurrency: 1, discard: true }))
      const journal = yield* sessions.read(id)
      yield* expect("reserved-name", show(names(journal.events)) === show([STARTED, ENDED]), `appends of core's records left ${show(names(journal.events))}`)
      // Of core's records, at most the turn's own start and end were announced (whether a plugin announces at all is `announce`).
      const announced = names(yield* seen)
      yield* expect("reserved-name", announced.length <= 2 && announced.every((name) => name === STARTED || name === ENDED), `appends of core's records announced ${show(announced)}`)
    })),
    check("a value `stored` did not make is refused, and nothing is stored or announced", "not-a-draft", ({ sessions, seen }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const notDraft = (error: { readonly _tag: string; readonly reason?: string }) => error._tag === "SessionRefused" && error.reason === "NotADraft"
      yield* sessions.turn(id, (session) => Effect.gen(function* () {
        yield* refuses("not-a-draft", "an append of an object written by hand", session.append(handBuilt as StoredDraft), notDraft)
        // A copy of a draft is not the draft: a field changed on the way would not be its definition's.
        yield* refuses("not-a-draft", "an append of a copy of a draft", session.append({ ...note("copied") }), notDraft)
        yield* session.append(note("made"))
      }))
      const journal = yield* sessions.read(id)
      yield* expect("not-a-draft", show(names(journal.events)) === show([STARTED, noted.name, ENDED]), `appends of values \`stored\` did not make left ${show(names(journal.events))}`)
      const announced = (yield* seen).filter((event) => event.name === noted.name)
      yield* expect("not-a-draft", announced.length <= 1, `appends of values \`stored\` did not make announced ${announced.length} records`)
    })),
    check("a live event published through the open session is heard on Core with its session and turn, and stored nowhere; refused once the turn closed", "publish", ({ sessions, seen }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const kept = yield* sessions.turn(id, (session) => Effect.as(session.publish(glanced, { text: "looking" }), session))
      const heard = (yield* seen).filter((event) => event.name === glanced.name)
      yield* expect("publish", heard.length === 1 && heard.every((event) => event._tag === "Live" && event.session === id && event.turn === kept.turn && show(event.data) === show({ text: "looking" })),
        `a live event published in turn ${kept.turn} of ${id} was heard as ${show(heard)}`)
      const journal = yield* sessions.read(id)
      yield* expect("publish", show(names(journal.events)) === show([STARTED, ENDED]), `a published live event left ${show(names(journal.events))} in the journal`)
      yield* refuses("publish", "a publish through a session whose turn closed", kept.publish(glanced, { text: "late" }), (error) => error._tag === "SessionRefused" && error.reason === "NoOpenTurn")
      const after = (yield* seen).filter((event) => event.name === glanced.name)
      yield* expect("publish", after.length === 1, `a publish after the turn closed was heard: ${show(after)}`)
    })),
    check("a session never created is refused before any body runs", "missing", ({ sessions }) => Effect.gen(function* () {
      const ran = yield* Ref.make(false)
      yield* refuses("missing", "a turn of a session never created", sessions.turn(SessionId.make("kit-stranger"), () => Ref.set(ran, true)),
        (error) => error._tag === "JournalStorageError" && error.reason === "SessionMissing")
      yield* refuses("missing", "a read of a session never created", sessions.read(SessionId.make("kit-stranger")), (error) => error.reason === "SessionMissing")
      yield* expect("missing", !(yield* Ref.get(ran)), "the body of a turn of a missing session ran")
    })),
    check("a session asked for with an empty owner, or a parent that is no id, is refused", "invalid-session", ({ sessions }) => Effect.gen(function* () {
      const invalid = (error: { readonly _tag: string }) => error._tag === "InvalidSession"
      yield* refuses("invalid-session", "a session with an empty owner", sessions.create({ owner: "" }), invalid)
      yield* refuses("invalid-session", "a session with an owner of blanks", sessions.create({ owner: "   " }), invalid)
      yield* refuses("invalid-session", "a session with an empty parent", sessions.create({ owner, parent: "" }), invalid)
    })),
    check("every session is listed with its header, by creation", "list", ({ sessions }) => Effect.gen(function* () {
      const none = yield* sessions.list
      yield* expect("list", none.length === 0, `a plugin with no session listed ${show(none)}`)
      const first = yield* sessions.create({ owner })
      const child = yield* sessions.create({ owner: "kit-helper", parent: first })
      yield* sessions.turn(first, (session) => session.append(note("written to")))
      const listed = yield* sessions.list
      const stored = [(yield* sessions.read(first)).header, (yield* sessions.read(child)).header]
      yield* expect("list", show(Arr.sort(listed, byCreation)) === show(Arr.sort(stored, byCreation)), `two sessions with the headers ${show(stored)} were listed as ${show(listed)}`)
      yield* expect("list", show(listed) === show(Arr.sort(listed, byCreation)), `the sessions were listed as ${show(listed)}, not by creation time and then by id`)
      yield* expect("list", listed.some((header) => header.id === child && header.parent === first && header.owner === "kit-helper"),
        `a session created with a parent was listed as ${show(listed.filter((header) => header.id === child))}`)
    })),
    check("a turn left open by a writer that is gone is closed as abandoned, and the next turn runs", "recover", ({ core, sessions, storage, seen }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      yield* sessions.turn(id, (session) => session.append(note("before")))
      const free = yield* sessions.recover(id)
      yield* expect("recover", Option.isNone(free), `recovering a session with no turn open closed turn ${show(Option.getOrNull(free))}`)
      // What a writer that is gone left: the start of turn 2 and a record, in the store, and no end.
      const two = TurnNumber.make(2)
      yield* storage.append(id, Seq.make(3), two, turnStarted(two))
      yield* storage.append(id, Seq.make(4), two, note("left behind"))
      yield* refuses("recover", "a turn of a session whose turn was left open", sessions.turn(id, () => Effect.void),
        (error) => error._tag === "SessionRefused" && error.reason === "SessionBusy" && error.message.includes("Sessions.recover"))
      // The session is free by the time the end reaches a background listener: one that opens the next turn there is not refused.
      const opened = yield* Deferred.make<Option.Option<TurnNumber>>()
      yield* core.on(turnEndedEvent, (event) => event.turn !== two ? Effect.void
        : Effect.flatMap(Effect.option(sessions.turn(id, (session) => Effect.succeed(session.turn))), (turn) => Deferred.succeed(opened, turn)), { name: "kit-next" })
      const closed = yield* sessions.recover(id)
      yield* expect("recover", Option.contains(closed, two), `recovering a session whose turn 2 was left open closed ${show(Option.getOrNull(closed))}`)
      const next = Option.flatten(yield* within(opened))
      yield* expect("recover", Option.contains(next, TurnNumber.make(3)), `a listener that heard the end of a recovered turn and opened the next was given ${show(Option.getOrNull(next))}, not turn 3`)
      const journal = yield* sessions.read(id)
      const ended = Option.fromNullishOr(journal.events.find((event) => event.name === ENDED && event.turn === 2))
      yield* expect("recover", show(names(journal.events.slice(0, 6))) === show([STARTED, noted.name, ENDED, STARTED, noted.name, ENDED]) && outcomeOf(ended) === "Abandoned" && Option.exists(ended, (event) => event.seq === 6),
        `a recovered session holds ${show(journal.events)}`)
      const heard = (yield* seen).find((event) => event.name === ENDED && event.turn === 2)
      yield* expect("recover", heard !== undefined && heard._tag === "Stored" && heard.session === id && heard.seq === 6,
        `the end a recovery stored was announced as ${show(heard)}`)
      const again = yield* sessions.recover(id)
      const after = yield* sessions.read(id)
      yield* expect("recover", Option.isNone(again) && after.events.length === journal.events.length, `a second recovery closed ${show(Option.getOrNull(again))} and left ${show(names(after.events))}`)
      yield* sessions.turn(id, () => refuses("recover", "recovering a session whose turn this plugin holds open", sessions.recover(id),
        (error) => error._tag === "SessionRefused" && error.reason === "SessionBusy"))
      const ends = (yield* sessions.read(id)).events.filter((event) => event.name === ENDED).map((event) => outcomeOf(Option.some(event)))
      yield* expect("recover", show(ends) === show(["Completed", "Abandoned", "Completed", "Completed"]), `four turns, the second recovered, ended ${show(ends)}`)
    })),
    check("a turn another writer closed stores nothing more, and the next turn opens", "recovered-writer", ({ sessions, storage, seen }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      yield* sessions.turn(id, (session) => Effect.gen(function* () {
        yield* session.append(note("mine"))
        // Another writer, which took this one for gone, closes the turn in the store.
        yield* storage.append(id, Seq.make(2), session.turn, turnEnded(session.turn, { _tag: "Abandoned" }))
        yield* refuses("recovered-writer", "an append to a turn another writer closed", session.append(note("late")),
          (error) => error._tag === "SessionRefused" && error.reason === "NoOpenTurn")
      }))
      const journal = yield* sessions.read(id)
      yield* expect("recovered-writer", show(names(journal.events)) === show([STARTED, noted.name, ENDED]) && outcomeOf(Option.fromNullishOr(journal.events.at(-1))) === "Abandoned",
        `a turn another writer closed left ${show(journal.events)}: it holds one end, the other writer's`)
      const ends = (yield* seen).filter((event) => event.name === ENDED)
      yield* expect("recovered-writer", ends.length === 1 && outcomeOf(Option.fromNullishOr(ends[0])) === "Abandoned", `the close of a turn another writer closed was heard as ${show(ends)}`)
      const next = yield* sessions.turn(id, (session) => Effect.succeed(session.turn))
      yield* expect("recovered-writer", next === 2, `the turn after one another writer closed was turn ${next}`)
    })),
    check("a journal of another format reads back and is listed, and no turn opens or is recovered on it", "format", ({ sessions, storage }) => Effect.gen(function* () {
      const current = (yield* sessions.read(yield* sessions.create({ owner }))).header
      const other = SessionId.make("kit-other-format")
      const one = TurnNumber.make(1)
      yield* storage.create({ ...current, id: other, format: current.format + 1 })
      yield* storage.append(other, Seq.make(0), one, turnStarted(one))
      const read = yield* sessions.read(other)
      yield* expect("format", read.header.format === current.format + 1, `a header of format ${current.format + 1} read back as ${show(read.header)}`)
      yield* expect("format", (yield* sessions.list).some((header) => header.id === other), "a session of another format was not listed")
      const mismatch = (error: { readonly _tag: string; readonly reason?: string }) => error._tag === "SessionRefused" && error.reason === "FormatMismatch"
      yield* refuses("format", "a turn on a journal of another format", sessions.turn(other, () => Effect.void), mismatch)
      yield* refuses("format", "a recovery of a journal of another format", sessions.recover(other), mismatch)
      yield* refuses("format", "a branch of a journal of another format", sessions.fork(other), mismatch)
      yield* refuses("format", "a note on a journal of another format", sessions.note(other, noting(mark("noted"))), mismatch)
      const after = yield* sessions.read(other)
      yield* expect("format", show(names(after.events)) === show([STARTED]), `the refused calls left ${show(names(after.events))} in a journal of another format`)
    })),
    check("a branch starts as the session up to a closed turn, and each goes on alone", "fork", ({ sessions, seen }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      yield* sessions.turn(id, (session) => session.append(note("one")))
      yield* sessions.turn(id, (session) => session.append(note("two")))
      const noClosed = (error: { readonly _tag: string; readonly reason?: string }) => error._tag === "SessionRefused" && error.reason === "NoClosedTurn"
      yield* refuses("fork", "a branch of a session with no closed turn", Effect.flatMap(sessions.create({ owner }), (fresh) => sessions.fork(fresh)), noClosed)
      // A turn open in the session: a branch is cut before it, at the end of the last closed turn.
      const third = yield* sessions.open(id)
      yield* third.append(note("three"))
      const heard = (yield* seen).length
      const branch = yield* sessions.fork(id)
      yield* expect("fork", (yield* seen).length === heard, `a branch announced ${show(names((yield* seen).slice(heard)))}: the records it copies were heard when they were stored`)
      const source = yield* sessions.read(id)
      const copied = yield* sessions.read(branch)
      const cut = source.events.filter((event) => event.name === ENDED)[1]?.seq ?? -1
      yield* expect("fork", show(copied.events) === show(source.events.filter((event) => event.seq <= cut)),
        `a branch of a session with turn 3 open read ${show(names(copied.events))}, not the session's records up to the end of turn 2 as stored`)
      yield* expect("fork", copied.header.owner === source.header.owner && copied.header.branch?.of === id && copied.header.branch?.through === cut,
        `a branch's header read ${show(copied.header)}, not the session's owner and a cut at ${cut} of ${id}`)
      yield* refuses("fork", "a branch at turn 3, which is open", sessions.fork(id, { through: TurnNumber.make(3) }), noClosed)
      yield* third.append(note("still"))
      // The branch's next turn follows the copied one; the session's own turn goes on and closes.
      const next = yield* sessions.turn(branch, (session) => Effect.succeed(session.turn))
      yield* expect("fork", next === 3, `the first turn of a branch cut after turn 2 was numbered ${next}, not 3`)
      const early = yield* sessions.fork(id, { through: TurnNumber.make(1) })
      const firstTurn = yield* sessions.read(early)
      yield* expect("fork", show(firstTurn.events) === show(source.events.filter((event) => event.turn === 1)), `a branch at turn 1 read ${show(names(firstTurn.events))}`)
      const after = yield* sessions.read(id)
      yield* expect("fork", show(names(after.events.filter((event) => event.turn === 3))) === show([STARTED, noted.name, noted.name]),
        `the session's open turn read ${show(names(after.events.filter((event) => event.turn === 3)))} after it was branched`)
    })),
    check("a note written beside an open turn sits among its records, and the turn goes on and closes", "note-beside", ({ sessions, storage, seen }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const written = yield* sessions.turn(id, (session) => Effect.gen(function* () {
        yield* session.append(note("mine"))
        const beside = yield* sessions.note(id, noting(mark("noted beside")))
        // Another writer's record, stored at the next place while the turn is open.
        const place = Option.match(Arr.last(yield* session.journal), { onNone: () => Seq.make(0), onSome: (event) => event.seq })
        yield* storage.append(id, place, session.turn, mark("another writer's"))
        yield* session.append(note("after"))
        return beside
      }))
      yield* expect("note-beside", written.result === 2 && Option.exists(written.stored, (event) => event.seq === 3 && event.turn === 1),
        `a note written in turn 1 after two records read ${written.result} records and was stored as ${show(Option.getOrNull(written.stored))}`)
      const journal = yield* sessions.read(id)
      yield* expect("note-beside", show(said(journal.events)) === show([STARTED, "mine", "noted beside", "another writer's", "after", ENDED]) && show(turns(journal.events)) === show([1, 1, 1, 1, 1, 1]),
        `a turn with two notes beside it stored ${show(said(journal.events))} in the turns ${show(turns(journal.events))}`)
      yield* expect("note-beside", outcomeOf(Option.fromNullishOr(journal.events.at(-1))) === "Completed", `a turn with notes beside it ended ${show(journal.events.at(-1)?.data)}`)
      const heard = (yield* seen).filter((event) => event.name === markedEvent.name)
      // Of the two records beside the turn, the plugin stored and announced its own note, once; the other writer's was stored by the store alone.
      yield* expect("note-beside", heard.length === 1 && heard.every((event) => event._tag === "Stored" && event.session === id && event.turn === 1 && event.seq === 3),
        `a note written beside turn 1 was heard as ${show(heard)}`)
      const next = yield* sessions.turn(id, (session) => Effect.succeed(session.turn))
      yield* expect("note-beside", next === 2, `the turn after one with notes beside it was turn ${next}`)
    })),
    check("a note on a free session names the next turn, opens none, and that turn then opens under it", "note-free", ({ sessions, seen }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const first = yield* sessions.note(id, noting(mark("before any turn")))
      yield* sessions.turn(id, (session) => session.append(note("one")))
      const between = yield* sessions.note(id, noting(mark("between")))
      yield* expect("note-free", Option.exists(first.stored, (event) => event.turn === 1 && event.seq === 1) && Option.exists(between.stored, (event) => event.turn === 2 && event.seq === 5),
        `notes before any turn and after turn 1 were stored as ${show([Option.getOrNull(first.stored), Option.getOrNull(between.stored)])}`)
      const before = yield* sessions.read(id)
      yield* expect("note-free", show(said(before.events)) === show(["before any turn", STARTED, "one", ENDED, "between"]),
        `two notes on a free session left ${show(said(before.events))}: a note opens no turn`)
      const next = yield* sessions.turn(id, (session) => Effect.succeed(session.turn))
      const after = yield* sessions.read(id)
      yield* expect("note-free", next === 2 && show(turns(after.events)) === show([1, 1, 1, 1, 2, 2, 2]) && show(after.events[5]?.data) === show({ turn: 2 }),
        `the turn after a note that named turn 2 was turn ${next}, and the journal names the turns ${show(turns(after.events))}`)
      const heard = (yield* seen).filter((event) => event.name === markedEvent.name)
      yield* expect("note-free", show(heard.map((event) => event._tag === "Stored" && event.session === id ? event.turn : 0)) === show([1, 2]),
        `two notes on a free session were heard as ${show(heard)}`)
    })),
    check("a note whose place another writer took is decided again, on the journal as it stands then", "note-redecide", ({ sessions, storage }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      yield* sessions.turn(id, (session) => session.append(note("one")))
      const decisions = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([])
      const written = yield* sessions.note(id, (events) => Effect.gen(function* () {
        const made = yield* Ref.updateAndGet(decisions, (all) => [...all, said(events)])
        // The first time, another writer takes the place this note read.
        if (made.length === 1) yield* storage.append(id, Seq.make(events.length), TurnNumber.make(2), mark("another writer's"))
        return { draft: Option.some(mark(`decided on ${events.length}`)), result: made.length }
      }))
      const made = yield* Ref.get(decisions)
      yield* expect("note-redecide", made.length === 2 && show(made[1]) === show([STARTED, "one", ENDED, "another writer's"]),
        `a note whose place another writer took was decided ${made.length} times, on ${show(made)}`)
      const journal = yield* sessions.read(id)
      yield* expect("note-redecide", written.result === 2 && Option.exists(written.stored, (event) => event.seq === 5) && show(said(journal.events)) === show([STARTED, "one", ENDED, "another writer's", "decided on 4"]),
        `a note decided again gave ${written.result}, was stored as ${show(Option.getOrNull(written.stored))} and left ${show(said(journal.events))}`)
    })),
    check("a note named under core., or a value `stored` did not make, is refused; a decision that fails or appends nothing stores nothing", "note-reserved", ({ sessions, seen }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const one = TurnNumber.make(1)
      const reservedName = (error: { readonly _tag: string; readonly reason?: string }) => error._tag === "SessionRefused" && error.reason === "ReservedName"
      yield* refuses("note-reserved", "a note of core.session.turn.started", sessions.note(id, noting(turnStarted(one))), reservedName)
      yield* refuses("note-reserved", "a note of core.session.turn.ended", sessions.note(id, noting(turnEnded(one, { _tag: "Completed" }))), reservedName)
      yield* refuses("note-reserved", "a note of an object written by hand", sessions.note(id, noting(handBuilt as StoredDraft)),
        (error) => error._tag === "SessionRefused" && error.reason === "NotADraft")
      yield* refuses("note-reserved", "a note whose decision failed", sessions.note(id, () => Effect.fail(new KitFailure({ message: "nothing to note" }))), (error) => error._tag === "KitFailure")
      const nothing = yield* sessions.note(id, (events) => Effect.succeed({ draft: Option.none<StoredDraft>(), result: `read ${events.length}` }))
      yield* expect("note-reserved", nothing.result === "read 0" && Option.isNone(nothing.stored), `a note that decided on nothing gave ${show(nothing.result)} and stored ${show(Option.getOrNull(nothing.stored))}`)
      const journal = yield* sessions.read(id)
      yield* expect("note-reserved", journal.events.length === 0, `refused notes left ${show(names(journal.events))}`)
      const announced = names(yield* seen)
      yield* expect("note-reserved", announced.length === 0, `refused notes announced ${show(announced)}`)
    })),
    check("a check-then-append in a turn stores its record right after what it read, before any other write of the turn", "transact-in-turn", ({ sessions, seen }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const { decided, nothing, kept } = yield* sessions.turn(id, (session) => Effect.gen(function* () {
        yield* session.append(note("one"))
        const meanwhile = yield* Deferred.make<Fiber.Fiber<StoredEvent, { readonly _tag: string; readonly message: string }>>()
        const decided = yield* session.transact((events) => Effect.gen(function* () {
          // An append of the turn's own, asked for while the decision is made: it waits for the decision's record.
          yield* Deferred.succeed(meanwhile, yield* Effect.forkChild(session.append(note("meanwhile")), { startImmediately: true }))
          return { draft: Option.some(note(`decided on ${events.length}`)), result: events.length }
        }))
        yield* Fiber.join(yield* Deferred.await(meanwhile))
        const nothing = yield* session.transact((events) => Effect.succeed({ draft: Option.none<StoredDraft>(), result: events.length }))
        yield* refuses("transact-in-turn", "a check-then-append whose decision failed", session.transact(() => Effect.fail(new KitFailure({ message: "nothing to write" }))), (error) => error._tag === "KitFailure")
        yield* refuses("transact-in-turn", "a check-then-append of core.session.turn.ended", session.transact(noting(turnEnded(session.turn, { _tag: "Completed" }))),
          (error) => error._tag === "SessionRefused" && error.reason === "ReservedName")
        return { decided, nothing, kept: session }
      }))
      yield* expect("transact-in-turn", decided.result === 2 && Option.exists(decided.stored, (event) => event.seq === 3 && event.turn === 1),
        `a check-then-append after two records read ${decided.result} and was stored as ${show(Option.getOrNull(decided.stored))}`)
      yield* expect("transact-in-turn", nothing.result === 4 && Option.isNone(nothing.stored), `a check-then-append that decided on nothing read ${nothing.result} and stored ${show(Option.getOrNull(nothing.stored))}`)
      const journal = yield* sessions.read(id)
      yield* expect("transact-in-turn", show(said(journal.events)) === show([STARTED, "one", "decided on 2", "meanwhile", ENDED]),
        `a check-then-append with an append asked for while it decided left ${show(said(journal.events))}`)
      const heard = (yield* seen).filter((event) => event._tag === "Stored" && event.seq === 3)
      yield* expect("transact-in-turn", heard.length === 1 && heard.every((event) => event.name === noted.name && event.session === id && event.turn === 1), `the record a check-then-append stored was heard as ${show(heard)}`)
      yield* refuses("transact-in-turn", "a check-then-append after the turn closed", kept.transact(noting(note("late"))), (error) => error._tag === "SessionRefused" && error.reason === "NoOpenTurn")
      const after = yield* sessions.read(id)
      yield* expect("transact-in-turn", after.events.length === journal.events.length, `a check-then-append after the turn closed left ${show(said(after.events))}`)
    })),
    check("a note of a record of the conversation is refused while a turn is open, and taken on a free session", "note-conversation", ({ sessions, seen }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const inTurn = (error: { readonly _tag: string; readonly reason?: string }) => error._tag === "SessionRefused" && error.reason === "ConversationInTurn"
      yield* sessions.turn(id, (session) => Effect.gen(function* () {
        yield* session.append(note("mine"))
        yield* refuses("note-conversation", "a note of a user's message while a turn is open", sessions.note(id, noting(userMessage("From beside the turn."))), inTurn)
        yield* refuses("note-conversation", "a note of an answer while a turn is open", sessions.note(id, noting(assistantMessage("From beside the turn."))), inTurn)
        // A record of no conversation is a note like any other there.
        yield* sessions.note(id, noting(mark("beside")))
      }))
      const during = yield* sessions.read(id)
      yield* expect("note-conversation", show(said(during.events)) === show([STARTED, "mine", "beside", ENDED]),
        `notes of the conversation refused beside an open turn left ${show(said(during.events))}`)
      const heard = (yield* seen).filter((event) => event.name === userMessageEvent.name || event.name === assistantMessageEvent.name)
      yield* expect("note-conversation", heard.length === 0, `refused notes of the conversation were heard as ${show(heard)}`)
      const free = yield* sessions.note(id, noting(userMessage("Between the turns.")))
      // The turn it names is `note-free`'s to check.
      yield* expect("note-conversation", Option.exists(free.stored, (event) => event.name === userMessageEvent.name && event.seq === 5),
        `a note of a user's message on a free session was stored as ${show(Option.getOrNull(free.stored))}`)
    })),
    check("a turn whose claim finds its place taken by a note opens after it, under the number the session opens with", "claim-note", ({ sessions, takeBefore, taken }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      yield* sessions.turn(id, (session) => session.append(note("one")))
      yield* takeBefore(STARTED, mark("taken at the claim"))
      const next = yield* sessions.turn(id, (session) => Effect.succeed(session.turn))
      yield* expect("claim-note", yield* taken, "the plugin never asked for a place through the store the kit gave it: build it over `around(store)`")
      const journal = yield* sessions.read(id)
      yield* expect("claim-note", next === 2 && show(said(journal.events)) === show([STARTED, "one", ENDED, "taken at the claim", STARTED, ENDED]),
        `a turn whose claim lost its place to a note was turn ${next}, and left ${show(said(journal.events))}`)
    })),
    check("a turn whose end finds its place taken by a note is closed after it, completed, and the next turn opens", "end-note", ({ sessions, takeBefore, taken }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const value = yield* sessions.turn(id, (session) => Effect.as(Effect.andThen(session.append(note("one")), takeBefore(ENDED, mark("taken at the end"))), "done"))
      yield* expect("end-note", yield* taken, "the plugin never asked for a place through the store the kit gave it: build it over `around(store)`")
      const journal = yield* sessions.read(id)
      yield* expect("end-note", value === "done" && show(said(journal.events)) === show([STARTED, "one", "taken at the end", ENDED]) && outcomeOf(Option.fromNullishOr(journal.events.at(-1))) === "Completed",
        `a turn whose end lost its place to a note returned ${show(value)} and left ${show(journal.events)}`)
      const next = yield* sessions.turn(id, (session) => Effect.succeed(session.turn))
      yield* expect("end-note", next === 2, `the turn after one whose end lost its place was turn ${next}`)
    })),
    check("a turn left open with a note beside it is recovered after the note, and after one taking the place of the recovery's end", "recover-note", ({ sessions, storage, takeBefore, taken }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const one = TurnNumber.make(1)
      // What a writer that is gone left: a turn started and never ended; then a note beside it, and one at the recovery.
      yield* storage.append(id, Seq.make(0), one, turnStarted(one))
      const beside = yield* sessions.note(id, noting(mark("beside the abandoned turn")))
      yield* takeBefore(ENDED, mark("taken at the recovery"))
      const closed = yield* sessions.recover(id)
      yield* expect("recover-note", yield* taken, "the plugin never asked for a place through the store the kit gave it: build it over `around(store)`")
      const journal = yield* sessions.read(id)
      yield* expect("recover-note", Option.contains(closed, one) && Option.exists(beside.stored, (event) => event.turn === 1)
        && show(said(journal.events)) === show([STARTED, "beside the abandoned turn", "taken at the recovery", ENDED]) && outcomeOf(Option.fromNullishOr(journal.events.at(-1))) === "Abandoned",
        `a recovery of a turn with notes beside it closed ${show(Option.getOrNull(closed))} and left ${show(journal.events)}`)
      const next = yield* sessions.turn(id, (session) => Effect.succeed(session.turn))
      yield* expect("recover-note", next === 2, `the turn after a recovered one was turn ${next}`)
    })),
    check("a turn the journal holds open is cancelled, whoever holds it: its end stored as cancelled and heard once, and its holder writes nothing more", "cancel", ({ sessions, storage, seen }) => Effect.gen(function* () {
      const one = TurnNumber.make(1)
      // Another writer's turn: started in the store by a writer this plugin does not know.
      const theirs = yield* sessions.create({ owner })
      yield* storage.append(theirs, Seq.make(0), one, turnStarted(one))
      const cancelledTheirs = yield* sessions.cancel(theirs, one)
      const theirJournal = yield* sessions.read(theirs)
      yield* expect("cancel", cancelledTheirs && show(names(theirJournal.events)) === show([STARTED, ENDED]) && cancelledEnd(Option.fromNullishOr(theirJournal.events.at(-1))),
        `a cancel of another writer's open turn gave ${cancelledTheirs} and left ${show(theirJournal.events)}`)
      // This plugin's own turn, cancelled while its holder writes under `open`, which a cancel does not interrupt: the
      // holder's next write is refused.
      const mine = yield* sessions.create({ owner })
      const inside = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      const body = yield* Effect.forkScoped(Effect.scoped(Effect.flatMap(sessions.open(mine), (session) => Effect.gen(function* () {
        yield* session.append(note("before the cancel"))
        yield* Deferred.succeed(inside, undefined)
        yield* Deferred.await(go)
        return yield* session.append(note("after the cancel")).pipe(Effect.as("stored"), Effect.catchTag("SessionRefused", (refused) => Effect.succeed(refused.reason)))
      }))), { startImmediately: true })
      yield* within(inside)
      const cancelledMine = yield* sessions.cancel(mine, one)
      yield* Deferred.succeed(go, undefined)
      const late = yield* Effect.timeoutOption(Fiber.join(body), "2 seconds")
      const next = yield* sessions.turn(mine, (session) => Effect.succeed(session.turn))
      const journal = yield* sessions.read(mine)
      const heard = (yield* seen).filter((event) => event.name === ENDED && event._tag === "Stored" && event.session === mine && event.turn === 1)
      yield* expect("cancel", cancelledMine && Option.contains(late, "NoOpenTurn"), `a cancel of a running turn of the plugin gave ${cancelledMine}, and the body's next write was ${show(Option.getOrNull(late))}`)
      yield* expect("cancel", show(said(journal.events)) === show([STARTED, "before the cancel", ENDED, STARTED, ENDED]) && cancelledEnd(Option.fromNullishOr(journal.events[2])) && next === 2,
        `a cancelled running turn left ${show(journal.events)}, and the next turn was ${next}`)
      yield* expect("cancel", heard.length === 1 && cancelledEnd(Option.fromNullishOr(heard[0])), `the end of a cancelled running turn was heard as ${show(heard)}`)
    })),
    check("a turn of the plugin cancelled while its holder waits learns it at once, with no write: its closed completes", "cancel-closed", ({ sessions }) => Effect.gen(function* () {
      const one = TurnNumber.make(1)
      const id = yield* sessions.create({ owner })
      const inside = yield* Deferred.make<void>()
      // Under `open`, which a cancel does not interrupt.
      const body = yield* Effect.forkScoped(Effect.scoped(Effect.flatMap(sessions.open(id), (session) => Effect.andThen(Deferred.succeed(inside, undefined), Effect.timeoutOption(session.closed, "2 seconds")))), { startImmediately: true })
      yield* within(inside)
      const cancelled = yield* sessions.cancel(id, one)
      const closed = Option.flatten(yield* Effect.timeoutOption(Fiber.join(body), "3 seconds"))
      const journal = yield* sessions.read(id)
      yield* expect("cancel-closed", cancelled && Option.isSome(closed),
        `a cancel of a turn whose body waits on closed gave ${cancelled}, and closed gave ${show(Option.getOrNull(closed))}`)
      yield* expect("cancel-closed", show(names(journal.events)) === show([STARTED, ENDED]), `a turn cancelled while it waited left ${show(journal.events)}`)
    })),
    check("a body a cancel of the plugin finds running under turn is interrupted: nothing of it runs after, and turn fails NoOpenTurn", "cancel-interrupts", ({ sessions }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const inside = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      const ranOn = yield* Ref.make(false)
      const body = yield* Effect.forkScoped(Effect.exit(sessions.turn(id, () => Effect.gen(function* () {
        yield* Deferred.succeed(inside, undefined)
        yield* Deferred.await(go)
        yield* Ref.set(ranOn, true)
      }))), { startImmediately: true })
      yield* within(inside)
      const cancelled = yield* sessions.cancel(id, TurnNumber.make(1))
      yield* Deferred.succeed(go, undefined)
      const ended = yield* Effect.timeoutOption(Fiber.join(body), "2 seconds")
      const refused = Option.exists(ended, (exit) => Exit.isFailure(exit) && Option.exists(Cause.findErrorOption(exit.cause), (error) => error._tag === "SessionRefused" && error.reason === "NoOpenTurn"))
      const ran = yield* Ref.get(ranOn)
      yield* expect("cancel-interrupts", cancelled && refused && !ran,
        `a cancel of a running body gave ${cancelled}; the body ${ran ? "ran on after it" : "ran no further"}, and turn ended ${show(Option.getOrNull(Option.map(ended, (exit) => exit._tag)))}`)
    })),
    check("a turn cancelled by a waiting listener of one of its records has its end handed over after that record, the listener's cancel returning before the end is heard", "cancel-ordered", ({ core, sessions }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const asked = yield* Deferred.make<Option.Option<boolean>>()
      // What happened, in order: the listener's cancel returning, and the end heard by a waiting listener of it.
      const log = yield* Ref.make<ReadonlyArray<string>>([])
      // Said to be asked by a waiting listener of the turn's record: it returns once the end is stored, without waiting
      // for the end's announcement, which comes after the record whose listener asks.
      const cancelled = Effect.match(sessions.cancel(id, TurnNumber.make(1), { fromListener: true }), { onFailure: () => false, onSuccess: (given) => given })
      yield* core.on(markedEvent, () => Effect.flatMap(Effect.timeoutOption(cancelled, "2 seconds"), (given) =>
        Effect.andThen(Option.isSome(given) ? Ref.update(log, (all) => [...all, "cancel returned"]) : Effect.void, Deferred.succeed(asked, given))), { name: "kit-canceller", wait: true })
      yield* core.on(turnEndedEvent, (ended) => ended.session === id && ended.data.turn === 1 ? Ref.update(log, (all) => [...all, "end heard"]) : Effect.void, { name: "kit-end-listener", wait: true })
      // What the stream is handed, in the order handed: a background listener hears the same.
      const handed = yield* Effect.forkScoped(Stream.runCollect(Stream.take(Stream.filter(core.events, (event) => event._tag === "Stored" && event.session === id), 3)), { startImmediately: true })
      // The body's next write refused, or the body interrupted by the cancel: `NoOpenTurn` either way.
      const late = yield* Effect.match(sessions.turn(id, (session) => Effect.andThen(session.append(mark("cancel me")), session.append(note("after")))), {
        onFailure: (error): string => error._tag === "SessionRefused" ? error.reason : error._tag,
        onSuccess: () => "stored",
      })
      const given = yield* within(asked)
      const heard = Option.match(yield* Effect.timeoutOption(Fiber.join(handed), "3 seconds"), { onNone: () => [], onSome: (events) => Array.from(events, (event) => event.name) })
      yield* expect("cancel-ordered", Option.contains(Option.flatten(given), true), `a cancel asked by a waiting listener of a record of the turn gave ${show(Option.getOrNull(given))}`)
      const order = yield* Ref.get(log)
      yield* expect("cancel-ordered", show(order) === show(["cancel returned", "end heard"]),
        `a cancel asked by a waiting listener of a record, saying so, and the end it stored, happened as ${show(order)}: the cancel must return before the end is heard`)
      const journal = yield* sessions.read(id)
      yield* expect("cancel-ordered", show(heard) === show([STARTED, markedEvent.name, ENDED]) && late === "NoOpenTurn" && cancelledEnd(Option.fromNullishOr(journal.events.at(-1))),
        `a turn cancelled by a listener of its record was heard as ${show(heard)}, its next write ${late}, its journal ${show(journal.events)}`)
      const next = yield* sessions.turn(id, (session) => Effect.succeed(session.turn))
      yield* expect("cancel-ordered", next === 2, `the turn after one cancelled by a listener was turn ${next}`)
    })),
    check("a turn that closes on its own scope's exit leaves its closed pending, a cancel asked while its end is announced included: no one else closed it", "closed-pending", ({ core, sessions }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const scope = yield* Effect.scope
      const closedOf = yield* Deferred.make<Effect.Effect<TurnStop>>()
      const during = yield* Deferred.make<{ readonly late: string; readonly waiting: Fiber.Fiber<TurnStop> }>()
      // A waiting listener of the end, while the end is announced: a cancel of the turn, late, then a wait on closed.
      yield* core.on(turnEndedEvent, (ended) => ended.session !== id || ended.data.turn !== 1 ? Effect.void : Effect.gen(function* () {
        const closed = yield* Deferred.await(closedOf)
        const late = yield* Effect.match(Effect.timeoutOption(sessions.cancel(id, ended.data.turn), "2 seconds"), {
          onFailure: (error) => error._tag,
          onSuccess: (given) => Option.match(given, { onNone: () => "no answer in two seconds", onSome: (cancelled) => String(cancelled) }),
        })
        yield* Deferred.succeed(during, { late, waiting: yield* Effect.forkIn(closed, scope, { startImmediately: true }) })
      }), { name: "kit-late-canceller", wait: true })
      const handedOver = yield* endOnStream(core)
      const session = yield* sessions.turn(id, (open) => Effect.as(Deferred.succeed(closedOf, open.closed), open))
      yield* handedOver
      const after = yield* Effect.forkScoped(session.closed, { startImmediately: true })
      // A probe: whatever would complete closed has run by the end of a whole turn after this one, and so have both waits.
      yield* sessions.turn(id, () => Effect.void)
      const heard = yield* within(during)
      yield* expect("closed-pending", Option.isSome(heard), "a waiting listener of the end of a turn never heard it")
      const late = Option.match(heard, { onNone: () => "not asked", onSome: (probe) => probe.late })
      yield* expect("closed-pending", late === "false", `a cancel asked while the turn's own end was announced gave ${late}, not false: the turn was closed by then`)
      const whileAnnounced = Option.flatMap(heard, (probe) => Option.fromNullishOr(probe.waiting.pollUnsafe()))
      const once = Option.fromNullishOr(after.pollUnsafe())
      yield* expect("closed-pending", Option.isNone(whileAnnounced), `the closed of a turn its own scope closed, waited on after a cancel asked while its end was announced, gave ${show(Option.getOrNull(whileAnnounced))}`)
      yield* expect("closed-pending", Option.isNone(once), `the closed of a turn its own scope closed gave ${show(Option.getOrNull(once))}`)
    })),
    check("a cancel of a turn not open, a free session, a closed turn or another turn's number, gives false and stores nothing", "cancel-other-turn", ({ sessions }) => Effect.gen(function* () {
      const id = yield* sessions.create({ owner })
      const free = yield* sessions.cancel(id, TurnNumber.make(1))
      yield* sessions.turn(id, (session) => session.append(note("one")))
      const closed = yield* sessions.cancel(id, TurnNumber.make(1))
      const inside = yield* sessions.turn(id, (session) => Effect.gen(function* () {
        const before = yield* sessions.cancel(id, TurnNumber.make(1))
        const after = yield* sessions.cancel(id, TurnNumber.make(3))
        yield* session.append(note("two"))
        return [before, after]
      }))
      const journal = yield* sessions.read(id)
      yield* expect("cancel-other-turn", !free && !closed && show(inside) === show([false, false]),
        `cancels of a free session, a closed turn, and another turn's number while turn 2 runs gave ${show([free, closed, ...inside])}`)
      yield* expect("cancel-other-turn", show(said(journal.events)) === show([STARTED, "one", ENDED, STARTED, "two", ENDED]) && outcomeOf(Option.fromNullishOr(journal.events.at(-1))) === "Completed",
        `cancels of turns not open left ${show(journal.events)}`)
    })),
    ...(subject.claims !== true ? [] : [
      check("a turn within its claim, a minute short of it, holds its session: another turn is busy, and the holder's writes and a note beside it are stored; a turn whose start records no hold is never closed", "expiry-held", ({ sessions, storage, pass }) => Effect.gen(function* () {
        const id = yield* sessions.create({ owner })
        const holder = yield* holding(sessions, id, false)
        yield* pass(HOLD - MINUTE)
        const busy = yield* sessions.turn(id, () => Effect.void).pipe(Effect.match({
          onSuccess: () => "opened",
          onFailure: (error) => error._tag === "SessionRefused" ? error.reason : error._tag,
        }))
        yield* sessions.note(id, noting(mark("beside the held turn")))
        const late = yield* holder.release
        const journal = yield* sessions.read(id)
        yield* expect("expiry-held", busy === "SessionBusy" && Option.exists(late, (held) => held.late === "stored"),
          `a turn asked for while one held its claim was ${busy}, and the holder's next write was ${show(Option.getOrNull(late))}`)
        yield* expect("expiry-held", show(said(journal.events)) === show([STARTED, "before", "beside the held turn", "after", ENDED]) && outcomeOf(Option.fromNullishOr(journal.events.at(-1))) === "Completed",
          `a turn that held its claim left ${show(journal.events)}`)
        // Another writer's turn whose start records no hold, as one opened with no claim: it never expires.
        const one = TurnNumber.make(1)
        const untimed = yield* sessions.create({ owner })
        yield* storage.append(untimed, Seq.make(0), one, turnStarted(one))
        yield* pass(100 * HOLD)
        const noted = yield* sessions.note(untimed, noting(mark("beside an untimed turn")))
        const after = yield* sessions.read(untimed)
        yield* expect("expiry-held", show(said(after.events)) === show([STARTED, "beside an untimed turn"]) && Option.exists(noted.stored, (event) => event.turn === 1),
          `a note of a session whose other writer's turn records no hold was stored as ${show(Option.getOrNull(noted.stored))} and left ${show(after.events)}`)
      }), CLAIM),
      check("a turn past its claim is closed as abandoned by the next turn of its session, heard once, its holder's closed completing and its next write refused; another writer's, by a note", "expiry", ({ sessions, storage, seen, pass }) => Effect.gen(function* () {
        const id = yield* sessions.create({ owner })
        const holder = yield* holding(sessions, id, true)
        yield* pass(HOLD)
        const next = yield* sessions.turn(id, (session) => Effect.succeed(session.turn))
        const late = yield* holder.release
        const journal = yield* sessions.read(id)
        const heard = (yield* seen).filter((event) => event.name === ENDED && event._tag === "Stored" && event.session === id && event.turn === 1)
        yield* expect("expiry", next === 2 && Option.exists(late, (held) => held.late === "NoOpenTurn" && held.closed !== "pending"),
          `the turn after one past its claim was ${next}, and the holder's next write and closed gave ${show(Option.getOrNull(late))}`)
        yield* expect("expiry", show(said(journal.events)) === show([STARTED, "before", ENDED, STARTED, ENDED]) && outcomeOf(Option.fromNullishOr(journal.events[2])) === "Abandoned",
          `a turn past its claim, and the turn after it, left ${show(journal.events)}`)
        yield* expect("expiry", heard.length === 1 && outcomeOf(Option.fromNullishOr(heard[0])) === "Abandoned", `the end of a turn past its claim was heard as ${show(heard)}`)
        // Another writer's turn, started in the store with a hold of two of the kit's claims and never ended: judged by
        // the hold its start records, it is within it past the kit's claim (the time passed so far runs on from its
        // start), and the next note past it closes it.
        const one = TurnNumber.make(1)
        const theirs = yield* sessions.create({ owner })
        yield* storage.append(theirs, Seq.make(0), one, turnStarted(one, 2 * HOLD))
        yield* pass(MINUTE)
        const beside = yield* sessions.note(theirs, noting(mark("within its own hold")))
        yield* pass(HOLD)
        const noted = yield* sessions.note(theirs, noting(mark("after the expiry")))
        const after = yield* sessions.read(theirs)
        yield* expect("expiry", show(said(after.events)) === show([STARTED, "within its own hold", ENDED, "after the expiry"]) && outcomeOf(Option.fromNullishOr(after.events[2])) === "Abandoned"
          && Option.exists(beside.stored, (event) => event.turn === 1) && Option.exists(noted.stored, (event) => event.turn === 2),
          `notes of a session whose other writer's turn recorded a hold of two hours were stored as ${show([Option.getOrNull(beside.stored), Option.getOrNull(noted.stored)])} and left ${show(after.events)}`)
        // A body under `turn` that waits for good, past its claim: the next turn stops it as a cancel would, and `turn`
        // fails with `NoOpenTurn`.
        const stuck = yield* sessions.create({ owner })
        const begun = yield* Deferred.make<void>()
        const never = yield* Deferred.make<void>()
        const waiting = yield* Effect.forkScoped(sessions.turn(stuck, () => Effect.andThen(Deferred.succeed(begun, undefined), Deferred.await(never))), { startImmediately: true })
        yield* within(begun)
        yield* pass(HOLD)
        const taken = yield* sessions.turn(stuck, (session) => Effect.succeed(session.turn))
        const stopped = yield* Effect.timeoutOption(Fiber.await(waiting), "2 seconds")
        const reason = Option.match(stopped, {
          onNone: () => "still running",
          onSome: (exit) => Exit.isSuccess(exit) ? "returned" : Option.match(Cause.findErrorOption(exit.cause), { onNone: () => "interrupted", onSome: (error) => error._tag === "SessionRefused" ? error.reason : error._tag }),
        })
        yield* expect("expiry", taken === 2 && reason === "NoOpenTurn", `a body past its claim under turn, its turn taken by turn ${taken}, ended ${reason}`)
      }), CLAIM),
      check("a holder's own write past its claim is refused and its closed completes, the turn ended as abandoned; a body that returns past it is ended as abandoned", "expiry-write", ({ sessions, seen, pass }) => Effect.gen(function* () {
        const id = yield* sessions.create({ owner })
        const holder = yield* holding(sessions, id, true)
        yield* pass(HOLD)
        const late = yield* holder.release
        const journal = yield* sessions.read(id)
        const heard = (yield* seen).filter((event) => event.name === ENDED && event._tag === "Stored" && event.session === id && event.turn === 1)
        yield* expect("expiry-write", Option.exists(late, (held) => held.late === "NoOpenTurn" && held.closed !== "pending"),
          `a holder's write past its claim, and its closed, gave ${show(Option.getOrNull(late))}`)
        yield* expect("expiry-write", show(said(journal.events)) === show([STARTED, "before", ENDED]) && outcomeOf(Option.fromNullishOr(journal.events[2])) === "Abandoned"
          && heard.length === 1,
          `a turn whose holder wrote past its claim left ${show(journal.events)}, its end heard ${heard.length} times`)
        // A body that writes nothing and returns past its claim.
        const inside = yield* Deferred.make<void>()
        const go = yield* Deferred.make<void>()
        const body = yield* Effect.forkScoped(sessions.turn(id, () => Effect.andThen(Deferred.succeed(inside, undefined), Effect.as(Deferred.await(go), "returned"))), { startImmediately: true })
        yield* within(inside)
        yield* pass(HOLD)
        yield* Deferred.succeed(go, undefined)
        const returned = yield* Effect.timeoutOption(Fiber.join(body), "2 seconds")
        const after = yield* sessions.read(id)
        const next = yield* sessions.turn(id, (session) => Effect.succeed(session.turn))
        yield* expect("expiry-write", Option.contains(returned, "returned") && outcomeOf(Option.fromNullishOr(after.events.at(-1))) === "Abandoned" && next === 3,
          `a body that returned past its claim gave ${show(Option.getOrNull(returned))}, its turn ended ${outcomeOf(Option.fromNullishOr(after.events.at(-1)))}, and the next turn was ${next}`)
      }), CLAIM),
    ]),
    ...(subject.admits !== true ? [] : [
      check("a turn the host's admission refuses is refused as not admitted in the host's words, and stores, announces and holds nothing; the admission runs around the start alone", "admit-refused", ({ sessions, seen, refuseAdmission, admitted }) => Effect.gen(function* () {
        const id = yield* sessions.create({ owner })
        const words = "the kit's host has no turn left to give this session"
        const ran = yield* Ref.make(false)
        yield* refuseAdmission(Option.some(words))
        const refusal = yield* sessions.turn(id, () => Ref.set(ran, true)).pipe(Effect.match({
          onSuccess: () => "the turn opened",
          onFailure: (error) => error._tag === "SessionRefused" ? `${error.reason}: ${error.message}` : `${error._tag}: ${error.message}`,
        }))
        yield* expect("admit-refused", refusal === `NotAdmitted: ${words}`, `a turn the admission refused gave ${refusal}`)
        const refused = yield* sessions.read(id)
        const heard = (yield* seen).filter((event) => event._tag === "Stored" && event.session === id)
        yield* expect("admit-refused", !(yield* Ref.get(ran)) && refused.events.length === 0 && heard.length === 0,
          `a turn the admission refused ran its body (${yield* Ref.get(ran)}), stored ${show(names(refused.events))} and was heard as ${show(names(heard))}`)
        yield* refuseAdmission(Option.none())
        const opened = yield* sessions.turn(id, (session) => Effect.as(session.append(note("admitted")), session.turn))
        yield* sessions.note(id, noting(mark("beside, never admitted")))
        const asked = yield* admitted
        yield* expect("admit-refused", opened === 1 && show(asked) === show([`turn 1 of ${owner}: refused`, `turn 1 of ${owner}: 1 started`]),
          `the turn after a refused one was turn ${opened}, and the admission was asked ${show(asked)}: once per turn, around its start, of the session's owner, never for a note`)
      })),
    ]),
    check("a turn its own plugin cancels, a running body's or one whose body never began, and a turn another writer cancelled under its holder, says it was cancelled: turn fails saying whether the body began, the holder's write is refused saying why, and closed gives cancelled", "stop-cancelled", ({ core, sessions, storage }) => Effect.gen(function* () {
      // A running body under turn, cancelled by its plugin.
      const running = yield* sessions.create({ owner })
      const inside = yield* Deferred.make<void>()
      const never = yield* Deferred.make<void>()
      const body = yield* Effect.forkScoped(Effect.exit(sessions.turn(running, () => Effect.andThen(Deferred.succeed(inside, undefined), Deferred.await(never)))), { startImmediately: true })
      yield* within(inside)
      yield* sessions.cancel(running, TurnNumber.make(1))
      const cut = Option.match(yield* Effect.timeoutOption(Fiber.join(body), "2 seconds"), { onNone: () => "still running", onSome: (exit) => Exit.isSuccess(exit) ? "returned" : Option.match(Cause.findErrorOption(exit.cause), { onNone: () => "interrupted", onSome: stopSaid }) })
      // A turn cancelled by a waiting listener of its start: its body never runs.
      const early = yield* sessions.create({ owner })
      yield* core.on(turnStartedEvent, (started) => started.session !== early ? Effect.void : Effect.asVoid(Effect.ignore(sessions.cancel(early, started.data.turn, { fromListener: true }), { log: "Debug", message: "the kit's cancel of a starting turn" })), { name: "kit-early-canceller", wait: true })
      const ranEarly = yield* Ref.make(false)
      const before = yield* Effect.match(sessions.turn(early, () => Ref.set(ranEarly, true)), { onFailure: stopSaid, onSuccess: () => "returned" })
      // A turn another writer cancelled, under its holder.
      const elsewhere = yield* stopElsewhere(sessions, storage, { _tag: "Interrupted", cancelled: true })
      yield* expect("stop-cancelled", cut === "cancelled, began" && before === "cancelled, never began" && !(yield* Ref.get(ranEarly)),
        `a body its plugin cancelled ended ${cut}, and a turn its start's listener cancelled ended ${before}${(yield* Ref.get(ranEarly)) ? ", its body run" : ""}`)
      yield* expect("stop-cancelled", elsewhere.late === "cancelled" && elsewhere.closed === "cancelled",
        `a turn another writer cancelled refused its holder's write as ${elsewhere.late}, and its closed gave ${elsewhere.closed}`)
    })),
    check("a turn another writer recovered under its holder says it was recovered: the holder's write is refused saying so, and closed gives recovered", "stop-recovered", ({ sessions, storage }) => Effect.gen(function* () {
      const elsewhere = yield* stopElsewhere(sessions, storage, { _tag: "Abandoned" })
      yield* expect("stop-recovered", elsewhere.late === "recovered" && elsewhere.closed === "recovered",
        `a turn another writer recovered refused its holder's write as ${elsewhere.late}, and its closed gave ${elsewhere.closed}`)
    })),
    ...(subject.claims !== true ? [] : [
      check("a turn past its claim, its holder's own write finding it so or another writer having expired it, says it expired: the write is refused saying so, and closed gives expired", "stop-expired", ({ sessions, storage, pass }) => Effect.gen(function* () {
        const elsewhere = yield* stopElsewhere(sessions, storage, { _tag: "Abandoned", expired: true })
        const id = yield* sessions.create({ owner })
        const turnScope = yield* Scope.make()
        const session = yield* Effect.provideService(sessions.open(id), Scope.Scope, turnScope)
        yield* pass(HOLD)
        const late = yield* Effect.match(session.append(note("past it")), { onFailure: stopSaid, onSuccess: () => "stored" })
        const closed = Option.getOrElse(yield* Effect.timeoutOption(session.closed, "2 seconds"), () => "pending")
        yield* Scope.close(turnScope, Exit.void)
        yield* expect("stop-expired", elsewhere.late === "expired" && elsewhere.closed === "expired" && late === "expired" && closed === "expired",
          `a turn another writer expired refused its holder's write as ${elsewhere.late}, its closed giving ${elsewhere.closed}; a holder's own write past its claim was refused as ${late}, its closed giving ${closed}`)
      }), CLAIM),
    ]),
    ...(subject.closes !== true ? [] : [{
      id: "stop-closing",
      name: "a turn held as its plugin begins to close is told so: closed gives closing, and the turn's end is still stored within the close",
      run: Effect.scoped(Effect.gen(function* () {
        const core = yield* makeCore()
        const writer = yield* anotherWriter
        const admission = yield* kitAdmission
        // The plugin in a scope of its own, which the check closes under a held turn.
        const pluginScope = yield* Scope.make()
        const { sessions, storage } = yield* Effect.provideService(subject.open(core, writer.around, { admit: admission.admit }), Scope.Scope, pluginScope)
        const id = yield* sessions.create({ owner })
        const turnScope = yield* Scope.make()
        const session = yield* Effect.provideService(sessions.open(id), Scope.Scope, turnScope)
        const closing = yield* Effect.forkScoped(Scope.close(pluginScope, Exit.void), { startImmediately: true })
        const told = Option.getOrElse(yield* Effect.timeoutOption(session.closed, "2 seconds"), () => "pending")
        yield* Scope.close(turnScope, Exit.void)
        const closed = yield* Effect.timeoutOption(Fiber.join(closing), "10 seconds")
        const journal = yield* storage.read(id)
        yield* expect("stop-closing", told === "closing" && Option.isSome(closed) && show(names(journal.events)) === show([STARTED, ENDED]),
          `a turn held as its plugin began to close was told ${told}; the close ${Option.isSome(closed) ? "ended" : "did not end"}, and the journal held ${show(names(journal.events))}`)
      })).pipe(unexpected("stop-closing")),
    } satisfies ConformanceCheck]),
  ]
}

/** What a failure says of a turn's stop (`stopOf`): its cause and whether its body began, or what it is otherwise. */
const stopSaid = (error: { readonly _tag: string }): string => Option.match(stopOf(error), {
  onNone: () => Predicate.hasProperty(error, "reason") ? `${error._tag} ${String(error.reason)}, no stop` : error._tag,
  onSome: (stopped) => `${stopped.stop}${Option.match(stopped.began, { onNone: () => "", onSome: (began) => began ? ", began" : ", never began" })}`,
})

/**
 * A turn held under `open` whose end another writer stores, `outcome`, as the kit stores it in the store: what the
 * holder's next write is refused as (`stopSaid`), and what its `closed` gives.
 */
const stopElsewhere = (sessions: SessionsShape, storage: JournalStorageShape, outcome: TurnOutcome) => Effect.gen(function* () {
  const id = yield* sessions.create({ owner })
  const turnScope = yield* Scope.make()
  const session = yield* Effect.provideService(sessions.open(id), Scope.Scope, turnScope)
  yield* session.append(note("before"))
  const journal = yield* storage.read(id)
  yield* storage.append(id, Option.match(Arr.last(journal.events), { onNone: () => Seq.make(0), onSome: (event) => event.seq }), TurnNumber.make(1), turnEnded(TurnNumber.make(1), outcome))
  const late = yield* Effect.match(session.append(note("after")), { onFailure: stopSaid, onSuccess: () => "stored" })
  const closed = Option.getOrElse(yield* Effect.timeoutOption(session.closed, "2 seconds"), (): string => "pending")
  yield* Scope.close(turnScope, Exit.void)
  return { late, closed }
})
