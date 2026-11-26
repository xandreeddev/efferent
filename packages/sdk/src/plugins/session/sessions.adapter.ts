import { Array as Arr, Clock, Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Match, Option, Ref, Result, Schema, Semaphore, Stream, SubscriptionRef } from "effect"
import {
  abandonedTurn,
  announced,
  beginTurn,
  Core,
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
  JournalStorage,
  JournalStorageError,
  taggedWith,
  turnEnded,
  turnEndedEvent,
  turnStarted,
  turnStartedEvent,
} from "@xandreed/core"
import type { Admit, AnnouncedEvent, Decide, ListenerFailed, SessionClaim, LiveDefinition, Noted, OpenSession, StoredDraft, StoredEvent, TurnFailure, TurnNumber, TurnOutcome } from "@xandreed/core"
import { CONVERSATION_ATTRIBUTE, OUTCOME_ATTRIBUTE, SESSION_ATTRIBUTE, TURN_ATTRIBUTE } from "../../contracts/turn/telemetry.entity.js"

/**
 * How the session plugin is set up.
 *
 * @public
 */
export interface SessionsOptions {
  /**
   * How long the close of a turn gives its listeners, from the moment its
   * end is stored: the wait for the turn's own records still being
   * announced, the start of a turn interrupted as it opened, and the
   * listeners of `core.session.turn.ended`, all within this one bound. The
   * session stays busy while they run and is free when they are done or, at
   * the latest, after this long, when a listener still running is cut short
   * and what is left is handed over at once. A listener slower than this
   * may hear a turn's records after its end. 5 seconds when left out.
   */
  readonly closeWait?: Duration.Input
  /**
   * How a new session's id is minted. A version 4 UUID from the platform's
   * cryptographic random source when left out; a test supplies its own to
   * have ids it can name.
   */
  readonly mintId?: Effect.Effect<SessionId>
  /**
   * The host's admission of a turn (ADR 0045), run around the append of the turn's start and nothing else, each time
   * one is tried: a host runs it in its own transaction beside its own count, or refuses with `SessionRefused`
   * `NotAdmitted`, and then nothing is stored, announced or held. Every turn is let through when left out.
   */
  readonly admit?: Admit
  /**
   * How long a turn's claim holds its session (ADR 0044), counted from its start's `at` by the store's clock
   * (`JournalStorage.now`): past it, the next `open`, `turn` or `note` of the session closes the turn as `Abandoned`
   * and goes on, and the holder's next write is refused, its `closed` completing. A turn's writes do not renew it.
   * A finite duration above zero; any other dies where the layer is built. Turns never expire when left out.
   */
  readonly claim?: SessionClaim
}

/**
 * A turn this process opened: where it is, the last place it wrote at,
 * whether it closed, and the lock its writes take one at a time. The place
 * is unknown after a write that did not report success: its store may have
 * kept the event all the same, so the next write reads the place from the
 * store. `closedBy` is how it ended once someone other than its scope
 * closed it (ADR 0041), and `cancelledHere` whether a cancel of this plugin
 * did, which stored and announced its end and freed its session.
 */
interface Turn {
  readonly id: SessionId
  readonly turn: TurnNumber
  readonly place: Ref.Ref<Option.Option<Seq>>
  readonly closed: Ref.Ref<boolean>
  readonly writes: Semaphore.Semaphore
  readonly closedBy: Deferred.Deferred<TurnOutcome>
  readonly cancelledHere: Ref.Ref<boolean>
  /** The claim the turn holds its session by, which its end gives back. */
  readonly claim: Claim
  /**
   * How many records of the turn are stored and not yet announced: counted under the write lock as each is stored,
   * and counted off once its announcement ends, however it ends. The end is announced once none is left, so a record
   * stored before the end is heard before it, a cancel's end included (ADR 0041).
   */
  readonly unannounced: SubscriptionRef.SubscriptionRef<number>
  /** Whether a `transact` of the turn is deciding: a cancel then would wait for the lock the decision holds. */
  readonly deciding: Ref.Ref<boolean>
  /** The announcement of the end a cancel of this plugin stored, which the turn's own close waits for, so it frees the session first. */
  readonly cancelEnd: Ref.Ref<Option.Option<Fiber.Fiber<void>>>
  /** When its claim runs out by the store's clock (ADR 0044): its start's `at` and the plugin's `holdFor`; none without a claim. */
  readonly deadline: Option.Option<number>
}

/**
 * Where a turn's start is (ADR 0041): its announcement not begun, under way (its waiting listeners hear it), handed
 * over, or left to the end, which announces it before itself: a cancel that came first. Moved in one step each, so
 * the start is announced by one of them, once.
 */
type StartState = "Waiting" | "Announcing" | "HandedOver" | "LeftToEnd"

/** A claim of a session by this plugin: compared by identity, so only the claim that took a session gives it back. */
interface Claim {
  readonly id: SessionId
}
/** A session this plugin holds: the claim, and the turn it opened, none while it opens or a recovery or a cancel runs. */
interface Hold {
  readonly token: Claim
  readonly opened: Option.Option<Opened>
}

/** An announcement of a record of `turn`, under way while `live` holds (ADR 0041). */
interface Hearing {
  readonly turn: Turn
  readonly live: Ref.Ref<boolean>
}

