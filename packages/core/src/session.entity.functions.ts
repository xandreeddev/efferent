import { Match, Option, Order, Predicate, Result, Schema } from "effect"
import type { StoredEvent } from "./event.entity.js"
import { TurnNumber } from "./ids.entity.js"
import type { Seq, SessionId } from "./ids.entity.js"
import { readJournal } from "./journal.entity.functions.js"
import type { Journal, UnknownRecord } from "./journal.entity.js"
import { JOURNAL_FORMAT, SessionRefused, SessionRefusedReason, TurnStop } from "./session.entity.js"
import type { Branch, Free, Inspection, NewSession, SessionHeader, SessionState, Stopped, TurnOpen } from "./session.entity.js"
import type { TurnOutcome } from "./vocabulary.entity.js"
import { KERNEL_VOCABULARY, turnEndedEvent, turnStartedEvent } from "./vocabulary.entity.js"

/**
 * The state of a session nothing happened in yet.
 *
 * @public
 */
export const newSession: SessionState = { _tag: "Free", turns: 0 }

/** Open the next turn of a free session; a session with a turn open refuses with `SessionBusy`. */
export const beginTurn = (state: SessionState): Result.Result<TurnOpen, SessionRefused> =>
  Match.valueTags(state, {
    Free: ({ turns }): Result.Result<TurnOpen, SessionRefused> => Result.succeed({ _tag: "TurnOpen", turn: TurnNumber.make(turns + 1) }),
    TurnOpen: ({ turn }) => Result.fail(new SessionRefused({
      reason: "SessionBusy",
      message: `turn ${turn} is still open: if the writer that opened it is gone, close it with \`Sessions.recover\``,
    })),
  })

/**
 * Close the open turn; a free session refuses with `NoOpenTurn`.
 *
 * @public
 */
export const endTurn = (state: SessionState): Result.Result<Free, SessionRefused> =>
  Match.valueTags(state, {
    Free: () => Result.fail(new SessionRefused({ reason: "NoOpenTurn", message: "no turn is open" })),
    TurnOpen: ({ turn }): Result.Result<Free, SessionRefused> => Result.succeed({ _tag: "Free", turns: turn }),
  })

/**
 * The turn to close for a writer that is gone (`Sessions.recover`): the
 * open one, or none for a free session, which is left as it is.
 */
export const abandonedTurn = (state: SessionState): Option.Option<TurnNumber> =>
  Match.valueTags(state, {
    Free: () => Option.none<TurnNumber>(),
    TurnOpen: ({ turn }) => Option.some(turn),
  })

/**
 * The turn a note names (ADR 0040): the open turn, written beside it, or the
 * next turn of a free session, which opens no turn. So the turns records
 * name never go down along a journal, and a record of turn N always sits
 * after the end of turn N - 1 and before the end of turn N.
 */
export const noteTurn = (state: SessionState): TurnNumber =>
  Match.valueTags(state, {
    Free: ({ turns }) => TurnNumber.make(turns + 1),
    TurnOpen: ({ turn }) => turn,
  })

/**
 * A session's state as its journal tells it: the two transitions folded
 * over its `core.session.turn.started` and `core.session.turn.ended`
 * records; any other record, a note's included (ADR 0040), moves nothing.
 * So the state can be rebuilt from storage alone. A journal the
 * transitions do not allow (a turn ended that never started) is refused as
 * they refuse it.
 */
export const sessionStateOf = (events: ReadonlyArray<StoredEvent>): Result.Result<SessionState, UnknownRecord | SessionRefused> =>
  resumeSessionState(newSession, events)

/**
 * Continue the same fold after a prefix the caller has verified is unchanged (ADR 0052).
 * A missing or changed journal revision requires a full replay with `sessionStateOf`.
 */
