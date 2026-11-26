import { Array as Arr, Clock, Effect, Exit, Fiber, Layer, Option, Ref, Result, Schema, Semaphore } from "effect"
import type { Duration } from "effect"
import {
  abandonedTurn,
  announced,
  beginTurn,
  Core,
  branchHeaderOf,
  currentFormat,
  cutOf,
  headerOf,
  InvalidSession,
  isStoredDraft,
  KERNEL_VOCABULARY,
  live,
  NewSession,
  noteTurn,
  outcomeOf,
  Seq,
  SessionId,
  SessionRefused,
  Sessions,
  sessionStateOf,
  JournalStorage,
  JournalStorageError,
  taggedWith,
  turnEnded,
  turnEndedEvent,
  turnStarted,
} from "@xandreed/core"
import type { AnnouncedEvent, Decide, ListenerFailed, LiveDefinition, Noted, OpenSession, StoredDraft, StoredEvent, TurnFailure, TurnNumber } from "@xandreed/core"
import { CONVERSATION_ATTRIBUTE, OUTCOME_ATTRIBUTE, SESSION_ATTRIBUTE, TURN_ATTRIBUTE } from "../../contracts/turn/telemetry.entity.js"

/**
 * How the session plugin is set up.
 *
 * @public
 */
export interface SessionsOptions {
  /**
   * How long the close of a turn gives the listeners of
   * `core.session.turn.ended`. The session stays busy while they run and
   * is free when they are done or, at the latest, after this long, when a
   * listener still running is cut short. A turn interrupted as it opened
   * has its start announced there first, with as long again for its
   * listeners. 5 seconds when left out.
   */
  readonly closeWait?: Duration.Input
  /**
   * How a new session's id is minted. A version 4 UUID from the platform's
   * cryptographic random source when left out; a test supplies its own to
   * have ids it can name.
   */
  readonly mintId?: Effect.Effect<SessionId>
}

/**
 * A turn this process opened: where it is, the last place it wrote at,
 * whether it closed, and the lock its writes take one at a time. The place
 * is unknown after a write that did not report success: its store may have
 * kept the event all the same, so the next write reads the place from the
 * store.
 */
interface Turn {
  readonly id: SessionId
  readonly turn: TurnNumber
  readonly place: Ref.Ref<Option.Option<Seq>>
  readonly closed: Ref.Ref<boolean>
  readonly writes: Semaphore.Semaphore
}
/**
 * A turn as `begin` opened it: the open session a body is given, its stored
 * start, not announced yet, and whether the announcement of the start began.
 */
interface Opened {
  readonly turn: Turn
  readonly session: OpenSession
  readonly started: AnnouncedEvent
  readonly announcing: Ref.Ref<boolean>
}

const hex = (byte: number) => byte.toString(16).padStart(2, "0")

/**
 * A version 4 UUID from the platform's cryptographic random source. It is
 * built from `crypto.getRandomValues`, which a browser offers in every
 * context, where `crypto.randomUUID` asks for a secure one.
 */
const mintUuid = Effect.sync(() => {
  const text = Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map((byte, index) => hex(index === 6 ? (byte & 0x0f) | 0x40 : index === 8 ? (byte & 0x3f) | 0x80 : byte))
    .join("")
  return SessionId.make(`${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`)
})

const decodeSession = Schema.decodeUnknownEffect(NewSession)

const busy = (id: SessionId, why: string) => new SessionRefused({ reason: "SessionBusy", message: `session ${id} is busy: ${why}` })

/** Whether a record is named under core's own prefix: core's records are this plugin's to write, never a body's. */
const reserved = (event: StoredDraft) => KERNEL_VOCABULARY.reads.some((prefix) => event.name.startsWith(prefix))

/**
 * How many times a write tries again, after its first try, before it is refused as `Contended` (ADR 0040): each try
 * again follows another writer's record stored at the place the write read. A write refused so stored nothing. The end
 * of a turn has no such bound: its body is stored, and it tries until it is.
 */
const RETRIES = 7

const contended = (id: SessionId, what: string) =>
  new SessionRefused({ reason: "Contended", message: `${what} of session ${id} found its place taken by another writer ${RETRIES + 1} times, and stored nothing: try again later` })

