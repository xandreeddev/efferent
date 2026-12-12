import { Context } from "effect"
import type { Duration, Effect, Option, Schema, Scope } from "effect"
import type { ListenerFailed, LiveDefinition, StoredDraft, StoredEvent } from "./event.entity.js"
import type { Owner, Seq, SessionId, TurnNumber } from "./ids.entity.js"
import type { Journal, JournalStorageError, UnknownRecord } from "./journal.entity.js"
import type { JournalRead } from "./journal-storage.port.js"
import type { InvalidSession, NewSessionInput, NotAdmitted, SessionHeader, SessionRefused, TurnStop } from "./session.entity.js"

/**
 * What a check-then-append decides, given the journal as it stands (ADR 0040): the record to append, if any, and
 * what to give back to the caller.
 *
 * @public
 */
export interface Decided<A> {
  readonly draft: Option.Option<StoredDraft>
  readonly result: A
}

/**
 * A check-then-append done: what was decided, and the record as stored, none when nothing was to be appended.
 *
 * @public
 */
export interface Noted<A> {
  readonly result: A
  readonly stored: Option.Option<StoredEvent>
}

/**
 * Read the journal, decide, and append what was decided at the place read. A function of the journal it is given
 * and nothing else: it is called again, on the journal as it stands then, when another writer took that place.
 *
 * @public
 */
export type Decide<A, E, R> = (events: ReadonlyArray<StoredEvent>) => Effect.Effect<Decided<A>, E, R>

/**
 * The turn a host is asked to admit (ADR 0045): the session, the number the turn opens with if its start is
 * stored, and the session's owner as its header names it (ADR 0049): the session's own, never its root's, so a
 * helper's or a task's session is admitted under the owner it was created with.
 *
 * @public
 */
export interface Admission {
  readonly id: SessionId
  readonly turn: TurnNumber
  readonly owner: Owner
}

/**
 * A host's admission of a turn (ADR 0045), run around the append of the turn's start and nothing else, each time the
 * session plugin tries one: given that append as `start`, it runs it (inside the host's own transaction, next to its
 * own count, say) or refuses with `NotAdmitted` in its own words (ADR 0049), and nothing is stored; the turn is then
 * refused as `SessionRefused` with the reason `NotAdmitted`. It fails with whatever `start` fails with, untouched: a
 * start whose place another writer took (`SeqConflict`) is read again and admitted again by the plugin. A database's
 * failure of the host's own is a `JournalStorageError` (`Unavailable`). The value is the start's: an admission cannot
 * make one up, so it runs `start` to let the turn through. It needs nothing: a host builds it where it has what it
 * needs.
 *
 * @public
 */
export type Admit = <A>(start: Effect.Effect<A, JournalStorageError>, admission: Admission) => Effect.Effect<A, JournalStorageError | NotAdmitted>

/**
 * How long a turn's claim holds its session (ADR 0044): `holdFor`, counted from the `at` of the turn's start, by the
 * store's clock (`JournalStorage.now`). Past it the turn is expired: the next turn, open or note of its session
 * closes it as `Abandoned`, and its holder's next write is refused. Its writes do not renew it: `holdFor` is the
 * run's whole deadline.
 *
 * @public
 */
export interface SessionClaim {
  readonly holdFor: Duration.Input
}

