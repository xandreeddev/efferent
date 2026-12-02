import { Array as Arr, Cause, Clock, Deferred, Duration, Effect, Exit, Fiber, Layer, Match, Option, Ref, Result, Schema, Scope, Semaphore } from "effect"
import {
  abandonedTurn,
  announced,
  beginTurn,
  Core,
  branchable,
  branchHeaderOf,
  currentFormat,
  cutOf,
  dataOf,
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
  stopOfOutcome,
  JournalStorage,
  JournalStorageError,
  taggedWith,
  turnEnded,
  turnEndedEvent,
  turnStarted,
  turnStartedEvent,
  waitingDelivery,
} from "@xandreed/core"
import type { Admit, AnnouncedEvent, CancelOptions, Decide, KernelEvent, ListenerFailed, LiveDefinition, Noted, OpenSession, Owner, SessionClaim, StoredDraft, StoredEvent, TurnFailure, TurnNumber, TurnOutcome, TurnStop } from "@xandreed/core"
import { CONVERSATION_ATTRIBUTE, OUTCOME_ATTRIBUTE, SESSION_ATTRIBUTE, TURN_ATTRIBUTE } from "../../contracts/turn/telemetry.entity.js"

/**
 * How the session plugin is set up.
 *
 * @public
 */
export interface SessionsOptions {
  /**
   * How long the close of a turn gives its listeners, from the moment its
   * end is stored, on the monotonic clock: the announcements of the
   * session's events stored before the end and still under way (the turn's
   * start and records), and the listeners of `core.session.turn.ended`, all
   * within this one bound. The session stays busy while they run and is
   * free when they are done or, at the latest, after this long, when a
   * listener still running is cut (interrupted, waited for by nobody, and
   * reported once), and each event is handed over all the
   * same, in the order stored, never lost. As the plugin's scope closes, it
   * is also how long the turns it holds are given to close before it writes
   * nothing more. 5 seconds when left out.
   */
  readonly closeWait?: Duration.Input
  /**
   * How long one announcement of a session's event waits for its waiting
   * listeners, from the moment it begins: past it the announcement stops
   * waiting, cuts a listener still running (interrupted, waited for by
   * nobody, reported once) and goes on, so the session's later events are
   * announced; each later event calls that listener afresh. An end's
   * `closeWait` still bounds what comes before it.
   * `closeWait` when left out.
   */
  readonly listenWait?: Duration.Input
  /**
   * How a new session's id is minted. A version 4 UUID from the platform's
   * cryptographic random source when left out; a test supplies its own to
   * have ids it can name.
   */
  readonly mintId?: Effect.Effect<SessionId>
  /**
   * The host's admission of a turn (ADR 0045), run around the append of the turn's start and nothing else, each time
   * one is tried, told the session's owner (ADR 0049): a host runs it in its own transaction beside its own count, or
   * refuses with `NotAdmitted`, and then nothing is stored, announced or held, and the turn is refused as
   * `SessionRefused` `NotAdmitted` in the host's words. Every turn is let through when left out.
   */
  readonly admit?: Admit
  /**
   * How long a turn's claim holds its session (ADR 0044), counted from its start's `at` by the store's clock
   * (`JournalStorage.now`) and recorded in the start: past it, the next `open`, `turn` or `note` of the session closes
   * the turn as `Abandoned`, as a cancel closes one, and goes on; the store refuses the holder's writes past it, and its
   * `closed` completes. A turn's writes do not renew it. A finite duration above zero; any other dies where the layer is
   * built. Turns never expire when left out.
   */
  readonly claim?: SessionClaim
}

/**
 * A turn this process opened: where it is, the last place it wrote at,
 * whether it closed, and the lock its writes take one at a time. The place
 * is unknown after a write whose store reported a failure: it may have
 * kept the event all the same, so the next write reads the place from the
 * store. A write is never interrupted while its store has not answered, and the plugin waits for the answer: a store
 * bounds its own calls (`JournalStorage`). `closedBy` is how it ended once someone other than its scope
 * closed it (ADR 0041), and `cancelledHere` whether a cancel of this plugin
 * did, which stored and announced its end and freed its session.
 */
interface Turn {
  readonly id: SessionId
  readonly turn: TurnNumber
  readonly place: Ref.Ref<Option.Option<Seq>>
  readonly closed: Ref.Ref<boolean>
  readonly writes: Semaphore.Semaphore
  /** Why someone other than its scope stopped it (ADR 0041): what `closed` completes with. */
  readonly closedBy: Deferred.Deferred<TurnStop>
  /** The same stop, once its writes are refused for it: what each refusal of the turn says (`stoppedHere`). */
  readonly stop: Ref.Ref<Option.Option<TurnStop>>
  readonly cancelledHere: Ref.Ref<boolean>
  /** The claim the turn holds its session by, which its end gives back. */
  readonly claim: Claim
  /** Whether a `transact` of the turn is deciding: a cancel then would wait for the lock the decision holds. */
  readonly deciding: Ref.Ref<boolean>
  /** The announcement of the end a cancel of this plugin stored, which the turn's own close waits for, so it frees the session first. */
  readonly cancelEnd: Ref.Ref<Option.Option<Announcement>>
  /** The turn's body under `turn`, once started (`RunningBody`): a cancel of this plugin interrupts it as it stores the end. */
  readonly body: Ref.Ref<Option.Option<RunningBody>>
  /** When its claim runs out by the store's clock (ADR 0044): its start's `at` and the hold the start records; none without a claim. */
  readonly deadline: Option.Option<number>
}

/**
 * A body `turn` runs (`runBody`): the fiber it runs on, a child of the caller's, which stays after the body returned
 * for as long as fibers the body started run, so they live as long as they would on the caller's own fiber; the
 * body's phase, which leaves `Running` once, for `Returned` (the body's own end) or `Stopped` (a cancel or the turn's
 * close, `stopBody`), whichever comes first, in one `Ref.modify`; and a wait for the body to end. The caller's own
 * interrupt does not move it: it interrupts the fiber, as it would interrupt the caller's own children.
 */
interface RunningBody {
  readonly fiber: Fiber.Fiber<unknown, unknown>
  readonly phase: Ref.Ref<"Running" | "Returned" | "Stopped">
  readonly ended: Effect.Effect<void>
}

/**
 * Stop a body still running, waiting for nobody: only one that moved it from `Running` to `Stopped` interrupts its
 * fiber, so a body that returned first is never interrupted, nor the fibers it started.
 */
const stopBody = (body: Option.Option<RunningBody>) => Option.match(body, {
  onNone: () => Effect.void,
  onSome: (running) => Effect.flatMap(
    Ref.modify(running.phase, (phase): readonly [boolean, "Running" | "Returned" | "Stopped"] => phase === "Running" ? [true, "Stopped"] : [false, phase]),
    (won) => won ? Effect.sync(() => running.fiber.interruptUnsafe()) : Effect.void,
  ),
})

/** How an announcement of a session's event ended, for whoever waits for it: a waiting listener's failure, or nothing. */
type Announcement = Deferred.Deferred<Exit.Exit<void, ListenerFailed>>

/**
 * A session's announcements, in the order their events were stored (ADR 0041): each runs once the one before it has
 * ended. `last` is done when the latest one enqueued has; `cut` is the deadline an end sets for the announcements up to
 * it, its own included, past which their waiting listeners are cut short and each event is handed over all the same.
 */
interface Announcer {
  readonly last: Deferred.Deferred<void>
  readonly cut: Deferred.Deferred<number>
}

/** How an event is announced (`enqueue`). */
interface Announce {
  /** Its waiting listeners' failures are reported (`core.listener.failed`), never anyone's to fail with. */
  readonly report: boolean
  /** An end: `closeWait` from now bounds every announcement of the session up to it, its own included. */
  readonly closing: boolean
  /** Waited for, once the announcements before it ended, before its own begins. */
  readonly after: Effect.Effect<void>
  /** Run just before the event is handed over to the background and the stream (`beforeHandOver`). */
  readonly step: Effect.Effect<void>
  /** Run once the announcement ended, however it ended. */
  readonly settle: Effect.Effect<void>
}

/**
 * Where a write to a session comes from, told by the fiber that makes it and never by what a fiber inherits: a
 * `transact`'s decision, on the fiber running `decide`, which holds the turn's write lock (`released` is done once it
 * let go of it); a waiting listener of one of the session's announcements under way, on the listener's own fiber
 * (`waitingDelivery`); or anywhere else. A write from a decision or a listener does not wait for its own announcement,
 * which comes after the one it is part of, or after the lock its fiber holds: it is announced in its place, its
 * listeners' failures reported. A fiber either of them forks writes as any other does.
 */
type Inside =
  | { readonly _tag: "Decision"; readonly released: Deferred.Deferred<void> }
  | { readonly _tag: "Listener" }
  | { readonly _tag: "Outside" }

/** A decision under way, by the fiber that runs its `decide`: the session it is of, and when its lock is let go. */
interface Deciding {
  readonly id: SessionId
  readonly released: Deferred.Deferred<void>
}

/** A claim of a session by this plugin: compared by identity, so only the claim that took a session gives it back. */
interface Claim {
  readonly id: SessionId
}
/** A session this plugin holds: the claim, and the turn it opened, none while it opens or a recovery or a cancel runs. */
interface Hold {
  readonly token: Claim
  readonly opened: Option.Option<Opened>
  /** Done once the claim is given back: the plugin's close waits for it. */
  readonly released: Deferred.Deferred<void>
}