export const resumeSessionState = (initial: SessionState, events: ReadonlyArray<StoredEvent>): Result.Result<SessionState, UnknownRecord | SessionRefused> => {
  const read = readJournal(KERNEL_VOCABULARY)(events)
  if (Result.isFailure(read)) return Result.fail(read.failure)
  let state: SessionState = initial
  for (const event of read.success) {
    const moved: Result.Result<SessionState, SessionRefused> =
      event.name === turnStartedEvent.name ? beginTurn(state) : event.name === turnEndedEvent.name ? endTurn(state) : Result.succeed(state)
    if (Result.isFailure(moved)) return Result.fail(moved.failure)
    state = moved.success
  }
  return Result.succeed(state)
}

/** The header a new session is stored with: created at `createdAt`, in milliseconds since the epoch. */
export const headerOf = (id: SessionId, input: NewSession, createdAt: number): SessionHeader => ({
  id,
  owner: input.owner,
  ...(input.parent === undefined ? {} : { parent: input.parent }),
  createdAt,
  format: JOURNAL_FORMAT,
})

/**
 * Where a branch of `events` is cut (ADR 0016): the place of the record that ended turn `through`, or the last
 * turn that ended without `through`. The first end of a turn closes it. A turn that did not end (it is open, or
 * never began) is refused, and so is a journal with no ended turn: a branch never holds an open turn.
 */
export const cutOf = (id: SessionId, events: ReadonlyArray<StoredEvent>, through?: TurnNumber): Result.Result<Seq, SessionRefused> => {
  const ends = events.filter((event) => event.name === turnEndedEvent.name)
  // The turn to cut after: the one asked for, or the last that ended. Its first end is the cut, either way.
  const turn = through ?? ends.at(-1)?.turn
  const end = ends.find((event) => event.turn === turn)
  return end === undefined
    ? Result.fail(new SessionRefused({
      reason: "NoClosedTurn",
      message: through === undefined
        ? `session ${id} has no closed turn to branch from`
        : `turn ${through} of session ${id} is not closed: a branch is cut at the end of a closed turn`,
    }))
    : Result.succeed(end.seq)
}

/**
 * The owners a plugin keeps its own sessions under: every owner that starts with `plugin.` (`plugin.knowledge`,
 * `plugin.facts`, `plugin.tasks`). A host's own owners never take one: a person's name could be read as a plugin's.
 *
 * @public
 */
export const RESERVED_OWNER_PREFIX = "plugin."

/**
 * Whether an owner is one a plugin keeps its own sessions under (`RESERVED_OWNER_PREFIX`).
 *
 * @public
 */
export const isReservedOwner = (owner: string): boolean => owner.startsWith(RESERVED_OWNER_PREFIX)

/**
 * Whether a session may be branched: a session a plugin owns (`isReservedOwner`) is that plugin's, and a copy of it
 * would outlive what the plugin does to the session (an erasure of what an owner's knowledge holds, ADR 0046), so it
 * is refused (`Unbranchable`).
 *
 * @public
 */
export const branchable = (header: SessionHeader): Result.Result<SessionHeader, SessionRefused> =>
  isReservedOwner(header.owner)
    ? Result.fail(new SessionRefused({ reason: "Unbranchable", message: `session ${header.id} is kept by a plugin (${header.owner}), and is not branched` }))
    : Result.succeed(header)

/** The header of a branch of `from`, cut at `through`: its owner and parent, and where it was cut. */
export const branchHeaderOf = (id: SessionId, from: SessionHeader, through: Seq, createdAt: number): SessionHeader & { readonly branch: Branch } => ({
  id,
  owner: from.owner,
  ...(from.parent === undefined ? {} : { parent: from.parent }),
  branch: { of: from.id, through },
  createdAt,
  format: JOURNAL_FORMAT,
})

/**
 * The order `list` gives headers in: by `createdAt`, then by id for two
 * created in the same millisecond. A function of the headers alone, so
 * every store lists the same sessions in the same order.
 */