/** A session with its turn open: what a turn reads and writes. */
export interface OpenSession {
  readonly id: SessionId
  /** The open turn. */
  readonly turn: TurnNumber
  /** The stored events, in order, those this turn appended included. */
  readonly journal: Effect.Effect<ReadonlyArray<StoredEvent>, JournalStorageError> & {
    /** The same view from a place inclusive. Replacing the journal Effect also replaces this optional reader. */
    readonly readFrom?: (from?: Seq) => Effect.Effect<JournalRead, JournalStorageError>
  }
  /**
   * Store the event at the next place of the journal, then announce it on
   * `Core` under the same name, and return it as stored. A waiting listener
   * that fails fails the append, after the event is stored, while the
   * announcement waits for it: one slower than the plugin's bound on an
   * announcement is cut (interrupted, waited for by nobody) and reported,
   * never failing the append. A store that does not answer within the plugin's
   * bound fails it (`JournalStorageError`, `Unavailable`), and the event may
   * or may not be in the journal, unannounced. Once the turn
   * closed, an append is refused (`SessionRefused`, `NoOpenTurn`), and so
   * is one to a turn another writer closed in the store (`recover`). A record
   * named under `core.` is refused (`SessionRefused`, `ReservedName`) and
   * nothing is stored: core's records are the session plugin's to write. A
   * value `stored` did not make, an object built by hand, is refused too
   * (`NotADraft`). The turn is not the journal's only writer (ADR 0040): a
   * note stored by another writer while it is open takes the place this
   * append was to take, and the append is stored after it, as long as the
   * journal still holds the turn open; a place taken every time it is tried
   * is refused (`Contended`), and the append stored nothing. The turn's end
   * is never refused so: its body is stored, and it tries until it is.
   */
  readonly append: (event: StoredDraft) => Effect.Effect<StoredEvent, JournalStorageError | ListenerFailed | SessionRefused>
  /**
   * Check, then append, in this turn (ADR 0040): read the journal, call
   * `decide` with it, and store the record it decided on, if any, at the
   * place read, in this turn; then announce it as `append` does. It holds
   * the turn's writes while it runs, so no append of this turn comes
   * between the read and the store: `decide` must not append to this turn
   * itself, which would wait for the write it is part of. A note another
   * writer stores between the two takes the place: `decide` is called
   * again on the journal as it stands then, at most eight times in all,
   * then the write is refused (`SessionRefused`, `Contended`). A failure of
   * `decide` fails it, with nothing stored. It refuses what `append`
   * refuses: a closed turn (`NoOpenTurn`), a record named under `core.`
   * (`ReservedName`) and a value `stored` did not make (`NotADraft`).
   */
  readonly transact: <A, E, R>(decide: Decide<A, E, R>) => Effect.Effect<Noted<A>, E | JournalStorageError | ListenerFailed | SessionRefused, R>
  /**
   * Publish a live event of `definition` about this turn, on `Core`: it is
   * stored nowhere. A waiting listener that fails fails the publish, while
   * the announcement waits for it (the plugin's bound on one). Once
   * the turn closed, a publish is refused (`SessionRefused`, `NoOpenTurn`).
   * So a part that holds the open session, a tool or a memory, needs no
   * `Core` to say what it is doing. It is announced in its place among the
   * session's events, after those stored or said before it. Said inside a
   * `transact`'s `decide`, which holds the turn's write lock, the event is
   * held back and published once the lock is let go, before the decision's
   * record: the publish returns at once, and a waiting listener's failure is
   * reported (`core.listener.failed`) rather than failing the decision, so a
   * listener of it may write to the turn. Said by a waiting listener of one
   * of the session's events, it returns at once too, its failures reported:
   * it is announced after the event that listener hears.
   */
  readonly publish: <D extends Schema.Json>(definition: LiveDefinition<D>, data: D) => Effect.Effect<void, ListenerFailed | SessionRefused>
  /**
   * Why the turn was stopped, once someone other than its own scope stopped
   * it (ADR 0041, `TurnStop`): `cancelled`, `expired` or `recovered`, at
   * once for a cancel or an expiry of this plugin and, for an end another
   * writer stored, when a write of this turn finds the journal closed (read
   * from that end); `closing`, as the session plugin holding it begins to
   * close, when its writes are let in for its `closeWait` more and refused
   * once the plugin is gone. It never completes for a turn its own scope
   * closes, a cancel asked while that close is under way included. A holder
   * under `open`, or a turn whose end another writer stored, races its answer
   * against it: once it completes for a stored end, every write of the turn
   * is refused (`NoOpenTurn`, its `stop` saying why: `stopOf`) and its close
   * stores nothing. A body `turn` runs is interrupted by a cancel or an
   * expiry of its own plugin before it could see it complete, and `turn`
   * fails with that refusal, its `began` saying whether the body ran.
   */
  readonly closed: Effect.Effect<TurnStop>
}