/**
 * The announcements of records a fiber runs inside: set around a record's publish, so its waiting listeners, called on
 * fibers forked from the publisher's, and whatever they fork, inherit it. A cancel of the turn asked there, while the
 * announcement is under way, is one that announcement waits for, so it returns once the end is stored (ADR 0041).
 */
const Hearings = Context.Reference<ReadonlyArray<Hearing>>("@xandreed/sdk/sessions/Hearings", { defaultValue: () => [] })

/** The outcome a cancel stores (ADR 0041). */
const CANCELLED: TurnOutcome = { _tag: "Interrupted", cancelled: true }
/** The outcome an expired claim stores (ADR 0044). */
const ABANDONED: TurnOutcome = { _tag: "Abandoned" }

/** What a cancel of this plugin finds the session as: free here, a turn of its own of that number, or busy here. */
type CancelRoute =
  | { readonly _tag: "Free"; readonly token: Claim }
  | { readonly _tag: "Held"; readonly opened: Opened }
  | { readonly _tag: "Busy" }
/**
 * A turn as `begin` opened it: the open session a body is given, its stored
 * start, not announced yet, and where the start's announcement is (`start`).
 */
interface Opened {
  readonly turn: Turn
  readonly session: OpenSession
  readonly started: AnnouncedEvent
  readonly start: Ref.Ref<StartState>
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
  /**
   * The sessions with a turn open or closing in this process: the journal cannot say that an end is still being
   * announced. Each holds its turn once it opened (`register`), none while it opens, or while a recovery or a cancel of
   * this plugin runs: in one `Ref`, so a cancel tells a turn of its own from another writer's in one step (ADR 0041).
   */
  const held    = yield* Ref.make<ReadonlyMap<SessionId, Hold>>(new Map())

  /** Claim a session for this plugin: the claim's own token, which alone releases it, so a late release frees no later claim. */
  const claim = (id: SessionId) => Ref.modify(held, (now): readonly [Effect.Effect<Claim, SessionRefused>, ReadonlyMap<SessionId, Hold>] => {
    if (now.has(id)) return [Effect.fail(busy(id, "a turn is open, or its end is being announced")), now]
    const token: Claim = { id }
    return [Effect.succeed(token), new Map([...now, [id, { token, opened: Option.none() }]])]
  }).pipe(Effect.flatten)
  const register = (token: Claim, opened: Opened) => Ref.update(held, (now) => now.get(token.id)?.token === token ? new Map([...now, [token.id, { token, opened: Option.some(opened) }]]) : now)
  const release = (token: Claim) => Ref.update(held, (now) => now.get(token.id)?.token === token ? new Map(Array.from(now).filter(([other]) => other !== token.id)) : now)

  /** The turn's end in the journal, once someone stored it. */
  const endOf = (open: Turn, events: ReadonlyArray<StoredEvent>) => Arr.findLast(events, (event) => event.name === turnEndedEvent.name && event.turn === open.turn)
  /** How the turn ended in the journal, once another writer closed it: its own end's outcome, read from the events. */
  const endIn = (open: Turn, events: ReadonlyArray<StoredEvent>) => Option.flatMap(endOf(open, events), (event) => Option.map(dataOf(turnEndedEvent, event), (data) => data.outcome))

  const closedElsewhere = (open: Turn) => new SessionRefused({
    reason: "NoOpenTurn",
    message: `turn ${open.turn} of session ${open.id} is no longer open in the journal: another writer closed it`,
  })

  const closedHere = (open: Turn) => new SessionRefused({ reason: "NoOpenTurn", message: `turn ${open.turn} of session ${open.id} has closed` })

  /** How long a turn's claim holds, in milliseconds (ADR 0044); none without a claim. */
  const holdFor = Option.map(Option.fromNullishOr(options.claim), (claim) => Duration.toMillis(claim.holdFor))
  if (Option.exists(holdFor, (millis) => !(Number.isFinite(millis) && millis > 0))) {
    return yield* Effect.die(new Error(`a session claim holds for a finite time above zero, not ${Option.getOrElse(holdFor, () => 0)} milliseconds`))
  }

  const expired = (open: Turn) => new SessionRefused({
    reason: "NoOpenTurn",
    message: `turn ${open.turn} of session ${open.id} held its session past its claim, and is closed as abandoned`,
  })

  /**
   * A write of a turn under a claim (ADR 0044), asked of the store to be stored before the turn's deadline: refused
   * there (`PastDeadline`), decided by the store in the step that would have stored it, the turn expires (`expire`)
   * and the write is refused. `write` alone, not a step more, for a turn with no claim.
   */
  const withinClaim = <A>(open: Turn, write: Effect.Effect<A, JournalStorageError | SessionRefused>): Effect.Effect<A, JournalStorageError | SessionRefused> =>
    Option.isNone(open.deadline) ? write : Effect.catchTag(write, "JournalStorageError", (error) => error.reason === "PastDeadline" ? expire(open) : Effect.fail(error))