export const byCreation: Order.Order<SessionHeader> = Order.combineAll([
  Order.mapInput(Order.Number, (header: SessionHeader) => header.createdAt),
  Order.mapInput(Order.String, (header: SessionHeader) => header.id),
])

/**
 * A header whose journal this kernel reads: one written in `JOURNAL_FORMAT`.
 * Another format is refused with `FormatMismatch`: an old journal is not
 * migrated, and a host that meets one starts a new session.
 */
export const currentFormat = (header: SessionHeader): Result.Result<SessionHeader, SessionRefused> =>
  header.format === JOURNAL_FORMAT
    ? Result.succeed(header)
    : Result.fail(new SessionRefused({
      reason: "FormatMismatch",
      message: `session ${header.id} was written in journal format ${header.format}, and this kernel reads format ${JOURNAL_FORMAT}: old journals are not migrated, so start a new session`,
    }))

/**
 * A session as a host inspects it: its header, the state its journal
 * folds to, and its journal. What a workflow recorded in it, its plugins'
 * contracts read from the same journal.
 */
export const inspectionOf = (journal: Journal): Result.Result<Inspection, UnknownRecord | SessionRefused> =>
  Result.flatMap(currentFormat(journal.header), (header) =>
    Result.map(sessionStateOf(journal.events), (state) => ({ header, state, events: journal.events })))

/**
 * Why a turn was stopped, read from the end someone other than its own scope stored (ADR 0041, ADR 0044): a cancel's
 * (`Interrupted`, `cancelled`), an expiry's (`Abandoned`, `expired`), or a recovery's (`Abandoned`). None for an end a
 * turn's own scope stores.
 *
 * @public
 */
export const stopOfOutcome = (outcome: TurnOutcome): Option.Option<TurnStop> => Match.valueTags(outcome, {
  Completed: () => Option.none(),
  Failed: () => Option.none(),
  Interrupted: (interrupted) => interrupted.cancelled === true ? Option.some("cancelled" as const) : Option.none(),
  Abandoned: (abandoned) => Option.some(abandoned.expired === true ? "expired" as const : "recovered" as const),
})

/**
 * Whether a failure is a turn stopped by someone other than its own scope, and why (ADR 0041): its cause, and whether
 * its body began, read off the `NoOpenTurn` refusal the session plugin gives. Never match a refusal's message: none
 * for any other failure, a refusal of a turn its own scope closed included.
 *
 * @public
 */
export const stopOf = (error: unknown): Option.Option<Stopped> =>
  Predicate.isTagged(error, "SessionRefused") && Predicate.hasProperty(error, "reason") && error.reason === "NoOpenTurn" && Predicate.hasProperty(error, "stop")
    ? Option.map(Schema.decodeUnknownOption(TurnStop)(error.stop), (stop) => ({
      stop,
      began: Predicate.hasProperty(error, "began") && typeof error.began === "boolean" ? Option.some(error.began) : Option.none(),
    }))
    : Option.none()

const decodeRefusedReason = Schema.decodeUnknownOption(SessionRefusedReason)

/**
 * The reason a `SessionRefused` error carries, matched by tag and field so it holds across copies of `@xandreed/core`;
 * none for any other failure.
 *
 * @public
 */
export const sessionRefusalReasonOf = (error: unknown): Option.Option<SessionRefusedReason> =>
  Predicate.isTagged(error, "SessionRefused") && Predicate.hasProperty(error, "reason")
    ? decodeRefusedReason(error.reason)
    : Option.none()

/**
 * Whether a failure is a session busy with another writer (`SessionBusy` on an open turn, or `Contended` on concurrent
 * writes, ADR 0040), matched by tag and reason without `instanceof`.
 *
 * @public
 */
export const isSessionBusy = (error: unknown): boolean =>
  Option.exists(sessionRefusalReasonOf(error), (reason) => reason === "SessionBusy" || reason === "Contended")