/**
 * What a turn can fail with beside what its body fails with.
 *
 * @public
 */
export type TurnFailure = SessionRefused | JournalStorageError | UnknownRecord | ListenerFailed

/**
 * How a cancel is asked (ADR 0041). `fromListener`: by a waiting listener of
 * one of the session's events (its start, or a record or live event of the
 * turn), whose announcement the end comes after, so the cancel does not
 * wait for the end's announcement: it returns once the end is stored, and
 * the end is announced once the announcements before it ended. Said by the
 * one who asks, never guessed from the fiber it runs on: a fiber a listener
 * started that cancels on its own leaves it out, and waits. Said from a
 * host's own fiber, it returns before the session is free, so the host's
 * next turn opened at once may be refused (`SessionBusy`) until the end was
 * announced.
 *
 * @public
 */
export interface CancelOptions {
  readonly fromListener?: boolean
}

/**
 * The rules for running sessions: one turn at a time, every stored event in
 * order, and a turn that closes on every exit of its body. A session with
 * a turn open refuses another (`SessionRefused`, `SessionBusy`), and stays
 * busy until its end was announced: it is free by the time the end reaches
 * a background listener or the host's stream, so whoever hears of
 * `core.session.turn.ended` there may start the next turn. A session's
 * events (its turns' starts, records, live events and ends) are announced
 * one after another, in the order stored or said, whoever stores them and
 * whatever interrupts them: each stored event is announced once, never
 * lost. A waiting listener that holds one holds those after it for a
 * bound of the plugin's at most; past it the announcement stops waiting,
 * leaves the listener running (its failure reported when it ends) and goes
 * on, so a listener slower than that may hear later events before it
 * finishes. Inside the session is a fiber, never what a fiber inherits: a
 * waiting listener's own fiber writes to the session without waiting for
 * its own announcement, which comes after the one it is part of, and so
 * does the fiber running a `transact`'s `decide`; a fiber either forks (a
 * worker, a timeout, a race) writes as any other does. A note waits for no
 * turn and is announced beside them, so it may be handed over out of the
 * journal's order. The plugin waits for its store's answer and never gives
 * up on a call that may still commit: a store bounds its own calls, and its
 * error means the write did not happen (`JournalStorage`). As its scope
 * closes, the plugin begins nothing new (a turn, a note, a recovery, a
 * create, a fork), gives its turns a bound to close, then writes nothing
 * more, and announces every event already in line, in order, before it is
 * gone. A store failure is a `JournalStorageError`, and a turn whose end cannot be stored
 * stays open, as the journal says it is. A store has one writer: `recover`
 * closes a turn whose writer is gone, and only a host knows that it is.
 * The open turn is not a journal's only writer (ADR 0040): a note is written
 * beside it, or between turns, and the turn goes on after it. A plugin
 * built with a claim (`SessionClaim`, ADR 0044) says from the journal alone
 * that a writer is gone: a turn open past its `holdFor` is closed as
 * `Abandoned` by the next `open`, `turn` or `note` of its session, and its
 * holder's next write is refused.
 * `sessionsConformance` is the contract as runnable checks.
 */