/**
 * The plugin's life, in one `Ref`, so admission and the close's drain are decided in one step each: `Open` takes
 * everything; `Draining` (its scope is closing) begins nothing new (no claim, note, recovery, create or fork) while its
 * turns may still close; `Gone` writes nothing more. `work` counts the steps let in to write and put in line, and the
 * announcements under way: once gone, the close waits for it to come to none (`idle`) before the announcements' scope
 * closes, so every event already in line is announced.
 */
interface Life {
  readonly phase: "Open" | "Draining" | "Gone"
  readonly held: ReadonlyMap<SessionId, Hold>
  readonly work: number
}

/** The outcome a cancel stores (ADR 0041). */
const CANCELLED: TurnOutcome = { _tag: "Interrupted", cancelled: true }
/** The outcome an expired claim stores (ADR 0044): abandoned, marked `expired`, so a holder tells it from a recovery. */
const ABANDONED: TurnOutcome = { _tag: "Abandoned", expired: true }
/** The outcome a recovery stores, and the end of a start no admission let through: abandoned, no more. */
const RECOVERED: TurnOutcome = { _tag: "Abandoned" }

/** What a cancel of this plugin finds the session as: free here, a turn of its own of that number, or busy here. */
type CancelRoute =
  | { readonly _tag: "Free"; readonly token: Claim }
  | { readonly _tag: "Held"; readonly opened: Opened }
  | { readonly _tag: "Busy" }
  | { readonly _tag: "Closing" }
/**
 * A turn as `begin` opened it: the open session a body is given, and the
 * announcement of its start, enqueued in the step that stored it, which the
 * opener waits for before the body runs.
 */
interface Opened {
  readonly turn: Turn
  readonly session: OpenSession
  readonly started: Announcement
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
  /**
   * The scope the plugin's announcements run in: a child of the plugin's, closed after the plugin's own finalizers
   * below have run, so the turns that close as the plugin closes are still announced.
   */
  const scope   = yield* Scope.fork(yield* Effect.scope, "sequential")
  /**
   * The sessions with a turn open or closing in this process: the journal cannot say that an end is still being
   * announced. Each holds its turn once it opened (`register`), none while it opens, or while a recovery or a cancel of
   * this plugin runs: in one `Ref`, so a cancel tells a turn of its own from another writer's in one step (ADR 0041).
   */
  const life    = yield* Ref.make<Life>({ phase: "Open", held: new Map(), work: 0 })
  /** Done once the plugin is gone and its `work` came to none: nothing more is written or announced. */
  const idle    = yield* Deferred.make<void>()
  /** Done once the plugin is gone: a decision's live event in line stops waiting for its lock then (`publish`). */
  const goneNow = yield* Deferred.make<void>()
  const goneError = () => new JournalStorageError({ reason: "Unavailable", message: "the session plugin's scope has closed: it writes nothing more" })
  /** Refuse a write once the plugin is gone, before anything is asked of the store. */
  const gone = Effect.flatMap(Ref.get(life), (now) => now.phase === "Gone" ? Effect.fail(goneError()) : Effect.void)
  /** Refuse what begins something (a note, a recovery, a create, a fork) once the plugin's scope is closing. */
  const ending = Effect.flatMap(Ref.get(life), (now) => now.phase !== "Open" ? Effect.fail(goneError()) : Effect.void)
  /** One piece of work done: once the plugin is gone and none is left, the close goes on. */
  const workDone = Effect.flatMap(
    Ref.modify(life, (now): readonly [boolean, Life] => [now.phase === "Gone" && now.work === 1, { ...now, work: now.work - 1 }]),
    (last) => last ? Effect.asVoid(Deferred.succeed(idle, undefined)) : Effect.void,
  )
  const workBegun = Ref.update(life, (now) => ({ ...now, work: now.work + 1 }))
  /**
   * A step that writes and puts what it wrote in line, let in only while the plugin is not gone, in the same `Ref.modify`
   * that counts it: refused, it asks nothing of the store. Once let in it runs to its end, no interrupt between, and the
   * close waits for it, so what it stores is announced.
   */
  const admitted = <A, E>(step: Effect.Effect<A, E>, begins = false): Effect.Effect<A, E | JournalStorageError> => Effect.uninterruptible(Effect.flatMap(
    // A step that begins something (a new session: a create, a fork) is let in only while the plugin is open.
    Ref.modify(life, (now): readonly [boolean, Life] => now.phase === "Gone" || (begins && now.phase !== "Open") ? [false, now] : [true, { ...now, work: now.work + 1 }]),
    (let_in): Effect.Effect<A, E | JournalStorageError> => let_in ? Effect.ensuring(step, workDone) : Effect.fail(goneError()),
  ))
  /**
   * As the plugin's scope closes (finalizers run last added first): in one step, nothing new begins and the turns it
   * holds then are the ones it waits for, `closeWait` at most, their ends stored and announced (a plugin that depends on
   * this one may be closing at the same time, and close its turns now); then the plugin is gone and lets no write in;
   * then it waits for the writes let in before and for every announcement in line, each bounded by its own
   * `listenWait` and its group's `closeWait`, so every event already in line is announced, in order, and each waiter
   * answered by its announcement; then its announcements' scope closes, with nothing left in it. A turn still open then,
   * its scope outliving the plugin, has its end refused. A store that never answers holds the close as it holds its
   * caller: a store bounds its own calls.
   */
  yield* Effect.addFinalizer(() => Effect.gen(function* () {
    const holds = yield* Ref.modify(life, (now): readonly [ReadonlyArray<Hold>, Life] => [Array.from(now.held.values()), { ...now, phase: "Draining" }])
    // Each turn it holds is told the plugin is closing (its `closed` completes, `closing`, its one stop: a cancel or an
    // expiry after it says the same), so a holder that waits on it can end its turn within `closeWait`: its writes are
    // let in until the plugin is gone.
    yield* Effect.forEach(holds, (hold) => Option.match(hold.opened, { onNone: () => Effect.void, onSome: (opened) => stopped(opened.turn, "closing") }), { concurrency: 1, discard: true })
    yield* Effect.timeoutOption(Effect.forEach(holds, (hold) => Deferred.await(hold.released), { concurrency: "unbounded", discard: true }), options.closeWait ?? "5 seconds")
    const quiet = yield* Ref.modify(life, (now): readonly [boolean, Life] => [now.work === 0, { ...now, phase: "Gone" }])
    yield* Deferred.succeed(goneNow, undefined)
    if (quiet) yield* Deferred.succeed(idle, undefined)
    yield* Deferred.await(idle)
  }))

  /**
   * The store, called as it is: the plugin waits for its answer, whatever it is. A store bounds its own calls, and its
   * error means the write did not happen (`JournalStorage`); one that breaks that rule (an error after it kept the event)
   * is tolerated: the next write reads the place from the store.
   */
  const storage = yield* JournalStorage
  /**
   * Claim a session for this plugin: the claim's own token, which alone releases it, so a late release frees no later
   * claim. Refused once the plugin's scope is closing, in the step the close takes its holds in.
   */
  const claim = (id: SessionId) => Effect.flatMap(Deferred.make<void>(), (released) => Ref.modify(life, (now): readonly [Effect.Effect<Claim, SessionRefused | JournalStorageError>, Life] => {
    if (now.phase !== "Open") return [Effect.fail(goneError()), now]
    if (now.held.has(id)) return [Effect.fail(busy(id, "a turn is open, or its end is being announced")), now]
    const token: Claim = { id }
    return [Effect.succeed(token), { ...now, held: new Map([...now.held, [id, { token, opened: Option.none(), released }]]) }]
  })).pipe(Effect.flatten)
  const register = (token: Claim, opened: Opened) => Ref.update(life, (now) => {
    const entry = now.held.get(token.id)
    return entry !== undefined && entry.token === token ? { ...now, held: new Map([...now.held, [token.id, { ...entry, opened: Option.some(opened) }]]) } : now
  })
  /** Give a claim back, and say so to whoever waits for it (the plugin's close): only the claim whose token this is. */
  const release = (token: Claim) => Effect.flatMap(
    Ref.modify(life, (now): readonly [Option.Option<Deferred.Deferred<void>>, Life] => {
      const entry = now.held.get(token.id)
      return entry !== undefined && entry.token === token ? [Option.some(entry.released), { ...now, held: new Map(Array.from(now.held).filter(([other]) => other !== token.id)) }] : [Option.none(), now]
    }),
    (released) => Option.match(released, { onNone: () => Effect.void, onSome: (done) => Effect.asVoid(Deferred.succeed(done, undefined)) }),
  )

  /** The turn's end in the journal, once someone stored it. */
  const endOf = (open: Turn, events: ReadonlyArray<StoredEvent>) => Arr.findLast(events, (event) => event.name === turnEndedEvent.name && event.turn === open.turn)
  /** How the turn ended in the journal, once another writer closed it: its own end's outcome, read from the events. */
  const endIn = (open: Turn, events: ReadonlyArray<StoredEvent>) => Option.flatMap(endOf(open, events), (event) => Option.map(dataOf(turnEndedEvent, event), (data) => data.outcome))