  /**
   * A turn its own write found past its claim (ADR 0044), under the turn's lock: ended as abandoned by its holder,
   * after anything another writer stored, and closed as a cancel of this plugin closes a turn (`closedUnder`), so the
   * next turn need not wait for the holder's body to return; then the write is refused. Storing the end and
   * completing `closed` are one step no interrupt cuts: an end stored is never left without its `closed`. A start whose
   * announcement is still under way leaves the end's announcement to the turn's own close, which finds the end in the
   * journal. A turn another writer closed by then is refused as such (`stillOpen`), its `closed` completed with that end.
   */
  const expire = (open: Turn): Effect.Effect<never, JournalStorageError | SessionRefused> => Effect.uninterruptible(Effect.gen(function* () {
    const ended = yield* store(open, turnEnded(open.turn, ABANDONED), true, Option.none())
    yield* Ref.set(open.place, Option.none())
    yield* Deferred.succeed(open.closedBy, ABANDONED)
    const hold = (yield* Ref.get(held)).get(open.id)
    const opened = hold === undefined || hold.token !== open.claim ? Option.none<Opened>() : hold.opened
    if (Option.isSome(opened) && (yield* Ref.get(opened.value.start)) !== "Announcing") yield* closedUnder(opened.value, ended, ABANDONED, true)
    return yield* Effect.fail(expired(open))
  }))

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
   * Before an `open`, a `turn` or a `note` goes on (ADR 0044): a turn of this plugin that another writer closed, while
   * its body still runs, has that end taken as its own (`closeExpired`, which finds it closed), so its session is free
   * here; and a turn the journal holds open past the deadline its start records is closed as a cancel closes it, with
   * `Abandoned` for `cancelled` (`closeExpired`). Runs only in a plugin with a claim, and reads the store's clock only
   * while a turn with a hold is open. A note (`beside`) does not wait for an end of the session this plugin is
   * announcing: a waiting listener of that end may be the one asking for the note.
   */
  const expireDue = (id: SessionId, beside: boolean): Effect.Effect<void, TurnFailure> => Effect.gen(function* () {
    if (!beside) yield* endAnnounced(id)
    // This plugin's turn first, the journal after: a turn is registered once its start is stored, so the journal read
    // next holds that start, and a turn it does not hold open was closed, never one that opened after a stale read.
    const mine = Option.flatMap(Option.fromNullishOr((yield* Ref.get(held)).get(id)), (hold) => hold.opened)
    const journal = yield* storage.read(id)
    if (Option.isSome(mine) &&!holdsOpen(journal.events, mine.value.turn.turn) && !(yield* Ref.get(mine.value.turn.closed))) {
      yield* closeExpired(id, mine.value.turn.turn)
    }
    const due = claimedTurnOf(journal.events)
    if (Option.isSome(due) && (yield* storage.now) >= due.value.deadline) yield* closeExpired(id, due.value.turn)
  })

  /**
   * `effect`, once a turn of the session past its claim is closed (ADR 0044); `effect` alone, not a step more, without
   * a claim. `beside`, for a note: a turn of this plugin opening or closing is left to its own end, and the note goes on.
   */
  const afterExpiry = <A, E, R>(id: SessionId, effect: Effect.Effect<A, E, R>, beside = false): Effect.Effect<A, E | TurnFailure, R> =>
    Option.isNone(holdFor) ? effect : Effect.andThen(
      beside ? Effect.catchTag(expireDue(id, true), "SessionRefused", (refused) => refused.reason === "SessionBusy" ? Effect.void : Effect.fail(refused)) : expireDue(id, false),
      effect,
    )

  /**
   * Wait for the end of a turn of this plugin that its own write found past its claim (`withinClaim`) to be handed
   * over, which frees its session: the next turn of the session then opens, rather than finding it busy.
   */
  const endAnnounced = (id: SessionId) => Effect.flatMap(Ref.get(held), (now) => Option.match(Option.flatMap(Option.fromNullishOr(now.get(id)), (hold) => hold.opened), {
    onNone: () => Effect.void,
    onSome: (opened) => Effect.flatMap(Ref.get(opened.turn.cancelEnd), (pending) => Option.match(pending, { onNone: () => Effect.void, onSome: (fiber) => Effect.asVoid(Fiber.await(fiber)) })),
  }))