export class Sessions extends Context.Service<Sessions, {
  /** Create a session and return its id. The input is decoded first: an empty owner, or a parent that is no id, is refused (`InvalidSession`) and stores nothing. */
  readonly create: (input: NewSessionInput) => Effect.Effect<SessionId, InvalidSession | JournalStorageError>
  /** The session's header and stored events. */
  readonly read: (id: SessionId) => Effect.Effect<Journal, JournalStorageError>
  /** The header of every session in the store, by creation (`byCreation`): how a host finds a conversation to go on with. */
  readonly list: Effect.Effect<ReadonlyArray<SessionHeader>, JournalStorageError>
  /**
   * Close a turn the journal holds open and no turn of this process does:
   * its writer is gone (a page that was reloaded, a process that died), so
   * nothing else will. It stores `core.session.turn.ended` with the outcome
   * `Abandoned`, announces it, and gives the turn it closed; a free session
   * is left as it is, and gives none. A turn this process holds is refused
   * (`SessionBusy`), and a journal of another format too (`FormatMismatch`).
   * It assumes the store has one writer, and the host is the one that
   * knows: called while another writer lives, it closes that writer's
   * turn, whose next write is refused (`NoOpenTurn`) and whose close
   * stores nothing. It is the host's word that the writer is gone, and it
   * cannot check it (ADR 0040): a record stored while the turn is open,
   * between its read and its end, is taken for a note, and the end is
   * stored after it, whether it is a note or a write of the turn's own
   * writer, alive in another process or another `Sessions`.
   */
  readonly recover: (id: SessionId) => Effect.Effect<Option.Option<TurnNumber>, TurnFailure>
  /**
   * Cancel turn `turn` of the session (ADR 0041): when the journal holds it
   * open, whoever holds it (a turn of this plugin, of another `Sessions`
   * over the store, of another process), store `core.session.turn.ended`
   * with the outcome `Interrupted`, marked `cancelled`, announce it and give
   * true. A free session, another turn's number, and a turn that closed
   * before the end could be stored give false and store nothing. Unlike
   * `recover`, it does not refuse a turn this plugin holds: that turn's
   * `closed` completes at once, its next write is refused (`NoOpenTurn`),
   * a body `turn` runs is interrupted in the step that stores the end (one
   * run where interrupts are masked runs on, its writes refused), and
   * `turn` then fails with `NoOpenTurn`; a holder under `open` is not
   * interrupted, and learns of it from `closed` or its next write; the
   * turn's close stores and announces nothing, and the session is free by the
   * time the cancel's end reaches a background listener and by the time the
   * cancel returns, so the host's next turn opens. A turn another
   * writer holds learns of it at its next write. A turn of this plugin
   * cancelled while it opens, before its body runs, never runs it: the
   * opener is refused (`NoOpenTurn`). A turn of this plugin whose start is
   * being stored, or another recovery or cancel of the session under way, is
   * `SessionBusy`; a place taken by other writers
   * every time it is tried is `Contended`, and nothing is stored; a journal
   * of another format is `FormatMismatch`. A cancel of a turn of this plugin
   * waits for a write of the turn under way, and is `SessionBusy` while a
   * `transact` of it decides, so a `decide` that cancels its own turn is
   * refused rather than waiting for itself. The end is heard after every
   * event of the session stored or said before it (the turn's start, its
   * appends and `transact`s, its live events), within the plugin's one bound
   * on a turn's close: a listener slower than that is cut, and each
   * event is handed over all the same, in order. A cancel marks the turn
   * closed in the step that stores its end, before any listener can run, so
   * a body that has not begun never runs after it. The only cancel that
   * returns before the session is free is one asked with `fromListener`
   * (`CancelOptions`), by a waiting listener of such an event: the end comes
   * after that event's announcement, so the cancel returns once the end is
   * stored, and the end is announced once that announcement ended. Asked
   * there without it, the cancel waits for the end, which waits for the
   * listener until the plugin's bound on an announcement runs out.
   * A cancel asked once the turn's own end is stored gives false and leaves
   * its `closed` pending. A cancel that races a body that returned records
   * the turn as cancelled when its end is stored first.
   * Two `Sessions` over one store in one process share a `Core`: a cancel
   * through the one that does not hold the turn is announced by it and again
   * by the holder's close, so a host cancels through the `Sessions` that runs
   * its turns.
   */
  readonly cancel: (id: SessionId, turn: TurnNumber, options?: CancelOptions) => Effect.Effect<boolean, TurnFailure>
  /**
   * Open the session's next turn in the current scope, and close it when the
   * scope closes. Opening stores `core.session.turn.started`; the close stores
   * `core.session.turn.ended` with the outcome the scope closes with (a
   * success completes the turn, a failure fails it, an interrupt interrupts
   * it) and frees the session. A scope's close cannot fail: an end that
   * cannot be stored is a defect of the scope, and the turn stays open, as
   * the journal says. `turn` returns that failure as it is. A journal
   * written in another format than this kernel's is refused
   * (`SessionRefused`, `FormatMismatch`) and nothing is stored: `read` still
   * gives it, so a host can say what it found.
   */
  readonly open: (id: SessionId) => Effect.Effect<OpenSession, TurnFailure, Scope.Scope>
  /**
   * Run `body` as the session's next turn: `open` in a scope of its own, the
   * body, and the close with the body's exit. Every exit of the body (its
   * value, its failure, an interrupt) stores `core.session.turn.ended` with
   * the outcome and frees the session. A cancel of this plugin interrupts the
   * body, and the turn fails with `NoOpenTurn` (`cancel`); interrupted itself,
   * `turn` interrupts the body and waits for it before the close. Fibers the
   * body starts live as long as they would on the caller's own fiber: the
   * turn waits for the body, never for them.
   */
  readonly turn: <A, E, R>(id: SessionId, body: (session: OpenSession) => Effect.Effect<A, E, R>) => Effect.Effect<A, E | TurnFailure, R>
  /**
   * Take a note (ADR 0040): a check-then-append outside any turn, whether a
   * turn is open or not, which opens none. It reads the journal, calls
   * `decide` with it, and stores the record it decided on, if any, at the
   * place read, then announces it on `Core`, beside the session's other
   * announcements, never lost once stored, and waits for it. The
   * note names the open turn, and sits among its records, or on a free
   * session the next turn (`turns + 1`), which the next turn then opens
   * under. That turn may never open, and a note of a free session can be
   * announced before the end of the turn before it reaches the background
   * listeners: a client that groups by turn does not take a note for a
   * turn's start, nor wait for one after it. When another writer took the place, `decide` is called again on
   * the journal as it stands then, at most eight times in all, then the
   * note is refused (`SessionRefused`, `Contended`). A failure of `decide`
   * fails it, with nothing stored. A record named under `core.` is refused
   * (`ReservedName`), and so is a value `stored` did not make (`NotADraft`)
   * and a journal of another format (`FormatMismatch`). A record of the
   * conversation (tagged `conversation`) is refused while a turn is open
   * (`ConversationInTurn`), since it could land between a tool call and its
   * result; on a free session it is a note like any other.
   */
  readonly note: <A, E, R>(id: SessionId, decide: Decide<A, E, R>) => Effect.Effect<Noted<A>, E | TurnFailure, R>
  /**
   * Branch a session (ADR 0016): a new session, with the same owner and parent, whose journal starts as `id`'s up
   * to the end of turn `through`, or of its last closed turn without `through`, copied in the store in one step
   * (`JournalStorage.fork`). Its header says where it was cut (`branch`), and its next turn follows the copied one.
   * The session it comes from is unchanged and goes on: a turn open in it is never copied. A turn that is not
   * closed, or a session with no closed turn, is refused (`SessionRefused`, `NoClosedTurn`), and so is a journal
   * of another format (`FormatMismatch`). Nothing is announced: the copied records were heard when they were
   * stored.
   */
  readonly fork: (id: SessionId, options?: { readonly through?: TurnNumber }) => Effect.Effect<SessionId, SessionRefused | JournalStorageError>
}>()("@xandreed/core/Sessions") {}