  /** What a refusal of a stopped turn says of why (ADR 0041). */
  const stopWords: Readonly<Record<TurnStop, string>> = {
    cancelled: "was cancelled",
    expired: "held its session past its claim, and is closed as abandoned",
    recovered: "was closed as abandoned by a recovery while it was held",
    closing: "is stopped: the session plugin that holds it is closing",
  }
  /**
   * Refuse a write of a turn that is closed: one stopped by someone other than its scope says why (`stop`) and, to a
   * turn's caller, whether its body began (`began`), read with `stopOf`; one its own scope closed says it closed.
   */
  const closedHere = (open: Turn, began?: boolean): Effect.Effect<never, SessionRefused> => Effect.flatMap(Ref.get(open.stop), (stop) => Effect.fail(Option.match(stop, {
    onNone: () => new SessionRefused({ reason: "NoOpenTurn", message: `turn ${open.turn} of session ${open.id} has closed` }),
    onSome: (cause) => new SessionRefused({
      reason: "NoOpenTurn",
      message: `turn ${open.turn} of session ${open.id} ${stopWords[cause]}`,
      stop: cause,
      ...(began === undefined ? {} : { began }),
    }),
  })))
  /** Say why the turn was stopped, once: what its `closed` completes with and its later refusals say. */
  const stopped = (open: Turn, cause: TurnStop): Effect.Effect<void> => Effect.andThen(
    Ref.update(open.stop, (now) => Option.orElse(now, () => Option.some(cause))),
    Effect.asVoid(Deferred.succeed(open.closedBy, cause)),
  )
  /** A write of a turn once the plugin is gone: refused before the store is asked, the turn stopped as `closing`. */
  const goneFor = (open: Turn, began?: boolean): Effect.Effect<void, SessionRefused> =>
    Effect.flatMap(Ref.get(life), (now) => now.phase === "Gone" ? Effect.andThen(stopped(open, "closing"), closedHere(open, began)) : Effect.void)

  /** How long a turn's claim holds, in milliseconds (ADR 0044); none without a claim. */
  const holdFor = Option.map(Option.fromNullishOr(options.claim), (claim) => Duration.toMillis(claim.holdFor))
  if (Option.exists(holdFor, (millis) => !(Number.isFinite(millis) && millis > 0))) {
    return yield* Effect.die(new Error(`a session claim holds for a finite time above zero, not ${Option.getOrElse(holdFor, () => 0)} milliseconds`))
  }