const conversationInTurn = (id: SessionId, event: StoredDraft, turn: TurnNumber) => new SessionRefused({
  reason: "ConversationInTurn",
  message: `${event.name} is a record of the conversation, and turn ${turn} of session ${id} is open: append it in the turn, or note it once the turn has closed`,
})

/**
 * Refuse what no body and no note may store: a value `stored` did not make, from a definition `storedEvent` made (an
 * object written by hand, or a definition written by hand, could carry a tag no part reads by, or another skip flag
 * than its definition's), and a record named under core's own prefix.
 */
const checked = (event: StoredDraft, writer: string): Effect.Effect<void, SessionRefused> =>
  !isStoredDraft(event)
    ? Effect.fail(new SessionRefused({ reason: "NotADraft", message: "this value is not a record `stored(definition, data)` made from a definition `storedEvent` made: build a record with `stored`, or with `userMessage`, `assistantMessage` or `toolResult`, never by hand or as a copy" }))
    : reserved(event) ? Effect.fail(new SessionRefused({ reason: "ReservedName", message: `${event.name} is core's to write, not ${writer}` })) : Effect.void

/**
 * The session plugin: it owns turns and the order of the journal. One turn
 * at a time per session; every event stored through it, then announced on
 * `Core` under the same name; a turn that closes on every exit of its body.
 * The store is the truth: every turn begins from the phase and the last
 * place the journal holds, its first append is its claim on the journal,
 * and a turn whose end cannot be stored stays open, as the journal says.
 * A store has one writer. `recover` closes a turn whose writer is gone;
 * a writer whose turn was closed under it finds that out from the journal
 * at its next write, which is refused, and its close stores nothing. The
 * open turn is not the journal's only writer (ADR 0040): a note, of this
 * plugin's or of another `Sessions` over the store, is stored beside it or
 * between turns, and a write of the turn, its claim and its end, or a
 * recovery's end, whose place a note took is stored after it.
 *
 * @public
 */