  /**
   * The journal as the store holds it now, if it still holds this turn open. Another writer may have closed it
   * (`recover`, or a cancel: ADR 0041): the journal is then no longer this turn's to write to, and the turn's `closed`
   * completes with the end that writer stored.
   */
  const stillOpen = (open: Turn) => Effect.flatMap(storage.read(open.id), (journal) => {
    const state = sessionStateOf(journal.events)
    return Result.isSuccess(state) && state.success._tag === "TurnOpen" && state.success.turn === open.turn
      ? Effect.succeed(journal.events)
      : Effect.andThen(
        Option.match(endIn(open, journal.events), { onNone: () => Effect.void, onSome: (outcome) => Effect.asVoid(Deferred.succeed(open.closedBy, outcome)) }),
        Effect.fail(closedElsewhere(open)),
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
  const store = Effect.fnUntraced(function* (open: Turn, event: StoredDraft, ending: boolean, before: Option.Option<number>) {
    for (let retried = 0; ; retried++) {
      const place = yield* Option.match(yield* Ref.get(open.place), { onNone: () => Effect.map(stillOpen(open), placeOf), onSome: Effect.succeed })
      yield* Ref.set(open.place, Option.none())
      const stored = yield* appendAt(open.id, place, open.turn, event, before)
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

  /**
   * Count a record of the turn as stored and not yet announced, in one step no interrupt cuts, and say so in `counted`,
   * which `countedOff` reads once its announcement ended: the end of the turn waits until none is left (ADR 0041).
   */
  const countedOn = (open: Turn, counted: Ref.Ref<boolean>) =>
    Effect.uninterruptible(Effect.andThen(SubscriptionRef.update(open.unannounced, (count) => count + 1), Ref.set(counted, true)))
  const countedOff = (open: Turn, counted: Ref.Ref<boolean>) =>
    Effect.flatMap(Ref.get(counted), (was) => was ? SubscriptionRef.update(open.unannounced, (count) => count - 1) : Effect.void)

  /** Announce a record of the turn, said to be under way to the fibers its waiting listeners run on (`Hearings`). */
  const announceRecord = (open: Turn, event: StoredEvent) => Effect.flatMap(Ref.make(true), (live) =>
    core.publish(announced(open, event)).pipe(
      Effect.updateService(Hearings, (now) => [...now, { turn: open, live }]),
      Effect.ensuring(Ref.set(live, false)),
    ))

  const append = (open: Turn) => (event: StoredDraft) => Effect.gen(function* () {
    yield* checked(event, "a turn's body")                          // only what `stored` made, and never core's own
    const counted = yield* Ref.make(false)
    return yield* Effect.gen(function* () {
      const stored = yield* open.writes.withPermits(1)(Effect.gen(function* () {   // one write at a time, the end's included
        if (yield* Ref.get(open.closed)) return yield* Effect.fail(closedHere(open))
        // In the journal first, after any note before it, and before the turn's claim runs out (ADR 0044).
        return yield* Effect.tap(withinClaim(open, store(open, event, false, open.deadline)), () => countedOn(open, counted))
      }))
      yield* announceRecord(open, stored)                           // then announced, same name, before the turn's end
      return stored
    }).pipe(Effect.ensuring(countedOff(open, counted)))
  })

  /**
   * Put a record at `place`, or give none when another writer took it (`SeqConflict`): the caller reads the journal
   * again and decides what to do there. With `before`, only before then by the store's clock (ADR 0044).
   */
  const appendAt = (id: SessionId, place: Seq, turn: TurnNumber, event: StoredDraft, before: Option.Option<number> = Option.none()): Effect.Effect<Option.Option<StoredEvent>, JournalStorageError> =>
    storage.append(id, place, turn, event, Option.isSome(before) ?{ before: before.value } : undefined).pipe(
      Effect.map(Option.some),
      Effect.catchTag("JournalStorageError", (error) => error.reason === "SeqConflict" ? Effect.succeed(Option.none<StoredEvent>()) : Effect.fail(error)),
    )

  /**
   * Check, then append, in a turn (ADR 0040): the journal read, `decide` called with it and its record stored at the
   * place read, under the turn's lock, so no write of this turn comes between; another writer's note there has
   * `decide` called again, on the journal as it stands then. The record is announced after its store, as an append's.
   */
  const transact = (open: Turn) => <A, E, R>(decide: Decide<A, E, R>): Effect.Effect<Noted<A>, E | JournalStorageError | ListenerFailed | SessionRefused, R> => Effect.gen(function* () {
    const counted = yield* Ref.make(false)
    return yield* Effect.gen(function* () {
      const noted = yield* open.writes.withPermits(1)(Effect.gen(function* () {
        for (let retried = 0; ; retried++) {
          if (yield* Ref.get(open.closed)) return yield* Effect.fail(closedHere(open))
          const events = yield* stillOpen(open)
          // A cancel of this turn while it decides would wait for the lock the decision holds: it is refused instead.
          const decided = yield* Effect.ensuring(Effect.andThen(Ref.set(open.deciding, true), decide(events)), Ref.set(open.deciding, false))
          if (Option.isNone(decided.draft)) return { result: decided.result, stored: Option.none<StoredEvent>() }
          yield* checked(decided.draft.value, "a turn's body")
          yield* Ref.set(open.place, Option.none())
          // Stored before the turn's claim runs out, however long `decide` took (ADR 0044).
          const stored = yield* withinClaim(open, appendAt(open.id, placeOf(events), open.turn, decided.draft.value, open.deadline))
          if (Option.isSome(stored)) {
            yield* countedOn(open, counted)
            yield* Ref.set(open.place, Option.some(stored.value.seq))
            return { result: decided.result, stored }
          }
          if (retried >= RETRIES) return yield* Effect.fail(contended(open.id, `a check-then-append of turn ${open.turn}`))
        }
      }))
      yield* Option.match(noted.stored, { onNone: () => Effect.void, onSome: (event) => announceRecord(open, event) })
      return noted
    }).pipe(Effect.ensuring(countedOff(open, counted)))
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
   * A turn's start stored at `place`, inside the host's admission (ADR 0045) when it gave one, or none when another
   * writer took the place. The admission is around the store's own append, before a conflict is read as none: a start
   * that lost its place fails inside it, so a host's transaction around it rolls back, and the next try is admitted
   * again. An admission that refuses or breaks after the store kept the start leaves a start no turn holds: on a store
   * outside the host's transaction it is still in the journal, and is closed (`unadmitted`); a start the host's
   * transaction rolled back is not, and nothing is done. Under a claim (ADR 0044) the start records the hold.
   */
  const admittedStart = (id: SessionId, place: Seq, turn: TurnNumber): Effect.Effect<Option.Option<StoredEvent>, JournalStorageError | SessionRefused> => {
    const draft = turnStarted(turn, Option.getOrUndefined(holdFor))
    const conflict = (stored: Effect.Effect<StoredEvent, JournalStorageError | SessionRefused>) => stored.pipe(
      Effect.map(Option.some),
      Effect.catchTag("JournalStorageError", (error) => error.reason === "SeqConflict" ? Effect.succeed(Option.none<StoredEvent>()) : Effect.fail(error)),
    )
    const admit = options.admit
    if (admit === undefined) return conflict(storage.append(id, place, turn, draft))
    return Effect.flatMap(Ref.make(Option.none<StoredEvent>()), (kept) => conflict(
      admit(Effect.tap(storage.append(id, place, turn, draft), (started) => Ref.set(kept, Option.some(started))), { id, turn }).pipe(
        Effect.onError(() => Effect.flatMap(Ref.get(kept), Option.match({ onNone: () => Effect.void, onSome: (started) => unadmitted(id, started) }))),
      )))
  }

  /**
   * A start the store reported kept, whose admission then refused or broke (ADR 0045): read back from the journal, since
   * a host's transaction may have rolled it back. Still there, it is a start no turn holds, which would keep the session
   * busy: its end, `Abandoned`, is stored after it, and both are announced, so the session is free. Run where the
   * admission failed, inside the claim of the session `begin` holds; a failure here is logged, and the admission's own
   * is what the caller gets.
   */
  const unadmitted = (id: SessionId, started: StoredEvent) => Effect.gen(function* () {
    const journal = yield* storage.read(id)
    const kept = journal.events.some((event) => event.seq === started.seq && event.name === turnStartedEvent.name && event.turn === started.turn && event.at === started.at)
    if (!kept) return
    const ended = yield* closeOpen(id, started.turn, ABANDONED)
    if (Option.isNone(ended)) return
    const wait = options.closeWait ?? "5 seconds"
    yield* Effect.timeoutOption(core.publish(announced({ id }, started), { listenerFailures: "report" }), wait)
    yield* Effect.timeoutOption(core.publish(announced({ id }, ended.value), { listenerFailures: "report" }), wait)
  }).pipe(Effect.ignore({ log: "Warn", message: "a start whose admission failed could not be closed" }))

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
      const started = yield* admittedStart(id, placeOf(journal.events), turn)
      if (Option.isSome(started)) return { turn, started: started.value }
      if (retried >= RETRIES) return yield* Effect.fail(contended(id, "the start of a turn"))
    }
  })

  const begin = Effect.fn("session.begin")(function* (id: SessionId) {
    const token = yield* claim(id)                                  // one turn at a time here, until its end was announced
    return yield* Effect.gen(function* () {
      const { turn, started } = yield* claimTurn(id)
      const open: Turn = {
        id,
        turn,
        place: yield* Ref.make(Option.some(started.seq)),
        closed: yield* Ref.make(false),
        writes: yield* Semaphore.make(1),
        closedBy: yield* Deferred.make<TurnOutcome>(),
        cancelledHere: yield* Ref.make(false),
        claim: token,
        unannounced: yield* SubscriptionRef.make(0),
        deciding: yield* Ref.make(false),
        cancelEnd: yield* Ref.make(Option.none<Fiber.Fiber<void>>()),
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
      const opened: Opened = { turn: open, session, started: announced(open, started), start: yield* Ref.make<StartState>("Waiting") }
      yield* register(token, opened)                                // a cancel of this plugin now finds it as its own
      return opened
    }).pipe(Effect.onExit((exit) => Exit.isFailure(exit) ? release(token) : Effect.void))   // a turn that did not open, for whatever reason, holds nothing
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
   * start. Every record of the turn stored before it (the turn's own
   * appends and `transact`s; notes beside it are not counted) is announced
   * first: the end waits until none is left unannounced (ADR 0041), so a
   * cancel's end is heard after the record whose listener asked for it.
   * The three waits share one `closeWait`, counted from here: a listener
   * that holds a record or the start past it cannot keep the end from being
   * handed over, and may hear that record after the end.
   */
  const announceEnd = (open: Opened, ended: AnnouncedEvent) => Effect.gen(function* () {
    // One bound for the whole close: each wait below takes what is left of it, none when it ran out. A publish whose
    // wait is cut still hands its event over (core's `publish`), so the start and the end reach the stream however
    // late, and the session is held at most `closeWait` past the end's store.
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(options.closeWait ?? "5 seconds")
    const within = <A>(effect: Effect.Effect<A>) => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.timeoutOption(effect, Duration.millis(Math.max(0, deadline - now))))
    const bounded = (event: AnnouncedEvent, step: Effect.Effect<void>) => within(core.publish(event, { beforeHandOver: step, listenerFailures: "report" }))
    // Once the end is stored the count only falls: a stream is made only when some record is still being announced.
    if ((yield* SubscriptionRef.get(open.turn.unannounced)) > 0) {
      yield* within(Stream.runHead(Stream.filter(SubscriptionRef.changes(open.turn.unannounced), (count) => count === 0)))
    }
    // The start, when its own announcement never began (it is left to the end from here on) or was cut short before it was handed over.
    const startHere = yield* Ref.modify(open.start, (now): readonly [boolean, StartState] => now === "HandedOver" ? [false, now] : [true, now === "Waiting" ? "LeftToEnd" : now])
    if (startHere) yield* bounded(open.started, Effect.void)
    yield* bounded(ended, release(open.turn.claim))
  }).pipe(
    Effect.ensuring(release(open.turn.claim)),                      // whatever became of the announcement; a later claim is not this turn's to free
  )

  const end = Effect.fn("session.end")(function* (open: Opened, exit: Exit.Exit<unknown, unknown>) {
    const { id, turn } = open.turn
    yield* Ref.set(open.turn.closed, true)                          // nothing is appended to this turn from here on
    // In the journal first, after a write still under way. A turn whose end cannot be stored stays open, as the journal
    // says it is: the caller gets the failure. A turn another writer closed has its end in the journal already: nothing
    // is stored, and that end is the one announced here, so this process hears its turn close. A turn a cancel of this
    // plugin closed (ADR 0041) has its end stored and announced and its session freed already: nothing is done here,
    // since the session may be another turn's by now.
    const ended = yield* open.turn.writes.withPermits(1)(Effect.gen(function* () {
      if (yield* Ref.get(open.turn.cancelledHere)) return Option.none<StoredEvent>()
      // Past its claim, the turn ends as abandoned, whatever its body did: the end anyone else would store, and the
      // store says which, in the step that stores it (ADR 0044).
      const own = store(open.turn, turnEnded(turn, outcomeOf(exit)), true, open.turn.deadline)
      const ending = Option.isNone(open.turn.deadline) ? own : Effect.catchTag(own, "JournalStorageError", (error) =>
        error.reason === "PastDeadline" ? store(open.turn, turnEnded(turn, ABANDONED), true, Option.none()) : Effect.fail(error))
      return Option.some(yield* ending.pipe(
        Effect.catchTag("SessionRefused", (refused) => Effect.flatMap(storage.read(id), (journal) => Option.match(
          Arr.findLast(journal.events, (event) => event.name === turnEndedEvent.name && event.turn === turn),
          { onNone: () => Effect.fail(refused), onSome: Effect.succeed },
        ))),
      ))
    })).pipe(
      Effect.onExit((stored) => Exit.isFailure(stored) ? release(open.turn.claim) : Effect.void),
    )
    if (Option.isNone(ended)) {
      // Closed by a cancel of this plugin: its announcement frees the session, and the turn returns once it has, so the
      // host's next turn on this fiber finds the session free. Every record of the turn counted off before the body
      // returned, so that announcement waits for nothing of this fiber's.
      const cancelEnd = yield* Ref.get(open.turn.cancelEnd)
      if (Option.isSome(cancelEnd)) yield* Effect.interruptible(Fiber.await(cancelEnd.value))
      return
    }
    // Then announced, on a fiber of the plugin, and only then is the session free: the next turn's events reach
    // listeners after this end. The caller waits for the listeners while it is not interrupted; the session, at most `closeWait`.
    const delivery = yield* Effect.forkIn(announceEnd(open, announced(open.turn, ended.value)), scope, { startImmediately: true })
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
    // The claim and the release that gives it back are one step no interrupt comes between.
    return yield* Effect.uninterruptibleMask((restore) => Effect.flatMap(claim(id), (token) => restore(Effect.gen(function* () {
      const journal = yield* storage.read(id)
      yield* Effect.fromResult(currentFormat(journal.header))
      const state = yield* Effect.fromResult(sessionStateOf(journal.events))
      const abandoned = abandonedTurn(state)
      if (Option.isNone(abandoned)) return abandoned
      const turn = abandoned.value
      const ended = yield* closeAbandoned(id, turn, placeOf(journal.events))
      // Announced as the end of a turn of this process is: no listener can fail it or hold it past `closeWait`, and the
      // session is freed before the end is handed to the background listeners and the host's stream.
      yield* Effect.timeoutOption(core.publish(announced({ id }, ended), { beforeHandOver: release(token), listenerFailures: "report" }), options.closeWait ?? "5 seconds")
      return abandoned
    })).pipe(Effect.ensuring(release(token)))))
  })

  /**
   * Store a cancel's end of turn `turn` (ADR 0041) at the last place, while the journal holds that turn open; another
   * writer's record there has the journal read again. None when the turn is not open (free, another turn, closed by
   * then); a place taken every time it is tried is `Contended`, and nothing is stored.
   */
  const closeOpen = Effect.fnUntraced(function* (id: SessionId, turn: TurnNumber, outcome: TurnOutcome) {
    for (let retried = 0; ; retried++) {
      const journal = yield* storage.read(id)
      yield* Effect.fromResult(currentFormat(journal.header))       // a journal of another format is not written to
      const state = yield* Effect.fromResult(sessionStateOf(journal.events))
      if (!(state._tag === "TurnOpen" && state.turn === turn)) return Option.none<StoredEvent>()
      const ended = yield* appendAt(id, placeOf(journal.events), turn, turnEnded(turn, outcome))
      if (Option.isSome(ended)) return ended
      if (retried >= RETRIES) return yield* Effect.fail(contended(id, `the ${outcome === ABANDONED ? "expiry" : "cancel"} of turn ${turn}`))
    }
  })

  /**
   * Cancel a turn of this plugin: under its write lock, so no write of it comes between, the end stored, the turn
   * marked closed by the cancel and its `closed` completed, then its end announced as its own close would announce it,
   * the session freed before the end reaches the background. Storing and marking are one step no interrupt cuts, and
   * the announcement runs on a fiber of the plugin, so a cancel cut short never leaves a closed turn holding its session.
   * The end is announced after every record of the turn stored before it (`announceEnd`), and the cancel waits for
   * that announcement, so the session is free when it returns; but one asked inside an announcement of such a record
   * still under way (`Hearings`) returns once the end is stored, since that announcement is what the end waits for. A
   * cancel that stores no end gives back a start it left to the end. A cancel while a `transact` of the turn decides is
   * busy: it would wait for the lock the decision holds, the decision's own cancel included. A turn another writer
   * closed by then, while its own scope has not, is closed here with that writer's end (`closedUnder`): its `closed`
   * completes, its body's next write is refused, and its session is free here; the cancel stored nothing, and gives
   * false.
   */
  const cancelHeld = (opened: Opened, outcome: TurnOutcome, restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>) => Effect.gen(function* () {
    const open = opened.turn
    if (yield* Ref.get(open.deciding)) return yield* Effect.fail(busy(open.id, `a check-then-append of turn ${open.turn} is deciding: cancel it again once it has`))
    const delivery = yield* restore(open.writes.withPermits(1)(Effect.uninterruptible(Effect.gen(function* () {
      if (yield* Ref.get(open.cancelledHere)) return Option.none<{ readonly fiber: Fiber.Fiber<void>; readonly stored: boolean }>()
      // The start, in one step with its own announcement, which looks at it under this lock too: one still heard by its
      // waiting listeners is not handed over, and an end announced now would announce it again (a listener of the start
      // that cancels its turn is refused); one not begun is left to the end, which announces it first.
      const start = yield* Ref.modify(opened.start, (now): readonly [StartState, StartState] => [now, now === "Waiting" ? "LeftToEnd" : now])
      if (start === "Announcing") return yield* Effect.fail(busy(open.id, `the start of turn ${open.turn} is being announced: cancel it again once it is`))
      // A cancel that stored no end gives the start back to the turn, which announces it before its first record.
      const giveBack = start === "Waiting" ? Ref.update(opened.start, (now) => now === "LeftToEnd" ? "Waiting" : now) : Effect.void
      const ended = yield* closeOpen(open.id, open.turn, outcome).pipe(Effect.onError(() => giveBack))
      if (Option.isNone(ended)) {
        // Closed by then: by another writer, whose end is taken as the turn's own, its start left to that end; or by
        // its own scope, whose end is stored and being announced, and then `closed` stays pending.
        const theirs = (yield* Ref.get(open.closed)) ?Option.none<StoredEvent>() : yield* Effect.map(storage.read(open.id), (journal) => endOf(open, journal.events)).pipe(Effect.onError(() => giveBack))
        if (Option.isNone(theirs)) {
          yield* giveBack
          return Option.none<{ readonly fiber: Fiber.Fiber<void>; readonly stored: boolean }>()
        }
        const theirOutcome = Option.getOrElse(Option.map(dataOf(turnEndedEvent, theirs.value), (data) => data.outcome), () => ABANDONED)
        return Option.some({ fiber: yield* closedUnder(opened, theirs.value, theirOutcome, false), stored: false })
      }
      return Option.some({ fiber: yield* closedUnder(opened, ended.value, outcome, false), stored: true })
    }))))
    if (Option.isNone(delivery)) return false
    // Asked inside an announcement of one of the turn's records still under way, by a waiting listener of it or a
    // fiber it forked: the end waits for that announcement, so this cancel returns once the end is stored. Any other
    // waits until the end was handed over and the session is free.
    const hearings = yield* Hearings
    const inside = yield* Effect.forEach(hearings.filter((hearing) => hearing.turn === open), (hearing) => Ref.get(hearing.live), { concurrency: 1 })
    if (!inside.some((live) => live)) yield* restore(Fiber.await(delivery.value.fiber))
    return delivery.value.stored
  })

  /**
   * Close a turn of this plugin whose end is stored, by a cancel, an expiry or another writer, while its body may still
   * run: marked closed (its writes and publishes refused, its own close storing, announcing and freeing nothing), its
   * `closed` completed with the end's outcome, and the end announced as the turn's own close would announce it, on a
   * fiber of the plugin (begun at once when `now`), which frees the session. One step no interrupt cuts.
   */
  const closedUnder = (opened: Opened, ended: StoredEvent, outcome: TurnOutcome, now: boolean) => Effect.uninterruptible(Effect.gen(function* () {
    const open = opened.turn
    yield* Ref.set(open.closed, true)
    yield* Ref.set(open.cancelledHere, true)
    yield* Ref.set(open.place, Option.none())
    yield* Deferred.succeed(open.closedBy, outcome)
    const fiber = yield* Effect.forkIn(announceEnd(opened, announced(open, ended)), scope, { startImmediately: now })
    yield* Ref.set(open.cancelEnd, Option.some(fiber))
    return fiber
  }))

  /**
   * Cancel a turn no turn of this plugin holds: another writer's. The session is claimed while this runs, so no turn
   * of this plugin opens under it; the end is announced as `recover` announces its own, the session freed before it
   * reaches the background.
   */
  const cancelFree = (token: Claim, turn: TurnNumber, outcome: TurnOutcome, restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>) => Effect.gen(function* () {
    const id = token.id
    // Run where the claim was taken, with no interrupt between: the claim is given back on every way out.
    const ended = yield* closeOpen(id, turn, outcome).pipe(Effect.onExit((exit) => Exit.isFailure(exit) ? release(token) : Effect.void))
    if (Option.isNone(ended)) return yield* Effect.as(release(token), false)
    const announce = Effect.timeoutOption(core.publish(announced({ id }, ended.value), { beforeHandOver: release(token), listenerFailures: "report" }), options.closeWait ?? "5 seconds")
    const delivery = yield* Effect.forkIn(Effect.ensuring(announce, release(token)), scope)
    return yield* Effect.as(restore(Fiber.await(delivery)), true)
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
   * An expired claim (ADR 0044) closes the turn the same way, with the outcome `Abandoned`.
   */
  const closeTurn = (span: string, outcome: TurnOutcome) => Effect.fn(span)(function* (id: SessionId, turn: TurnNumber) {
    yield* Effect.annotateCurrentSpan(SESSION_ATTRIBUTE, id)
    // Reading and claiming the session, and the steps that give a claim back, with no interrupt between: only the waits
    // (for the turn's lock, for the end's announcement, for a read when busy here) are interruptible.
    return yield* Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      const route = yield* Ref.modify(held, (now): readonly [CancelRoute, ReadonlyMap<SessionId, Hold>] => {
        const entry = now.get(id)
        if (entry === undefined) {
          const token: Claim = { id }
          return [{ _tag: "Free", token }, new Map([...now, [id, { token, opened: Option.none() }]])]
        }
        return Option.match(Option.filter(entry.opened, (opened) => opened.turn.turn === turn), {
          onNone: (): readonly [CancelRoute, ReadonlyMap<SessionId, Hold>] => [{ _tag: "Busy" }, now],
          onSome: (opened): readonly [CancelRoute, ReadonlyMap<SessionId, Hold>] => [{ _tag: "Held", opened }, now],
        })
      })
      return yield* Match.valueTags(route, {
        Free: ({ token }) => cancelFree(token, turn, outcome, restore),
        Held: ({ opened }) => cancelHeld(opened, outcome, restore),
        Busy: () => restore(cancelBusy(id, turn)),
      })
    }))
  })
  const cancel = closeTurn("session.cancel", CANCELLED)
  /**
   * Close an expired turn (ADR 0044) by storing its `Abandoned` end, whoever holds it: the one function the next open,
   * turn or note of its session closes it with. It goes the cancel's way, its end announced as a cancel's is.
   */
  const closeExpired = closeTurn("session.expire", ABANDONED)

  /**
   * Announce a turn's start inside it, so a listener that fails it still closes it. Begun in one step with a cancel's
   * look at it, and marked once handed over, so the end announces a start never announced, and one that a cancel left
   * to its end is announced by that end alone.
   */
  const announceStart = (open: Opened) =>
    Effect.as(Effect.flatMap(
      // Under the turn's lock: a cancel that moved the start and stored no end has given it back by then.
      open.turn.writes.withPermits(1)(Ref.modify(open.start, (now): readonly [boolean, StartState] => now === "Waiting" ? [true, "Announcing"] : [false, now])),
      (mine) => mine ? core.publish(open.started, { beforeHandOver: Ref.set(open.start, "HandedOver") }) : Effect.void,
    ), open.session)

  return Sessions.of({
    create: (input) => decodeSession(input).pipe(
      Effect.mapError(() => new InvalidSession({ message: "a session needs an owner that is not empty, and a parent that is a session id" })),
      Effect.flatMap((decoded) => Effect.tap(options.mintId ?? mintUuid, (id) =>
        Effect.flatMap(Clock.currentTimeMillis, (at) => storage.create(headerOf(id, decoded, at))))),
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
      const journal = yield* storage.read(id)
      yield* Effect.fromResult(currentFormat(journal.header))
      const through = yield* Effect.fromResult(cutOf(id, journal.events, forkOptions?.through))
      const branch = yield* options.mintId ?? mintUuid
      yield* storage.fork(branchHeaderOf(branch, journal.header, through, yield* Clock.currentTimeMillis))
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
      (open) => Effect.andThen(Effect.annotateCurrentSpan(TURN_ATTRIBUTE, open.turn.turn), Effect.flatMap(announceStart(open), body)),   // announced inside the turn, so a listener that fails it still closes it
      (open, exit) => Effect.andThen(Effect.annotateCurrentSpan(OUTCOME_ATTRIBUTE, outcomeOf(exit)._tag.toLowerCase()), end(open, exit)),   // stores core.session.turn.ended with the outcome, announces it, frees the session; always runs
    )).pipe(Effect.withSpan("session.turn", { attributes: { [SESSION_ATTRIBUTE]: id, [CONVERSATION_ATTRIBUTE]: id } })),
  })
}))