  /**
   * The journal as the store holds it now, if it still holds this turn open. Another writer may have closed it
   * (`recover`, a cancel or an expiry: ADR 0041, ADR 0044): the journal is then no longer this turn's to write to, and
   * the turn's `closed` completes with why, read from the end that writer stored, which the write's refusal says too.
   */
  const stillOpen = (open: Turn) => Effect.flatMap(storage.read(open.id), (journal) => {
    const state = sessionStateOf(journal.events)
    return Result.isSuccess(state) && state.success._tag === "TurnOpen" && state.success.turn === open.turn
      ? Effect.succeed(journal.events)
      : Effect.andThen(
        Option.match(Option.flatMap(endIn(open, journal.events), stopOfOutcome), { onNone: () => Effect.void, onSome: (cause) => stopped(open, cause) }),
        closedHere(open),
      )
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
   * the place tried is no writer's progress: the store's failure, which leaves the turn open. With `before`, each try
   * is asked of the store to be stored before then (ADR 0044): the store refuses it past then (`PastDeadline`).
   */
  const store = Effect.fnUntraced(function* (open: Turn, event: StoredDraft, ending: boolean, how: Announce, before: Option.Option<number> = Option.none()) {
    for (let retried = 0; ; retried++) {
      const place = yield* Option.match(yield* Ref.get(open.place), { onNone: () => Effect.map(stillOpen(open), placeOf), onSome: Effect.succeed })
      yield* Ref.set(open.place, Option.none())
      const stored = yield* appendAndEnqueue(open.id, place, open.turn, event, (kept) => announced(open, kept), how, Effect.void, before)
      if (Option.isSome(stored)) {
        yield* Ref.set(open.place, Option.some(stored.value.stored.seq))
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

  /** The monotonic clock, in milliseconds: a deadline is never moved by the wall clock. */
  const now = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos) / 1_000_000)
  /** When the close of a turn whose end is stored now must be done: `closeWait` from now. */
  const closeBy = Effect.map(now, (at) => at + Duration.toMillis(options.closeWait ?? "5 seconds"))

  /**
   * Each session's announcements (ADR 0041), in the order their events were stored: the one place a session's events
   * are published, so no two are heard out of that order, a turn's start and its end, and the next turn's start, among
   * them. An announcer is dropped once its last announcement ended, and made again by the next.
   */
  const announcers = yield* Ref.make<ReadonlyMap<SessionId, Announcer>>(new Map())

  /**
   * The decisions under way, by the id of the fiber that runs each one's `decide` and the session it is of (`Inside`):
   * a `decide` of one session may transact on another on the same fiber, and each is its own session's decision.
   */
  const decisions = yield* Ref.make<ReadonlyMap<string, Deciding>>(new Map())
  const decisionKey = (fiber: number, id: SessionId) => `${fiber} ${id}`
  /** The events whose announcement is waiting for their listeners now: a listener's own fiber of one is inside its session. */
  const announcing = yield* Ref.make<ReadonlySet<KernelEvent>>(new Set())

  /** Where the running fiber writes to the session from (`Inside`), by its own identity. */
  const insideOf = (id: SessionId): Effect.Effect<Inside> => Effect.withFiber((fiber) => Effect.gen(function* () {
    const deciding = (yield* Ref.get(decisions)).get(decisionKey(fiber.id, id))
    if (deciding !== undefined) return { _tag: "Decision", released: deciding.released } as const
    const delivered = yield* waitingDelivery
    if (Option.isSome(delivered) && delivered.value.session === id && (yield* Ref.get(announcing)).has(delivered.value)) return { _tag: "Listener" } as const
    return { _tag: "Outside" } as const
  }))
  /** Whether a write from there waits for its own announcement: only one from outside the session does. */
  const waits = (inside: Inside) => inside._tag === "Outside"

  /** Run `decide` as a decision of the session (`Inside`) on the running fiber, for as long as it runs. */
  const deciding = <A, E, R>(id: SessionId, released: Deferred.Deferred<void>, decide: Effect.Effect<A, E, R>) => Effect.withFiber((fiber) => Effect.acquireUseRelease(
    Ref.update(decisions, (all) => new Map([...all, [decisionKey(fiber.id, id), { id, released }]])),
    () => decide,
    () => Ref.update(decisions, (all) => new Map(Array.from(all).filter(([other]) => other !== decisionKey(fiber.id, id)))),
  ))

  const listenWait = options.listenWait ?? options.closeWait ?? "5 seconds"

  /**
   * What the waiter of an event that was stored and never handed over gets: the plugin's defect, since it happens only
   * when what it announces into was closed under it (`Core` closed before the plugin).
   */
  const notAnnounced = (event: KernelEvent) => Exit.die(new Error(`${event.name} of session ${event.session} was not announced: the Core it is announced on closed before the session plugin`))

  /**
   * Announce one event in its place: its waiting listeners heard until `listenWait` from now, or the deadline of its
   * group (`cut`) passes, whichever comes first; then the announcement stops waiting and leaves a listener still running
   * to run on, its failure reported when it ends. Then `how.step`, and the hand-over to the background and the stream.
   * A listener's own fiber is inside the session while the announcement waits for it (`announcing`). What a waiter gets
   * is a waiting listener's failure, or nothing.
   */
  const announceOne = (event: KernelEvent, how: Announce, cut: Deferred.Deferred<number>) => Effect.gen(function* () {
    const cutting = Effect.flatMap(Deferred.await(cut), (deadline) => Effect.flatMap(now, (at) => Effect.sleep(Duration.millis(Math.max(0, deadline - at)))))
    const stopWaiting = Effect.raceFirst(Effect.sleep(listenWait), cutting)
    const heard = how.report
      ? core.publish(event, { beforeHandOver: how.step, listenerFailures: "report", stopWaiting })
      : core.publish(event, { beforeHandOver: how.step, stopWaiting })
    const ended = yield* Effect.exit(Effect.acquireUseRelease(
      Ref.update(announcing, (all) => new Set([...all, event])),
      () => heard,
      () => Ref.update(announcing, (all) => new Set(Array.from(all).filter((other) => other !== event))),
    ))
    // A publish cut short (the hub shut down under the plugin, which a host that closes `Core` first does) did not hand
    // the event over: its waiter is told so, never told it was heard.
    return Exit.isFailure(ended) && Cause.hasInterruptsOnly(ended.cause) ? notAnnounced(event) : ended
  })

  /**
   * Put an event of the session in line to be announced, after every one put there before it: called in the step that
   * stored it, which no interrupt cuts, so a stored event is never left unannounced and none is announced out of the
   * order stored. Its announcement runs on a fiber of the plugin; `result` is how it ended. An end (`how.closing`) sets
   * the deadline of every announcement up to it, its own included, and starts a new group for those after it.
   */
  const enqueue = (id: SessionId, event: KernelEvent, how: Announce, result: Announcement) => Effect.gen(function* () {
    yield* workBegun                                                // the close waits for this announcement
    const done = yield* Deferred.make<void>()
    const fresh = yield* Deferred.make<number>()
    const following = yield* Deferred.make<number>()
    const [before, cut] = yield* Ref.modify(announcers, (all): readonly [readonly [Option.Option<Deferred.Deferred<void>>, Deferred.Deferred<number>], ReadonlyMap<SessionId, Announcer>] => {
      const at = all.get(id)
      const cut = at === undefined ? fresh : at.cut
      return [[Option.fromNullishOr(at?.last), cut], new Map([...all, [id, { last: done, cut: how.closing ? following : cut }]])]
    })
    if (how.closing) yield* Deferred.succeed(cut, yield* closeBy)
    const forget = Ref.update(announcers, (all) => all.get(id)?.last === done ? new Map(Array.from(all).filter(([other]) => other !== id)) : all)
    const announcing = yield* Effect.forkIn(
      Effect.gen(function* () {
        if (Option.isSome(before)) yield* Deferred.await(before.value)
        yield* how.after
        yield* Deferred.succeed(result, yield* announceOne(event, how, cut))
      }).pipe(
        Effect.ensuring(Deferred.succeed(result, notAnnounced(event))),   // a no-op once it was announced
        Effect.ensuring(how.settle),
        Effect.ensuring(Effect.andThen(Deferred.succeed(done, undefined), forget)),
        Effect.ensuring(workDone),
      ),
      scope,
      { startImmediately: true },
    )
    // The close lets the announcements' scope go only once none is left, so this does not happen; were the scope closed
    // all the same, no fiber starts, and whoever waits for this is told it was not announced, the claim given back.
    if (announcing.pollUnsafe() !== undefined && !(yield* Deferred.isDone(done))) {
      yield* Deferred.succeed(result, notAnnounced(event))
      yield* how.settle
      yield* Effect.andThen(Deferred.succeed(done, undefined), forget)
      yield* workDone
    }
  })

  /** Wait for an announcement to end: a waiting listener's failure is the waiter's. */
  const heardBy = (announcement: Announcement) => Effect.flatMap(Deferred.await(announcement), (ended) => ended)
  /**
   * Wait for an end's announcement (its listeners' failures reported, never the waiter's), keeping how it ended: one
   * not handed over is the waiter's defect, never a success.
   */
  const endHeard = (announcement: Announcement) => Effect.orDie(heardBy(announcement))

  /** How a record or a live event of a turn is announced: its waiters get its failure, unless nobody waits. */
  const told = (report: boolean, after: Effect.Effect<void> = Effect.void): Announce => ({ report, closing: false, after, step: Effect.void, settle: Effect.void })
  /**
   * How an end is announced: it bounds what came before, and gives the claim back just before it is handed over, and
   * again once its announcement ended, however it ended (an announcement cut by the plugin's close never reaches its
   * step). The second is a no-op after the first, and frees no later claim: a release gives back only the claim whose
   * token it holds (`release`), so a next turn opened in between keeps its own.
   */
  const closing = (claim: Claim): Announce => ({ report: true, closing: true, after: Effect.void, step: release(claim), settle: release(claim) })

  const append = (open: Turn) => (event: StoredDraft) => Effect.gen(function* () {
    yield* checked(event, "a turn's body")                          // only what `stored` made, and never core's own
    yield* goneFor(open)                                            // nothing more once the plugin is gone: stopped, closing
    const inside = yield* insideOf(open.id)
    const kept = yield* open.writes.withPermits(1)(Effect.gen(function* () {   // one write at a time, the end's included
      if (yield* Ref.get(open.closed)) return yield* closedHere(open)
      // In the journal, after any note before it, before the turn's claim runs out (ADR 0044), and in line to be announced.
      return yield* withinClaim(open, store(open, event, false, told(!waits(inside)), open.deadline))
    }))
    if (waits(inside)) yield* heardBy(kept.announcement)            // then announced, in the order stored, before the turn's end
    return kept.stored
  })

  /**
   * Put a record at `place`, or give none when another writer took it (`SeqConflict`): the caller reads the journal
   * again and decides what to do there. With `before`, only before then by the store's clock (ADR 0044).
   */
  const appendAt = (id: SessionId, place: Seq, turn: TurnNumber, event: StoredDraft, before: Option.Option<number> = Option.none()): Effect.Effect<Option.Option<StoredEvent>, JournalStorageError> =>
    storage.append(id, place, turn, event, Option.isSome(before) ? { before: before.value } : undefined).pipe(
      Effect.map(Option.some),
      Effect.catchTag("JournalStorageError", (error) => error.reason === "SeqConflict" ? Effect.succeed(Option.none<StoredEvent>()) : Effect.fail(error)),
    )

  /**
   * `appendAt`, and the record put in line to be announced, in one step no interrupt cuts, let in only while the plugin
   * is not gone (`admitted`): a store asked is waited for until it answers, and a record it kept is in line (`enqueue`),
   * so no stored record is left unannounced, whoever is interrupted. A writer interrupted while its store has not
   * answered waits for the answer: a store bounds its own calls. `marked` runs once the store kept the record and
   * before it is in line, so what it marks (a turn closed by a cancel) holds before any listener of the record can run.
   */
  const appendAndEnqueue = (id: SessionId, place: Seq, turn: TurnNumber, draft: StoredDraft, event: (kept: StoredEvent) => AnnouncedEvent, how: Announce, marked: Effect.Effect<void> = Effect.void, before: Option.Option<number> = Option.none()) =>
    admitted(Effect.flatMap(appendAt(id, place, turn, draft, before), (stored) => Option.match(stored, {
      onNone: () => Effect.succeed(Option.none<{ readonly stored: StoredEvent; readonly announcement: Announcement }>()),
      onSome: (kept) => Effect.flatMap(Deferred.make<Exit.Exit<void, ListenerFailed>>(), (announcement) =>
        Effect.as(Effect.andThen(marked, enqueue(id, event(kept), how, announcement)), Option.some({ stored: kept, announcement }))),
    })))

  /**
   * Check, then append, in a turn (ADR 0040): the journal read, `decide` called with it and its record stored at the
   * place read, under the turn's lock, so no write of this turn comes between; another writer's note there has
   * `decide` called again, on the journal as it stands then. The record is put in line to be announced in the step
   * that stored it, and announced as an append's. The decision is the session's (`Inside`) on the fiber that runs
   * `decide`: a live event it publishes there on the turn is put in line, before its record, and not waited for, its
   * listeners' failures reported, since a waiting listener of it that writes to the turn would wait for the lock the
   * decision holds. A fiber `decide` forks is not the decision's: its writes take the lock, so `decide` must not wait
   * for one that writes to the turn.
   */
  const transact = (open: Turn) => <A, E, R>(decide: Decide<A, E, R>): Effect.Effect<Noted<A>, E | JournalStorageError | ListenerFailed | SessionRefused, R> => Effect.gen(function* () {
    yield* goneFor(open)
    const inside = yield* insideOf(open.id)
    const released = yield* Deferred.make<void>()
    const noted = yield* open.writes.withPermits(1)(Effect.gen(function* () {
      for (let retried = 0; ; retried++) {
        if (yield* Ref.get(open.closed)) return yield* closedHere(open)
        const events = yield* stillOpen(open)
        // A cancel of this turn while it decides would wait for the lock the decision holds: it is refused instead.
        const decided = yield* deciding(open.id, released, Effect.ensuring(Effect.andThen(Ref.set(open.deciding, true), decide(events)), Ref.set(open.deciding, false)))
        if (Option.isNone(decided.draft)) return { result: decided.result, stored: Option.none<{ readonly stored: StoredEvent; readonly announcement: Announcement }>() }
        yield* checked(decided.draft.value, "a turn's body")
        yield* Ref.set(open.place, Option.none())
        // Stored before the turn's claim runs out, however long `decide` took (ADR 0044).
        const stored = yield* withinClaim(open, appendAndEnqueue(open.id, placeOf(events), open.turn, decided.draft.value, (kept) => announced(open, kept), told(!waits(inside)), Effect.void, open.deadline))
        if (Option.isSome(stored)) {
          yield* Ref.set(open.place, Option.some(stored.value.stored.seq))
          return { result: decided.result, stored }
        }
        if (retried >= RETRIES) return yield* Effect.fail(contended(open.id, `a check-then-append of turn ${open.turn}`))
      }
    })).pipe(Effect.ensuring(Deferred.succeed(released, undefined)))   // what the decision said is announced from here
    if (waits(inside) && Option.isSome(noted.stored)) yield* heardBy(noted.stored.value.announcement)
    return { result: noted.result, stored: Option.map(noted.stored, (kept) => kept.stored) }
  })

  /**
   * Take a note (ADR 0040): outside any turn, whether one is open or not, claiming nothing. The journal read, the
   * turn the note names (the open one, or the next of a free session), `decide` called, and its record stored at the
   * place read; another writer's record there has `decide` called again on the journal as it stands then. The record
   * is announced after its store, on a fiber of the plugin started in the step that stored it, so it is never left
   * unannounced, and waited for. It is not put in line with the turn's announcements: a note waits for no turn, and a
   * listener of it that never returns holds up no turn, so a note may be handed over out of the journal's order.
   */
  const note = <A, E, R>(id: SessionId, decide: Decide<A, E, R>): Effect.Effect<Noted<A>, E | TurnFailure, R> => Effect.gen(function* () {
    yield* ending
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
      const draft = decided.draft.value
      const stored = yield* admitted(Effect.flatMap(appendAt(id, placeOf(journal.events), turn, draft), (kept) => Option.match(kept, {
        onNone: () => Effect.succeed(Option.none<readonly [StoredEvent, Fiber.Fiber<void, ListenerFailed>]>()),
        onSome: (event) => Effect.andThen(workBegun, Effect.map(
          Effect.forkIn(Effect.ensuring(core.publish(announced({ id }, event), { stopWaiting: Effect.sleep(listenWait) }), workDone), scope, { startImmediately: true }),
          (announcing) => Option.some([event, announcing] as const),
        )),
      })), true)   // a note begins something: let in only while the plugin is open
      if (Option.isSome(stored)) {
        const [event, announcement] = stored.value
        // Its waiting listeners' failure is the caller's. The close waits for it, so it is not cut; one cut all the same
        // was not handed over, which the caller is told.
        const heard = yield* Fiber.await(announcement)
        if (Exit.isFailure(heard)) yield* (Cause.hasInterruptsOnly(heard.cause) ? notAnnounced(announced({ id }, event)) : heard)
        return { result: decided.result, stored: Option.some(event) }
      }
      if (retried >= RETRIES) return yield* Effect.fail(contended(id, "a note"))
    }
  }).pipe(Effect.withSpan("session.note", { attributes: { [SESSION_ATTRIBUTE]: id } }))

  /**
   * Publish a live event about an open turn, in line with the session's announcements, and wait for it; a turn that
   * closed publishes nothing. Said inside the session (a decision, or a listener of its announcements), it is not
   * waited for, and its listeners' failures are reported.
   */
  const publish = (open: Turn) => <D extends Schema.Json>(definition: LiveDefinition<D>, data: D) => Effect.gen(function* () {
    const inside = yield* insideOf(open.id)
    // Said in a decision: announced once its lock is let go, so a waiting listener of it may write to the turn; or once
    // the plugin is gone, when the decision can store nothing more, so a `decide` that never returns holds no close.
    const after = inside._tag === "Decision" ? Effect.raceFirst(Deferred.await(inside.released), Deferred.await(goneNow)) : Effect.void
    const announcement = yield* Deferred.make<Exit.Exit<void, ListenerFailed>>()
    // The check and the place in line under the turn's lock, which the end and a cancel take to store the end: a live
    // event is never put in line after its turn's end, nor after a cancel's mark (`closed`, set under that lock in the
    // step that stores the cancel's end). A decision holds that lock already. A plugin that is gone publishes nothing:
    // its turns are as closed.
    const said = Effect.catchTag(admitted(Effect.gen(function* () {
      if (yield* Ref.get(open.closed)) return yield* closedHere(open)
      yield* enqueue(open.id, live(definition, open, data), told(!waits(inside), after), announcement)
    })), "JournalStorageError", () => Effect.andThen(stopped(open, "closing"), closedHere(open)))
    yield* inside._tag === "Decision" ? said : open.writes.withPermits(1)(said)
    if (waits(inside)) yield* heardBy(announcement)
  })

  /**
   * The claim on the journal: `core.session.turn.started` stored at the next place of a free session, read now (the
   * store is the truth). A conflict there is another writer's: a turn it opened is `SessionBusy`, not a storage
   * failure, and a note it took the place with (ADR 0040) is passed: the journal is read again, and the claim made
   * after it, under the number the session then opens with. In the step that stored the start, no interrupt between,
   * the turn is made, registered as this plugin's (a cancel now finds it as its own) and its start put in line to be
   * announced (`opening`).
   */
  const claimTurn = Effect.fnUntraced(function* (token: Claim) {
    const id = token.id
    for (let retried = 0; ; retried++) {
      const journal = yield* storage.read(id)
      yield* Effect.fromResult(currentFormat(journal.header))        // a journal of another format is not written to, or migrated
      const state = yield* Effect.fromResult(sessionStateOf(journal.events))
      const begun = beginTurn(state)                                // Free → TurnOpen, or SessionBusy
      if (Result.isFailure(begun)) return yield* Effect.fail(retried === 0 ? begun.failure : busy(id, "another writer opened a turn"))
      const { turn } = begun.success
      // Let in, its store, the turn made and its start in line are one step: a start the close's drain admitted is
      // stored, put in line and announced whole; one it did not is refused before the store is asked.
      const opened = yield* admitted(Effect.flatMap(admittedStart(id, journal.header.owner, placeOf(journal.events), turn), (stored) => Option.match(stored, {
        onNone: () => Effect.succeed(Option.none<Opened>()),
        onSome: (started) => Effect.map(opening(token, turn, started), Option.some),
      })))
      if (Option.isSome(opened)) return opened.value
      if (retried >= RETRIES) return yield* Effect.fail(contended(id, "the start of a turn"))
    }
  })

  /**
   * A turn's start stored at `place`, inside the host's admission (ADR 0045) when it gave one, or none when another
   * writer took the place. The admission is around the store's own append, before a conflict is read as none: a start
   * that lost its place fails inside it, so a host's transaction around it rolls back, and the next try is admitted
   * again. An admission that refuses or breaks after the store kept the start leaves a start no turn holds: on a store
   * outside the host's transaction it is still in the journal, and is closed (`unadmitted`); a start the host's
   * transaction rolled back is not, and nothing is done. Under a claim (ADR 0044) the start records the hold. The
   * admission is told the session's owner as its header names it, and a host's `NotAdmitted` refuses the turn as
   * `SessionRefused` `NotAdmitted` in the host's words (ADR 0049).
   */
  const admittedStart = (id: SessionId, owner: Owner, place: Seq, turn: TurnNumber): Effect.Effect<Option.Option<StoredEvent>, JournalStorageError | SessionRefused> => {
    const draft = turnStarted(turn, Option.getOrUndefined(holdFor))
    const conflict = (stored: Effect.Effect<StoredEvent, JournalStorageError | SessionRefused>) => stored.pipe(
      Effect.map(Option.some),
      Effect.catchTag("JournalStorageError", (error) => error.reason === "SeqConflict" ? Effect.succeed(Option.none<StoredEvent>()) : Effect.fail(error)),
    )
    const admit = options.admit
    if (admit === undefined) return conflict(storage.append(id, place, turn, draft))
    return Effect.flatMap(Ref.make(Option.none<StoredEvent>()), (kept) => conflict(
      admit(Effect.tap(storage.append(id, place, turn, draft), (started) => Ref.set(kept, Option.some(started))), { id, turn, owner }).pipe(
        Effect.onError(() => Effect.flatMap(Ref.get(kept), Option.match({ onNone: () => Effect.void, onSome: (started) => unadmitted(id, started) }))),
        Effect.catchTag("NotAdmitted", (refused) => Effect.fail(new SessionRefused({ reason: "NotAdmitted", message: refused.message }))),
      )))
  }

  /**
   * A start the store reported kept, whose admission then refused or broke (ADR 0045): read back from the journal, since
   * a host's transaction may have rolled it back. Still there, it is a start no turn holds, which would keep the session
   * busy: it is put in line, its end, `Abandoned`, stored after it and put in line too, so both are announced and the
   * session is free. Run inside the start's step, which no interrupt cuts; a failure here is logged, and the admission's
   * own is what the caller gets.
   */
  const unadmitted = (id: SessionId, started: StoredEvent) => Effect.gen(function* () {
    const journal = yield* storage.read(id)
    const kept = journal.events.some((event) => event.seq === started.seq && event.name === turnStartedEvent.name && event.turn === started.turn && event.at === started.at)
    if (!kept) return
    yield* enqueue(id, announced({ id }, started), told(true), yield* Deferred.make<Exit.Exit<void, ListenerFailed>>())
    yield* closeOpen(id, started.turn, RECOVERED, { report: true, closing: true, after: Effect.void, step: Effect.void, settle: Effect.void })
  }).pipe(Effect.ignore({ log: "Warn", message: "a start whose admission failed could not be closed" }))

  /** A turn whose start is stored: made, registered, and its start put in line to be announced, its failure the opener's. */
  const opening = Effect.fnUntraced(function* (token: Claim, turn: TurnNumber, started: StoredEvent) {
    const id = token.id
    const open: Turn = {
      id,
      turn,
      place: yield* Ref.make(Option.some(started.seq)),
      closed: yield* Ref.make(false),
      writes: yield* Semaphore.make(1),
      closedBy: yield* Deferred.make<TurnStop>(),
      stop: yield* Ref.make(Option.none<TurnStop>()),
      cancelledHere: yield* Ref.make(false),
      claim: token,
      deciding: yield* Ref.make(false),
      cancelEnd: yield* Ref.make(Option.none<Announcement>()),
      body: yield* Ref.make(Option.none<RunningBody>()),
      deadline: Option.map(holdFor, (millis) => started.at + millis),   // the hold its start records (ADR 0044)
    }
    const session: OpenSession = {
      id,
      turn,
      journal: Effect.map(storage.read(id), (now) => now.events),
      append: append(open),
      transact: transact(open),
      publish: publish(open),
      closed: Deferred.await(open.closedBy),
    }
    const opened: Opened = { turn: open, session, started: yield* Deferred.make<Exit.Exit<void, ListenerFailed>>() }
    // Under the turn's lock, which a cancel takes before it stores the end: a cancel that finds the turn registered
    // waits until its start is in line, so the end is never put in line before it.
    yield* open.writes.withPermits(1)(Effect.andThen(
      register(token, opened),                                      // a cancel of this plugin now finds it as its own
      enqueue(id, announced(open, started), told(false), opened.started),
    ))
    return opened
  })

  const begin = Effect.fn("session.begin")(function* (id: SessionId) {
    yield* ending
    const token = yield* claim(id)                                // one turn at a time here, until its end was announced
    return yield* claimTurn(token).pipe(Effect.onExit((exit) => Exit.isFailure(exit) ? release(token) : Effect.void))   // a turn that did not open, for whatever reason, holds nothing
  })

  const end = Effect.fn("session.end")(function* (open: Opened, exit: Exit.Exit<unknown, unknown>) {
    const { id, turn } = open.turn
    yield* Ref.set(open.turn.closed, true)                          // nothing is appended to this turn from here on
    // In the journal first, after a write still under way. A turn whose end cannot be stored stays open, as the journal
    // says it is: the caller gets the failure. A turn another writer closed has its end in the journal already: nothing
    // is stored, and that end is the one announced here, so this process hears its turn close. A turn a cancel of this
    // plugin closed (ADR 0041) has its end stored and announced and its session freed already: nothing is done here,
    // since the session may be another turn's by now. The end is put in line to be announced in the step that stored
    // it (`closing`): after every event of the session stored before it, the start and the turn's records among them,
    // each of whose listeners it gives `closeWait` at most; the claim given back just before it is handed over.
    const ended = yield* open.turn.writes.withPermits(1)(Effect.gen(function* () {
      if (yield* Ref.get(open.turn.cancelledHere)) return Option.none<Announcement>()
      // Once the plugin is gone the end is not stored: the turn stays open in the journal, and its caller is told it
      // was stopped, `closing`, its body having run.
      yield* goneFor(open.turn, true)
      // Past its claim, the turn ends as abandoned, whatever its body did: the end anyone else would store, and the
      // store says which, in the step that stores it (ADR 0044).
      const own = store(open.turn, turnEnded(turn, outcomeOf(exit)), true, closing(open.turn.claim), open.turn.deadline)
      const ending = Option.isNone(open.turn.deadline) ? own : Effect.catchTag(own, "JournalStorageError", (error) =>
        error.reason === "PastDeadline" ? store(open.turn, turnEnded(turn, ABANDONED), true, closing(open.turn.claim)) : Effect.fail(error))
      const kept = yield* ending.pipe(
        Effect.map((stored) => stored.announcement),
        Effect.catchTag("SessionRefused", (refused) => Effect.uninterruptibleMask((restore) => Effect.flatMap(restore(storage.read(id)), (journal) => Option.match(
          Arr.findLast(journal.events, (event) => event.name === turnEndedEvent.name && event.turn === turn),
          {
            onNone: (): Effect.Effect<Announcement, SessionRefused | JournalStorageError> => Effect.fail(refused),
            onSome: (theirs): Effect.Effect<Announcement, SessionRefused | JournalStorageError> => Effect.flatMap(Deferred.make<Exit.Exit<void, ListenerFailed>>(), (announcement) =>
              Effect.as(admitted(enqueue(id, announced(open.turn, theirs), closing(open.turn.claim), announcement)), announcement)),
          },
        )))),
      )
      return Option.some(kept)
    })).pipe(
      Effect.onExit((stored) => Exit.isFailure(stored) ? release(open.turn.claim) : Effect.void),
    )
    if (Option.isNone(ended)) {
      // Closed by a cancel of this plugin: its announcement frees the session, and the turn returns once it has, so the
      // host's next turn on this fiber finds the session free.
      const cancelEnd = yield* Ref.get(open.turn.cancelEnd)
      if (Option.isSome(cancelEnd)) yield* Effect.interruptible(endHeard(cancelEnd.value))
      return
    }
    // Then announced, on a fiber of the plugin, and only then is the session free: the next turn's events come after
    // this end. The caller waits while it is not interrupted; the session is held `closeWait` past the end's store at most.
    yield* Effect.interruptible(endHeard(ended.value))
  })

  /**
   * Store the end of an abandoned turn after the last place read. Another writer's record between the two is a note
   * (ADR 0040), since the host says the turn's writer is gone: the journal is read again and, while it still holds the
   * turn open, the end is stored after it. A turn closed or opened by then is another writer's, which is alive: busy.
   * The end is put in line to be announced in the step that stored it, as `how` says.
   */
  const closeAbandoned = Effect.fnUntraced(function* (id: SessionId, turn: TurnNumber, read: Seq, how: Announce) {
    let place = read
    for (let retried = 0; ; retried++) {
      const ended = yield* appendAndEnqueue(id, place, turn, turnEnded(turn, { _tag: "Abandoned" }), (kept) => announced({ id }, kept), how)
      if (Option.isSome(ended)) return ended.value.announcement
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
   * last place read, and after any note stored since (`closeAbandoned`), and announced as the end of a turn of this
   * process is (`closing`): the claim is given back just before it is handed over, by its announcement alone once it is
   * in line, so a recovery cut short after its store still announces it and frees the session then.
   */
  const recover = Effect.fn("session.recover")(function* (id: SessionId) {
    yield* ending
    // The claim and the release that gives it back, the end's store and its place in line, are steps no interrupt comes
    // between: only the reads and the wait for the announcement are interruptible.
    return yield* Effect.uninterruptibleMask((restore) => Effect.flatMap(claim(id), (token) => Effect.gen(function* () {
      const journal = yield* restore(storage.read(id))
      yield* Effect.fromResult(currentFormat(journal.header))
      const state = yield* Effect.fromResult(sessionStateOf(journal.events))
      const abandoned = abandonedTurn(state)
      if (Option.isNone(abandoned)) return Option.none<readonly [TurnNumber, Announcement]>()
      return Option.some([abandoned.value, yield* closeAbandoned(id, abandoned.value, placeOf(journal.events), closing(token))] as const)
    }).pipe(
      // Given back here only when no end is in line: once one is, its announcement gives it back.
      Effect.onExit((exit) => Exit.isFailure(exit) || Option.isNone(exit.value) ? release(token) : Effect.void),
      Effect.flatMap((ended) => Option.match(ended, {
        onNone: () => Effect.succeed(Option.none<TurnNumber>()),
        onSome: ([turn, announcement]) => Effect.as(restore(endHeard(announcement)), Option.some(turn)),
      })),
    )))
  })

  /**
   * Store a cancel's end of turn `turn` (ADR 0041) at the last place, while the journal holds that turn open; another
   * writer's record there has the journal read again. None when the turn is not open (free, another turn, closed by
   * then); a place taken every time it is tried is `Contended`, and nothing is stored. The end is put in line to be
   * announced in the step that stored it, as `how` says.
   */
  const closeOpen = Effect.fnUntraced(function* (id: SessionId, turn: TurnNumber, outcome: TurnOutcome, how: Announce, marked: Effect.Effect<void> = Effect.void) {
    for (let retried = 0; ; retried++) {
      const journal = yield* storage.read(id)
      yield* Effect.fromResult(currentFormat(journal.header))       // a journal of another format is not written to
      const state = yield* Effect.fromResult(sessionStateOf(journal.events))
      if (!(state._tag === "TurnOpen" && state.turn === turn)) return Option.none<Announcement>()
      const ended = yield* appendAndEnqueue(id, placeOf(journal.events), turn, turnEnded(turn, outcome), (kept) => announced({ id }, kept), how, marked)
      if (Option.isSome(ended)) return Option.some(ended.value.announcement)
      if (retried >= RETRIES) return yield* Effect.fail(contended(id, `the ${outcome === ABANDONED ? "expiry" : "cancel"} of turn ${turn}`))
    }
  })

  /**
   * Cancel a turn of this plugin: under its write lock, so no write of it comes between, the end stored and put in line
   * to be announced, the turn marked closed by the cancel and its `closed` completed, in one step no interrupt cuts. The
   * end is announced as the turn's own close would announce it (`closing`): after every event of the session stored
   * before it, the turn's start among them, the session freed just before it is handed over; so a cancel cut short
   * never leaves a closed turn holding its session. The cancel waits for that announcement, so the session is free when
   * it returns; but one said to come from a waiting listener (`fromListener`) returns once the end is stored, since the
   * announcement that listener is part of is one the end comes after. A cancel while a `transact` of the turn decides
   * is busy: it would wait for the lock the decision holds, the decision's own cancel included. An expiry (ADR 0044) is
   * a cancel with the outcome `Abandoned`.
   */
  const cancelHeld = (opened: Opened, outcome: TurnOutcome, fromListener: boolean, restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>) => Effect.gen(function* () {
    const open = opened.turn
    if (yield* Ref.get(open.deciding)) return yield* Effect.fail(busy(open.id, `a check-then-append of turn ${open.turn} is deciding: cancel it again once it has`))
    const closed = yield* restore(open.writes.withPermits(1)(Effect.uninterruptible(closeHeld(open, outcome))))
    if (Option.isNone(closed)) return false
    if (!fromListener) yield* restore(endHeard(closed.value.announcement))
    return closed.value.stored
  })

  /**
   * Mark a turn of this plugin closed by an end someone other than its scope stored, once that end is stored and
   * before it is in line, so no listener can run between the two and find the turn open: its writes and publishes
   * refused, its close storing, announcing and freeing nothing, its `closed` completed with the end's outcome, and its
   * body, when it runs under `turn`, stopped (`stopBody`), the signal sent at once and waited for by nobody, so nothing
   * of it runs after the end is stored but its finalizers. One run where interrupts are masked runs on.
   */
  const markedClosed = (open: Turn, outcome: TurnOutcome) => Effect.all([
    Ref.set(open.closed, true),
    Ref.set(open.cancelledHere, true),
    Ref.set(open.place, Option.none()),
    stopped(open, Option.getOrElse(stopOfOutcome(outcome), () => "recovered" as const)),
    Effect.flatMap(Ref.get(open.body), stopBody),
  ], { concurrency: 1, discard: true })

  /**
   * Close a turn of this plugin by storing its end, `outcome`, under its write lock, which the caller holds, and with
   * no interrupt between: the end stored, the turn marked closed (`markedClosed`) and the end put in line to be
   * announced as the turn's own close would (`closing`), in one step. A cancel's (`cancelHeld`) and an expiry's, the
   * holder's own (`expire`) or another of this plugin's (`closeExpired`): one step, whichever. None for a turn closed
   * here by then. A turn another writer closed by then, while its own scope has not, is closed here with that writer's
   * end, which is put in line the same way (`stored` false), so its session is freed here (ADR 0044); a turn its own
   * scope closed has its end stored and being announced, and its `closed` stays pending.
   */
  const closeHeld = (open: Turn, outcome: TurnOutcome) => Effect.gen(function* () {
    if (yield* Ref.get(open.cancelledHere)) return Option.none<{ readonly announcement: Announcement; readonly stored: boolean }>()
    const ended = yield* closeOpen(open.id, open.turn, outcome, closing(open.claim), markedClosed(open, outcome))
    if (Option.isSome(ended)) {
      yield* Ref.set(open.cancelEnd, ended)
      return Option.some({ announcement: ended.value, stored: true })
    }
    if (yield* Ref.get(open.closed)) return Option.none<{ readonly announcement: Announcement; readonly stored: boolean }>()
    const theirs = endOf(open, (yield* storage.read(open.id)).events)
    if (Option.isNone(theirs)) return Option.none<{ readonly announcement: Announcement; readonly stored: boolean }>()
    const announcement = yield* Deferred.make<Exit.Exit<void, ListenerFailed>>()
    const theirOutcome = Option.getOrElse(Option.map(dataOf(turnEndedEvent, theirs.value), (data) => data.outcome), () => ABANDONED)
    yield* admitted(Effect.andThen(markedClosed(open, theirOutcome), enqueue(open.id, announced(open, theirs.value), closing(open.claim), announcement)))
    yield* Ref.set(open.cancelEnd, Option.some(announcement))
    return Option.some({ announcement, stored: false })
  })

  /**
   * A write of a turn under a claim (ADR 0044), asked of the store to be stored before the turn's deadline: refused
   * there (`PastDeadline`), decided by the store in the step that would have stored it, the turn expires (`expire`)
   * and the write is refused. `write` alone, not a step more, for a turn with no claim.
   */
  const withinClaim = <A>(open: Turn, write: Effect.Effect<A, JournalStorageError | SessionRefused>): Effect.Effect<A, JournalStorageError | SessionRefused> =>
    Option.isNone(open.deadline) ? write : Effect.catchTag(write, "JournalStorageError", (error) => error.reason === "PastDeadline" ? expire(open) : Effect.fail(error))

  /**
   * A turn its own write found past its claim (ADR 0044), under the turn's lock, which the writer holds: closed as a
   * cancel of this plugin closes it, with `Abandoned` (`closeHeld`), its end stored, the turn marked closed, its body
   * stopped and the end put in line in one step no interrupt cuts; then the write is refused. The writer does not wait
   * for the end's announcement.
   */
  const expire = (open: Turn): Effect.Effect<never, JournalStorageError | SessionRefused> => Effect.andThen(
    // A journal this turn has written to and cannot read back is no turn's to go on with: the writer's defect.
    Effect.uninterruptible(Effect.catchTag(closeHeld(open, ABANDONED), "UnknownRecord", (unreadable) => Effect.die(unreadable))),
    closedHere(open),
  )

  /**
   * Cancel a turn no turn of this plugin holds: another writer's. The session is claimed while this runs, so no turn
   * of this plugin opens under it; the end is announced as `recover` announces its own (`closing`), the session freed
   * just before it is handed over, by that announcement alone once the end is in line.
   */
  const cancelFree = (token: Claim, turn: TurnNumber, outcome: TurnOutcome, fromListener: boolean, restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>) => Effect.gen(function* () {
    const id = token.id
    // Run where the claim was taken, with no interrupt between: the claim is given back on every way out.
    const ended = yield* closeOpen(id, turn, outcome, closing(token)).pipe(Effect.onExit((exit) => Exit.isFailure(exit) ? release(token) : Effect.void))
    if (Option.isNone(ended)) return yield* Effect.as(release(token), false)
    if (!fromListener) yield* restore(endHeard(ended.value))
    return true
  })

  /** A cancel while a turn of this plugin opens or closes, or a recovery or a cancel runs: false for a turn not open, else busy. */
  const cancelBusy = (id: SessionId, turn: TurnNumber) => Effect.gen(function* () {
    const journal = yield* storage.read(id)
    const state = yield* Effect.fromResult(sessionStateOf(journal.events))
    return state._tag === "TurnOpen" && state.turn === turn
      ? yield* Effect.fail(busy(id, `a turn of this process is opening or closing, or a recovery or a cancel runs: cancel turn ${turn} again`))
      : false
  })

  /**
   * Cancel turn `turn` of the session, whoever holds it (ADR 0041): a turn of this plugin, at once; another writer's,
   * which learns of it at its next write. The session's state in this plugin, read and claimed in one step, says which.
   * An expired claim (ADR 0044) closes the turn the same way, with the outcome `Abandoned`. `fromListener`: the closer
   * does not wait for the end's announcement.
   */
  const closeTurn = (span: string, outcome: TurnOutcome) => Effect.fn(span)(function* (id: SessionId, turn: TurnNumber, fromListener: boolean) {
    yield* Effect.annotateCurrentSpan(SESSION_ATTRIBUTE, id)
    yield* gone
    const released = yield* Deferred.make<void>()
    // Reading and claiming the session, and the steps that give a claim back, with no interrupt between: only the waits
    // (for the turn's lock, for the end's announcement, for a read when busy here) are interruptible.
    return yield* Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      const route = yield* Ref.modify(life, (now): readonly [CancelRoute, Life] => {
        const entry = now.held.get(id)
        if (entry === undefined) {
          // Claiming a free session begins something: refused once the plugin's scope is closing.
          if (now.phase !== "Open") return [{ _tag: "Closing" }, now]
          const token: Claim = { id }
          return [{ _tag: "Free", token }, { ...now, held: new Map([...now.held, [id, { token, opened: Option.none(), released }]]) }]
        }
        return Option.match(Option.filter(entry.opened, (opened) => opened.turn.turn === turn), {
          onNone: (): readonly [CancelRoute, Life] => [{ _tag: "Busy" }, now],
          onSome: (opened): readonly [CancelRoute, Life] => [{ _tag: "Held", opened }, now],
        })
      })
      return yield* Match.valueTags(route, {
        Closing: () => Effect.fail(goneError()),
        Free: ({ token }) => cancelFree(token, turn, outcome, fromListener, restore),
        Held: ({ opened }) => cancelHeld(opened, outcome, fromListener, restore),
        Busy: () => restore(cancelBusy(id, turn)),
      })
    }))
  })
  const cancelTurn = closeTurn("session.cancel", CANCELLED)
  const cancel = (id: SessionId, turn: TurnNumber, cancelOptions?: CancelOptions) => cancelTurn(id, turn, cancelOptions?.fromListener === true)
  /**
   * Close an expired turn (ADR 0044) by storing its `Abandoned` end, whoever holds it: the one function the next open,
   * turn or note of its session closes it with. It goes the cancel's way: its end stored and put in line in the
   * cancel's one step, the turn marked closed and its body stopped as a cancel stops it.
   */
  const closeExpired = closeTurn("session.expire", ABANDONED)

  /**
   * The turn the journal holds open and the time its claim runs out by (ADR 0044): its start's `at` and the hold that
   * start records. None for a free session, and for a turn whose start records no hold, which never expires.
   */
  const claimedTurnOf = (events: ReadonlyArray<StoredEvent>) => {
    const state = sessionStateOf(events)
    if (!(Result.isSuccess(state) && state.success._tag === "TurnOpen")) return Option.none<{ readonly turn: TurnNumber; readonly deadline: number }>()
    const turn = state.success.turn
    return Option.flatMap(Arr.findLast(events, (event) => event.name === turnStartedEvent.name && event.turn === turn), (started) => Option.flatMap(
      dataOf(turnStartedEvent, started),
      (data) => data.holdFor === undefined ? Option.none() : Option.some({ turn, deadline: started.at + data.holdFor }),
    ))
  }

  /** Whether the journal holds turn `turn` open. */
  const holdsOpen = (events: ReadonlyArray<StoredEvent>, turn: TurnNumber) => {
    const state = sessionStateOf(events)
    return Result.isSuccess(state) && state.success._tag === "TurnOpen" && state.success.turn === turn
  }

  /**
   * Wait for the end of a turn of this plugin that a cancel or an expiry put in line to be announced, which frees its
   * session: the next turn of the session then opens, rather than finding it busy.
   */
  const endAnnounced = (id: SessionId) => Effect.flatMap(Ref.get(life), (now) => Option.match(Option.flatMap(Option.fromNullishOr(now.held.get(id)), (hold) => hold.opened), {
    onNone: () => Effect.void,
    onSome: (opened) => Effect.flatMap(Ref.get(opened.turn.cancelEnd), (pending) => Option.match(pending, { onNone: () => Effect.void, onSome: (announcement) => Effect.asVoid(Deferred.await(announcement)) })),
  }))

  /**
   * Before an `open`, a `turn` or a `note` goes on (ADR 0044): a turn of this plugin that another writer closed, while
   * its body still runs, has that end taken as its own (`closeExpired`, which finds it closed), so its session is free
   * here; and a turn the journal holds open past the deadline its start records is closed as a cancel closes it, with
   * `Abandoned` for `cancelled` (`closeExpired`). Runs only in a plugin with a claim, and reads the store's clock only
   * while a turn with a hold is open. Asked from inside the session (a waiting listener of one of its announcements,
   * `insideOf`), it waits for no announcement of the session, which may be waiting for that listener; asked from
   * anywhere else, it waits for the end it put in line, so the session is free when it goes on.
   */
  const expireDue = (id: SessionId): Effect.Effect<void, TurnFailure> => Effect.gen(function* () {
    const fromListener = !waits(yield* insideOf(id))
    if (!fromListener) yield* endAnnounced(id)
    // This plugin's turn first, the journal after: a turn is registered once its start is stored, so the journal read
    // next holds that start, and a turn it does not hold open was closed, never one that opened after a stale read.
    const mine = Option.flatMap(Option.fromNullishOr((yield* Ref.get(life)).held.get(id)), (hold) => hold.opened)
    const journal = yield* storage.read(id)
    if (Option.isSome(mine) && !holdsOpen(journal.events, mine.value.turn.turn) && !(yield* Ref.get(mine.value.turn.closed))) {
      yield* closeExpired(id, mine.value.turn.turn, fromListener)
    }
    const due = claimedTurnOf(journal.events)
    if (Option.isSome(due) && (yield* storage.now) >= due.value.deadline) yield* closeExpired(id, due.value.turn, fromListener)
  })

  /**
   * `effect`, once a turn of the session past its claim is closed (ADR 0044); `effect` alone, not a step more, without
   * a claim. `beside`, for a note: a turn of this plugin opening or closing is left to its own end, and the note goes on.
   */
  const afterExpiry = <A, E, R>(id: SessionId, effect: Effect.Effect<A, E, R>, beside = false): Effect.Effect<A, E | TurnFailure, R> =>
    Option.isNone(holdFor) ? effect : Effect.andThen(
      beside ? Effect.catchTag(expireDue(id), "SessionRefused", (refused) => refused.reason === "SessionBusy" ? Effect.void : Effect.fail(refused)) : expireDue(id),
      effect,
    )

  /**
   * Wait, inside the turn, for its start to be announced (put in line in the step that stored it), so a waiting
   * listener that fails it fails the opener and closes the turn; then hand the body its session, unless the turn was
   * closed by then (a cancel, or its scope closed from another fiber), when the body never runs (`NoOpenTurn`).
   */
  const announceStart = (open: Opened) => Effect.gen(function* () {
    if (waits(yield* insideOf(open.turn.id))) yield* heardBy(open.started)
    // Read under the turn's lock, which a cancel holds from before its store to the turn marked closed: a cancel whose
    // end is in the journal, answered or not, is seen, so the body never runs in a turn already closed.
    if (yield* open.turn.writes.withPermits(1)(Ref.get(open.turn.closed))) return yield* closedHere(open.turn, false)
    return open.session
  })

  /**
   * Run a turn's body as a fiber the plugin can interrupt (`Turn.body`): its start announced as `announceStart` waits
   * for it; then, under the turn's lock and in one step, the turn read as still open and the body forked, or never
   * forked when a cancel closed the turn by then. A cancel of this plugin, which marks the turn closed under the same
   * lock, interrupts it as it stores the end (`cancelHeld`). The body keeps its caller's interruptibility: one run where
   * interrupts are masked is not cut by a cancel either, and runs on with its writes refused. The caller waits for the
   * body; interrupted, it interrupts the body and waits for it, so the turn's end comes after it as before. A body a
   * cancel interrupted is `NoOpenTurn` to the caller.
   */
  const runBody = <A, E, R>(open: Opened, body: (session: OpenSession) => Effect.Effect<A, E, R>) => Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
    if (waits(yield* insideOf(open.turn.id))) yield* restore(heardBy(open.started))
    // How the body ended, given as soon as it did: the caller never waits for the fibers the body started.
    const result = yield* Deferred.make<Exit.Exit<A, E>>()
    const post = (exit: Exit.Exit<A, E>) => Deferred.succeed(result, exit)
    // The body's phase: its own end moves it from `Running` to `Returned` in the step that ends it, unless a stop came first.
    const phase = yield* Ref.make<"Running" | "Returned" | "Stopped">("Running")
    const returned = (exit: Exit.Exit<A, E>) => Effect.andThen(Ref.update(phase, (now) => now === "Running" ? "Returned" : now), post(exit))
    const fiber = yield* restore(open.turn.writes.withPermits(1)(Effect.uninterruptible(Effect.gen(function* () {
      if (yield* Ref.get(open.turn.closed)) return yield* closedHere(open.turn, false)
      // A child of the caller's fiber, forked masked: the body runs as interruptible as its caller was; its end is
      // posted, then the fiber waits, interruptibly, for the fibers the body started, so they live as long as they would
      // have on the caller's fiber (until they end, or the caller's fiber does). Interrupted before the body began, it
      // posts that.
      const started = yield* Effect.forkChild(Effect.onExit(
        Effect.interruptible(Effect.awaitAllChildren(Effect.uninterruptible(Effect.onExit(restore(body(open.session)), returned)))),
        post,
      ), { uninterruptible: true })
      yield* Ref.set(open.turn.body, Option.some({ fiber: started, phase, ended: Effect.asVoid(Deferred.await(result)) }))
      return started
    }))))
    const ran = yield* restore(Deferred.await(result)).pipe(Effect.onInterrupt(() => Effect.andThen(Effect.sync(() => fiber.interruptUnsafe()), Deferred.await(result))))
    // A cancel that stopped the body before it returned decided the turn: `NoOpenTurn`, whatever the body ended with.
    // Only that: a body its caller interrupted, or one that returned before a cancel, ends as it ended.
    if ((yield* Ref.get(phase)) === "Stopped" && (yield* Ref.get(open.turn.cancelledHere))) return yield* closedHere(open.turn, true)
    return yield* ran
  }))