export const sessions = (options: SessionsOptions = {}): Layer.Layer<Sessions, never, Core | JournalStorage> => Layer.effect(Sessions, Effect.gen(function* () {
  const core    = yield* Core
  const storage = yield* JournalStorage
  const scope   = yield* Effect.scope
  /** The sessions with a turn open or closing in this process: the journal cannot say that an end is still being announced. */
  const held    = yield* Ref.make<ReadonlySet<SessionId>>(new Set())

  const claim = (id: SessionId) => Ref.modify(held, (now): readonly [Effect.Effect<void, SessionRefused>, ReadonlySet<SessionId>] => now.has(id)
    ? [Effect.fail(busy(id, "a turn is open, or its end is being announced")), now]
    : [Effect.void, new Set([...now, id])]).pipe(Effect.flatten)
  const release = (id: SessionId) => Ref.update(held, (now) => new Set(Array.from(now).filter((other) => other !== id)))

  const closedElsewhere = (open: Turn) => new SessionRefused({
    reason: "NoOpenTurn",
    message: `turn ${open.turn} of session ${open.id} is no longer open in the journal: another writer closed it`,
  })

  const closedHere = (open: Turn) => new SessionRefused({ reason: "NoOpenTurn", message: `turn ${open.turn} of session ${open.id} has closed` })

  /**
   * The journal as the store holds it now, if it still holds this turn open. Another writer may have closed it
   * (`recover`): the journal is then no longer this turn's to write to.
   */
  const stillOpen = (open: Turn) => Effect.flatMap(storage.read(open.id), (journal) => {
    const state = sessionStateOf(journal.events)
    return Result.isSuccess(state) && state.success._tag === "TurnOpen" && state.success.turn === open.turn
      ? Effect.succeed(journal.events)
      : Effect.fail(closedElsewhere(open))
  })

  const placeOf = (events: ReadonlyArray<StoredEvent>) => Option.match(Arr.last(events), { onNone: () => Seq.make(0), onSome: (event) => event.seq })

  /**
   * Put an event at the next place of the turn's journal. The caller holds the turn's lock: one write at a time. The
   * place is unknown from the moment the store is asked until it reports success: a store interrupted, or one that
   * fails after it kept the event, leaves the next write, the end's included, to read the place from the store.
   * Read then, the journal must still hold the turn open; and a write the store refuses for its place is looked at
   * the same way, so a turn another writer closed is refused as closed (`NoOpenTurn`), not as a conflict. A place
   * taken while the journal still holds the turn open is another writer's note (ADR 0040): the event is stored after
   * it. A write of the body whose place is taken every time it tries is `Contended`, and stored nothing. The end
   * (`ending`) tries until it is stored, with no bound: the body's records are stored already, and a turn left open
   * over them would hold the session until a recovery; every try that fails follows another writer's record, which is
   * that writer's progress, and the fiber yields between tries. A conflict after which the journal holds nothing past
   * the place tried is no writer's progress: the store's failure, which leaves the turn open.
   */
  const store = Effect.fnUntraced(function* (open: Turn, event: StoredDraft, ending: boolean) {
    for (let retried = 0; ; retried++) {
      const place = yield* Option.match(yield* Ref.get(open.place), { onNone: () => Effect.map(stillOpen(open), placeOf), onSome: Effect.succeed })
      yield* Ref.set(open.place, Option.none())
      const stored = yield* appendAt(open.id, place, open.turn, event)
      if (Option.isSome(stored)) {
        yield* Ref.set(open.place, Option.some(stored.value.seq))
        return stored.value
      }
      const now = yield* stillOpen(open)                            // closed by another writer: refused as closed
      // The end tries again only after another writer's progress: a conflict over a journal that holds nothing past the
      // place tried is the store's failure, not a note's, and leaves the turn open as any end the store refused does.
      if (ending && placeOf(now) <= place) return yield* Effect.fail(new JournalStorageError({
        reason: "SeqConflict",
        message: `the store refused the end of turn ${open.turn} of session ${open.id} at place ${place} as taken, and holds nothing past it`,
      }))
      if (!ending && retried >= RETRIES) return yield* Effect.fail(contended(open.id, `a write of turn ${open.turn}`))
      yield* Ref.set(open.place, Option.some(placeOf(now)))
      if (ending) yield* Effect.yieldNow
    }
  })

  const append = (open: Turn) => (event: StoredDraft) => Effect.gen(function* () {
    yield* checked(event, "a turn's body")                          // only what `stored` made, and never core's own
    const stored = yield* open.writes.withPermits(1)(Effect.gen(function* () {   // one write at a time, the end's included
      if (yield* Ref.get(open.closed)) return yield* Effect.fail(closedHere(open))
      return yield* store(open, event, false)                       // in the journal first, after any note stored before it
    }))
    yield* core.publish(announced(open, stored))                    // then announced, same name
    return stored
  })

  /**
   * Put a record at `place`, or give none when another writer took it (`SeqConflict`): the caller reads the journal
   * again and decides what to do there.
   */
  const appendAt = (id: SessionId, place: Seq, turn: TurnNumber, event: StoredDraft): Effect.Effect<Option.Option<StoredEvent>, JournalStorageError> =>
    storage.append(id, place, turn, event).pipe(
      Effect.map(Option.some),
      Effect.catchTag("JournalStorageError", (error) => error.reason === "SeqConflict" ? Effect.succeed(Option.none<StoredEvent>()) : Effect.fail(error)),
    )

  /**
   * Check, then append, in a turn (ADR 0040): the journal read, `decide` called with it and its record stored at the
   * place read, under the turn's lock, so no write of this turn comes between; another writer's note there has
   * `decide` called again, on the journal as it stands then. The record is announced after its store, as an append's.
   */
  const transact = (open: Turn) => <A, E, R>(decide: Decide<A, E, R>): Effect.Effect<Noted<A>, E | JournalStorageError | ListenerFailed | SessionRefused, R> => Effect.gen(function* () {
    const noted = yield* open.writes.withPermits(1)(Effect.gen(function* () {
      for (let retried = 0; ; retried++) {
        if (yield* Ref.get(open.closed)) return yield* Effect.fail(closedHere(open))
        const events = yield* stillOpen(open)
        const decided = yield* decide(events)
        if (Option.isNone(decided.draft)) return { result: decided.result, stored: Option.none<StoredEvent>() }
        yield* checked(decided.draft.value, "a turn's body")
        yield* Ref.set(open.place, Option.none())
        const stored = yield* appendAt(open.id, placeOf(events), open.turn, decided.draft.value)
        if (Option.isSome(stored)) {
          yield* Ref.set(open.place, Option.some(stored.value.seq))
          return { result: decided.result, stored }
        }
        if (retried >= RETRIES) return yield* Effect.fail(contended(open.id, `a check-then-append of turn ${open.turn}`))
      }
    }))
    yield* Option.match(noted.stored, { onNone: () => Effect.void, onSome: (event) => core.publish(announced(open, event)) })
    return noted
  })

  /**
   * Take a note (ADR 0040): outside any turn, whether one is open or not, claiming nothing. The journal read, the
   * turn the note names (the open one, or the next of a free session), `decide` called, and its record stored at the
   * place read; another writer's record there has `decide` called again on the journal as it stands then. The record
   * is announced after its store, as an append's.
   */
  const note = <A, E, R>(id: SessionId, decide: Decide<A, E, R>): Effect.Effect<Noted<A>, E | TurnFailure, R> => Effect.gen(function* () {
    for (let retried = 0; ; retried++) {
      const journal = yield* storage.read(id)
      yield* Effect.fromResult(currentFormat(journal.header))           // a journal of another format is not written to
      const state = yield* Effect.fromResult(sessionStateOf(journal.events))
      const turn = noteTurn(state)
      const decided = yield* decide(journal.events)
      if (Option.isNone(decided.draft)) return { result: decided.result, stored: Option.none<StoredEvent>() }
      yield* checked(decided.draft.value, "a note's")
      // The conversation is the turn's to write while one is open: a message noted beside it could land between a
      // tool call and its result, which a provider refuses.
      if (state._tag === "TurnOpen" && taggedWith("conversation")(decided.draft.value)) return yield* Effect.fail(conversationInTurn(id, decided.draft.value, turn))
      const stored = yield* appendAt(id, placeOf(journal.events), turn, decided.draft.value)
      if (Option.isSome(stored)) {
        yield* core.publish(announced({ id }, stored.value))
        return { result: decided.result, stored }
      }
      if (retried >= RETRIES) return yield* Effect.fail(contended(id, "a note"))
    }
  }).pipe(Effect.withSpan("session.note", { attributes: { [SESSION_ATTRIBUTE]: id } }))

  /** Publish a live event about an open turn; a turn that closed publishes nothing. */
  const publish = (open: Turn) => <D extends Schema.Json>(definition: LiveDefinition<D>, data: D) => Effect.gen(function* () {
    if (yield* Ref.get(open.closed)) return yield* Effect.fail(closedHere(open))
    yield* core.publish(live(definition, open, data))
  })

  /**
   * The claim on the journal: `core.session.turn.started` stored at the next place of a free session, read now (the
   * store is the truth). A conflict there is another writer's: a turn it opened is `SessionBusy`, not a storage
   * failure, and a note it took the place with (ADR 0040) is passed: the journal is read again, and the claim made
   * after it, under the number the session then opens with.
   */
  const claimTurn = Effect.fnUntraced(function* (id: SessionId) {
    for (let retried = 0; ; retried++) {
      const journal = yield* storage.read(id)
      yield* Effect.fromResult(currentFormat(journal.header))        // a journal of another format is not written to, or migrated
      const state = yield* Effect.fromResult(sessionStateOf(journal.events))
      const begun = beginTurn(state)                                // Free → TurnOpen, or SessionBusy
      if (Result.isFailure(begun)) return yield* Effect.fail(retried === 0 ? begun.failure : busy(id, "another writer opened a turn"))
      const { turn } = begun.success
      const started = yield* appendAt(id, placeOf(journal.events), turn, turnStarted(turn))
      if (Option.isSome(started)) return { turn, started: started.value }
      if (retried >= RETRIES) return yield* Effect.fail(contended(id, "the start of a turn"))
    }
  })

  const begin = Effect.fn("session.begin")(function* (id: SessionId) {
    yield* claim(id)                                                // one turn at a time here, until its end was announced
    return yield* Effect.gen(function* () {
      const { turn, started } = yield* claimTurn(id)
      const open: Turn = {
        id,
        turn,
        place: yield* Ref.make(Option.some(started.seq)),
        closed: yield* Ref.make(false),
        writes: yield* Semaphore.make(1),
      }
      const session: OpenSession = { id, turn, journal: Effect.map(storage.read(id), (now) => now.events), append: append(open), transact: transact(open), publish: publish(open) }
      const opened: Opened = { turn: open, session, started: announced(open, started), announcing: yield* Ref.make(false) }
      return opened
    }).pipe(Effect.onExit((exit) => Exit.isFailure(exit) ? release(id) : Effect.void))   // a turn that did not open, for whatever reason, holds nothing
  })

  /**
   * Announce the end of a turn, and free its session. No listener can
   * fail it or hold it past `closeWait`, whether or not it can be
   * interrupted: every listener the announcement waits for hears it, and a
   * failure, or a listener cut short, is `core.listener.failed`. The
   * session is freed after the listeners the announcement waits for and
   * before the end is handed to the background listeners and the host's
   * stream, so whoever hears of the end there finds the session free. A
   * start whose announcement never began, the turn interrupted as it
   * opened, is announced first, so no listener hears an end without its
   * start; it has a `closeWait` of its own, so a listener that holds it
   * cannot keep the end from being announced.
   */
  const announceEnd = (open: Opened, ended: AnnouncedEvent) => Effect.gen(function* () {
    const bounded = (event: AnnouncedEvent, step: Effect.Effect<void>) =>
      Effect.timeoutOption(core.publish(event, { beforeHandOver: step, listenerFailures: "report" }), options.closeWait ?? "5 seconds")
    if (!(yield* Ref.get(open.announcing))) yield* bounded(open.started, Effect.void)
    yield* bounded(ended, release(open.turn.id))
  }).pipe(
    Effect.ensuring(release(open.turn.id)),                         // whatever became of the announcement
  )

  const end = Effect.fn("session.end")(function* (open: Opened, exit: Exit.Exit<unknown, unknown>) {
    const { id, turn } = open.turn
    yield* Ref.set(open.turn.closed, true)                          // nothing is appended to this turn from here on
    // In the journal first, after a write still under way. A turn whose end cannot be stored stays open, as the journal
    // says it is: the caller gets the failure. A turn another writer closed has its end in the journal already: nothing
    // is stored, and that end is the one announced here, so this process hears its turn close.
    const ended = yield* open.turn.writes.withPermits(1)(store(open.turn, turnEnded(turn, outcomeOf(exit)), true).pipe(
      Effect.catchTag("SessionRefused", (refused) => Effect.flatMap(storage.read(id), (journal) => Option.match(
        Arr.findLast(journal.events, (event) => event.name === turnEndedEvent.name && event.turn === turn),
        { onNone: () => Effect.fail(refused), onSome: Effect.succeed },
      ))),
    )).pipe(
      Effect.onExit((stored) => Exit.isFailure(stored) ? release(id) : Effect.void),
    )
    // Then announced, on a fiber of the plugin, and only then is the session free: the next turn's events reach
    // listeners after this end. The caller waits for the listeners while it is not interrupted; the session, at most `closeWait`.
    const delivery = yield* Effect.forkIn(announceEnd(open, announced(open.turn, ended)), scope, { startImmediately: true })
    yield* Effect.interruptible(Fiber.await(delivery))
  })

  /**
   * Store the end of an abandoned turn after the last place read. Another writer's record between the two is a note
   * (ADR 0040), since the host says the turn's writer is gone: the journal is read again and, while it still holds the
   * turn open, the end is stored after it. A turn closed or opened by then is another writer's, which is alive: busy.
   */
  const closeAbandoned = Effect.fnUntraced(function* (id: SessionId, turn: TurnNumber, read: Seq) {
    let place = read
    for (let retried = 0; ; retried++) {
      const ended = yield* appendAt(id, place, turn, turnEnded(turn, { _tag: "Abandoned" }))
      if (Option.isSome(ended)) return ended.value
      const now = yield* storage.read(id)
      const state = yield* Effect.fromResult(sessionStateOf(now.events))
      if (!Option.contains(abandonedTurn(state), turn)) return yield* Effect.fail(busy(id, "another writer is writing to it"))
      if (retried >= RETRIES) return yield* Effect.fail(contended(id, `the end of abandoned turn ${turn}`))
      place = placeOf(now.events)
    }
  })

  /**
   * Close a turn the journal holds open and this process does not: its writer is gone. The session is claimed
   * while this runs, so a turn of this process is refused, and none opens under it. The end is stored after the
   * last place read, and after any note stored since (`closeAbandoned`).
   */
  const recover = Effect.fn("session.recover")(function* (id: SessionId) {
    yield* claim(id)
    return yield* Effect.gen(function* () {
      const journal = yield* storage.read(id)
      yield* Effect.fromResult(currentFormat(journal.header))
      const state = yield* Effect.fromResult(sessionStateOf(journal.events))
      const abandoned = abandonedTurn(state)
      if (Option.isNone(abandoned)) return abandoned
      const turn = abandoned.value
      const ended = yield* closeAbandoned(id, turn, placeOf(journal.events))
      // Announced as the end of a turn of this process is: no listener can fail it or hold it past `closeWait`, and the
      // session is freed before the end is handed to the background listeners and the host's stream.
      yield* Effect.timeoutOption(core.publish(announced({ id }, ended), { beforeHandOver: release(id), listenerFailures: "report" }), options.closeWait ?? "5 seconds")
      return abandoned
    }).pipe(Effect.ensuring(release(id)))
  })

  /** Announce a turn's start inside it, so a listener that fails it still closes it; marked once handed over, so the end announces a start never announced. */
  const announceStart = (open: Opened) =>
    Effect.as(core.publish(open.started, { beforeHandOver: Ref.set(open.announcing, true) }), open.session)

  return Sessions.of({
    create: (input) => decodeSession(input).pipe(
      Effect.mapError(() => new InvalidSession({ message: "a session needs an owner that is not empty, and a parent that is a session id" })),
      Effect.flatMap((decoded) => Effect.tap(options.mintId ?? mintUuid, (id) =>
        Effect.flatMap(Clock.currentTimeMillis, (at) => storage.create(headerOf(id, decoded, at))))),
    ),
    read: (id) => storage.read(id),
    list: storage.list,
    recover,
    note,
    // A branch: the journal as stored, cut at the end of a closed turn, copied by the store in one step. Nothing is
    // claimed or announced: the records it copies were heard when they were stored, and a turn open in the session
    // goes on there, past the cut.
    fork: Effect.fn("session.fork")(function* (id: SessionId, forkOptions?: { readonly through?: TurnNumber }) {
      const journal = yield* storage.read(id)
      yield* Effect.fromResult(currentFormat(journal.header))
      const through = yield* Effect.fromResult(cutOf(id, journal.events, forkOptions?.through))
      const branch = yield* options.mintId ?? mintUuid
      yield* storage.fork(branchHeaderOf(branch, journal.header, through, yield* Clock.currentTimeMillis))
      return branch
    }),
    // The turn closes with the scope. The scope's close cannot fail: an end that cannot be stored is its defect, and the turn stays open, as the journal says.
    open: (id) => Effect.flatMap(
      Effect.acquireRelease(begin(id), (open, exit) => Effect.orDie(end(open, exit))),   // Free → TurnOpen, or refused; the end stores core.session.turn.ended with the scope's outcome
      announceStart,
    ),
    // The turn is a span, `session.turn`, around its begin, its body and its end: the session it is of, its number once it
    // opened, and how it ended. A body's work (its memory, its model calls, its tools) is under it.
    turn: (id, body) => Effect.acquireUseRelease(
      begin(id),                                                    // Free → TurnOpen, or refused; stores core.session.turn.started
      (open) => Effect.andThen(Effect.annotateCurrentSpan(TURN_ATTRIBUTE, open.turn.turn), Effect.flatMap(announceStart(open), body)),   // announced inside the turn, so a listener that fails it still closes it
      (open, exit) => Effect.andThen(Effect.annotateCurrentSpan(OUTCOME_ATTRIBUTE, outcomeOf(exit)._tag.toLowerCase()), end(open, exit)),   // stores core.session.turn.ended with the outcome, announces it, frees the session; always runs
    ).pipe(Effect.withSpan("session.turn", { attributes: { [SESSION_ATTRIBUTE]: id, [CONVERSATION_ATTRIBUTE]: id } })),
  })
}))