  return Sessions.of({
    // A create and a fork write a journal of their own: refused, like anything that begins, once the scope is closing,
    // and let in as a write (`admitted`) so the close waits for one under way.
    create: (input) => decodeSession(input).pipe(
      Effect.mapError(() => new InvalidSession({ message: "a session needs an owner that is not empty, and a parent that is a session id" })),
      Effect.tap(() => ending),
      Effect.flatMap((decoded) => Effect.tap(options.mintId ?? mintUuid, (id) =>
        Effect.flatMap(Clock.currentTimeMillis, (at) => admitted(storage.create(headerOf(id, decoded, at)), true)))),
    ),
    read: (id) => storage.read(id),
    list: storage.list,
    recover,
    cancel,
    // A turn past its claim is closed first (ADR 0044); a turn of this plugin opening or closing is left to its own end.
    note: (id, decide) => afterExpiry(id, note(id, decide), true),
    // A branch: the journal as stored, cut at the end of a closed turn, copied by the store in one step. Nothing is
    // claimed or announced: the records it copies were heard when they were stored, and a turn open in the session
    // goes on there, past the cut.
    fork: Effect.fn("session.fork")(function* (id: SessionId, forkOptions?: { readonly through?: TurnNumber }) {
      yield* ending
      const journal = yield* storage.read(id)
      yield* Effect.fromResult(currentFormat(journal.header))
      // A session a plugin keeps (its owner reserved, `plugin.`) is not copied: an erasure of it would miss the copy.
      yield* Effect.fromResult(branchable(journal.header))
      const through = yield* Effect.fromResult(cutOf(id, journal.events, forkOptions?.through))
      const branch = yield* options.mintId ?? mintUuid
      yield* admitted(storage.fork(branchHeaderOf(branch, journal.header, through, yield* Clock.currentTimeMillis)), true)
      return branch
    }),
    // The turn closes with the scope. The scope's close cannot fail: an end that cannot be stored is its defect, and the turn stays open, as the journal says.
    open: (id) => afterExpiry(id, Effect.flatMap(                   // a turn past its claim is closed first (ADR 0044)
      Effect.acquireRelease(begin(id), (open, exit) => Effect.orDie(end(open, exit))),   // Free → TurnOpen, or refused; the end stores core.session.turn.ended with the scope's outcome
      announceStart,
    )),
    // The turn is a span, `session.turn`, around its begin, its body and its end: the session it is of, its number once it
    // opened, and how it ended. A body's work (its memory, its model calls, its tools) is under it.
    turn: (id, body) => afterExpiry(id, Effect.acquireUseRelease(   // a turn past its claim is closed first (ADR 0044)
      begin(id),                                                    // Free → TurnOpen, or refused; stores core.session.turn.started
      (open) => Effect.andThen(Effect.annotateCurrentSpan(TURN_ATTRIBUTE, open.turn.turn), runBody(open, body)),   // announced inside the turn, so a listener that fails it still closes it; the body a fiber a cancel interrupts
      // A body forked but never waited for (the caller interrupted as it was forked) is interrupted and waited for first,
      // so nothing of it runs after its end is stored.
      (open, exit) => Effect.andThen(
        Effect.andThen(Effect.annotateCurrentSpan(OUTCOME_ATTRIBUTE, outcomeOf(exit)._tag.toLowerCase()), Effect.flatMap(Ref.get(open.turn.body), (body) => Effect.andThen(stopBody(body), Option.match(body, { onNone: () => Effect.void, onSome: (running) => running.ended })))),
        end(open, exit),
      ),   // stores core.session.turn.ended with the outcome, announces it, frees the session; always runs
    )).pipe(Effect.withSpan("session.turn", { attributes: { [SESSION_ATTRIBUTE]: id, [CONVERSATION_ATTRIBUTE]: id } })),
  })
}))
