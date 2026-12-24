import { describe, expect, test } from "bun:test"
import { Array as Arr, Option, Result, Schema } from "effect"
import { stored, storedEvent } from "./event.entity.functions.js"
import type { StoredDraft, StoredEvent } from "./event.entity.js"
import { EventName, Owner, Seq, SessionId, TurnNumber } from "./ids.entity.js"
import {
  abandonedTurn, beginTurn, branchable, branchHeaderOf, byCreation, currentFormat, cutOf, endTurn, headerOf, inspectionOf, isReservedOwner, isSessionBusy, newSession, noteTurn, resumeSessionState, sessionRefusalReasonOf, sessionStateOf,
  stopOf, stopOfOutcome,
} from "./session.entity.functions.js"
import { JOURNAL_FORMAT, SessionHeader as SessionHeaderSchema, SessionRefused } from "./session.entity.js"
import type { SessionHeader, SessionState } from "./session.entity.js"
import { turnEnded, turnStarted } from "./vocabulary.entity.functions.js"

describe("a turn's stop (ADR 0041)", () => {
  test("is read from the end someone other than its scope stored: a cancel's, an expiry's or a recovery's; none for its own", () => {
    expect([
      { _tag: "Completed" as const },
      { _tag: "Failed" as const, reason: "no" },
      { _tag: "Interrupted" as const },
      { _tag: "Interrupted" as const, cancelled: true as const },
      { _tag: "Abandoned" as const, expired: true as const },
      { _tag: "Abandoned" as const },
    ].map(stopOfOutcome)).toEqual([Option.none(), Option.none(), Option.none(), Option.some("cancelled"), Option.some("expired"), Option.some("recovered")])
  })

  test("is read off a NoOpenTurn refusal that says it, with whether the body began; none for any other failure", () => {
    const refused = (fields: Partial<ConstructorParameters<typeof SessionRefused>[0]>) => new SessionRefused({ reason: "NoOpenTurn", message: "stopped", ...fields })
    expect([
      refused({ stop: "cancelled", began: false }),
      refused({ stop: "expired", began: true }),
      refused({ stop: "closing" }),
      refused({}),
      new SessionRefused({ reason: "SessionBusy", message: "busy", stop: "cancelled" }),
      { _tag: "SessionRefused", reason: "NoOpenTurn", stop: "not a stop" },
      new Error("not a refusal"),
      undefined,
    ].map(stopOf)).toEqual([
      Option.some({ stop: "cancelled", began: Option.some(false) }),
      Option.some({ stop: "expired", began: Option.some(true) }),
      Option.some({ stop: "closing", began: Option.none() }),
      Option.none(),
      Option.none(),
      Option.none(),
      Option.none(),
      Option.none(),
    ])
  })

  test("sessionRefusalReasonOf and isSessionBusy match SessionRefused by tag and reason across package copies", () => {
    const busy = new SessionRefused({ reason: "SessionBusy", message: "busy" })
    const contended = { _tag: "SessionRefused", reason: "Contended", message: "contended" }
    const unbranchable = new SessionRefused({ reason: "Unbranchable", message: "plugin" })
    const bogus = { _tag: "SessionRefused", reason: "MadeUp" }

    expect([busy, contended, unbranchable, bogus, new Error("other"), null].map(sessionRefusalReasonOf)).toEqual([
      Option.some("SessionBusy"),
      Option.some("Contended"),
      Option.some("Unbranchable"),
      Option.none(),
      Option.none(),
      Option.none(),
    ])
    expect([busy, contended, unbranchable, bogus, new Error("other")].map(isSessionBusy)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ])
  })
})

const free = (turns: number): SessionState => ({ _tag: "Free", turns })
const open = (turn: number): SessionState => ({ _tag: "TurnOpen", turn: TurnNumber.make(turn) })

/** What a transition or a fold gave: the state, or the reason or tag it refused with. */
const told = (result: Result.Result<SessionState, { readonly _tag: string; readonly reason?: string }>): SessionState | string =>
  Result.match(result, { onSuccess: (state): SessionState | string => state, onFailure: (refusal) => refusal.reason ?? refusal._tag })

/** Drafts as a journal: each at the next place. */
const journal = (...drafts: ReadonlyArray<StoredDraft>): ReadonlyArray<StoredEvent> => drafts.map((draft, index) => ({ seq: Seq.make(index + 1), at: 0, turn: TurnNumber.make(1), ...draft }))

/** A plugin's record bearing a message: whatever a workflow appends inside a turn, as far as core knows. */
const noted = storedEvent("notes", "noted", { tags: ["trace"], data: Schema.Struct({ text: Schema.String }), skippable: false })
const note = (text: string) => stored(noted, { text }, { message: { _tag: "User", text } })

describe("a session a plugin keeps", () => {
  test("an owner under plugin. is a plugin's, and its sessions are not branched; a person's are", () => {
    const header = (owner: string): SessionHeader => ({ id: SessionId.make("s"), owner: Owner.make(owner), createdAt: 1, format: JOURNAL_FORMAT })
    expect([isReservedOwner("plugin.knowledge"), isReservedOwner("plugin.tasks"), isReservedOwner("plugins"), isReservedOwner("owner-a")]).toEqual([true, true, false, false])
    const refused = branchable(header("plugin.knowledge"))
    expect(Result.isFailure(refused) ? refused.failure.reason : "branched").toBe("Unbranchable")
    expect(Result.isSuccess(branchable(header("owner-a")))).toBe(true)
  })
})

describe("a session's state", () => {
  const table: ReadonlyArray<readonly [string, SessionState, SessionState | string, SessionState | string]> = [
    // the state, after beginTurn, after endTurn
    ["a new session", free(0), open(1), "NoOpenTurn"],
    ["a session after two turns", free(2), open(3), "NoOpenTurn"],
    ["a session in its first turn", open(1), "SessionBusy", free(1)],
    ["a session in its third turn", open(3), "SessionBusy", free(3)],
  ]

  table.forEach(([name, state, begun, ended]) => {
    test(name, () => {
      expect(told(beginTurn(state))).toEqual(begun)
      expect(told(endTurn(state))).toEqual(ended)
    })
  })

  test("turns open and close one after another, numbered from 1", () => {
    const first = Result.getOrThrow(beginTurn(newSession))
    const after = Result.getOrThrow(endTurn(first))
    expect(told(beginTurn(after))).toEqual(open(2))
  })
})

describe("the turn a note names", () => {
  const table: ReadonlyArray<readonly [string, SessionState, number]> = [
    // the state, the turn a note written then names
    ["a new session: the first turn, not opened yet", free(0), 1],
    ["a session after two turns: the third, not opened yet", free(2), 3],
    ["a session in its first turn: that turn", open(1), 1],
    ["a session in its third turn: that turn", open(3), 3],
  ]

  table.forEach(([name, state, turn]) => {
    test(name, () => {
      expect(noteTurn(state)).toBe(TurnNumber.make(turn))
    })
  })

  test("is the turn the session opens next, or the one open: notes never go back a turn", () => {
    [free(0), free(4)].forEach((state) => expect(Result.map(beginTurn(state), (opened) => opened.turn)).toEqual(Result.succeed(noteTurn(state))))
    expect(noteTurn(Result.getOrThrow(endTurn(open(2))))).toBe(TurnNumber.make(3))
  })

  test("a note moves no state: the fold passes over it, free or open", () => {
    const one = TurnNumber.make(1)
    expect(told(sessionStateOf(journal(note("before any turn"))))).toEqual(free(0))
    expect(told(sessionStateOf(journal(turnStarted(one), note("beside"), turnEnded(one, { _tag: "Completed" }), note("between"))))).toEqual(free(1))
  })
})

describe("the fold of a journal to a session's state", () => {
  const turn = (number: number) => TurnNumber.make(number)
  const completed = { _tag: "Completed" as const }
  /** A record under core's prefix that this release does not know: one a later core may write. */
  const future = (skippable: boolean) =>
    stored({ ...storedEvent("any", "future", { tags: ["trace"], data: Schema.Struct({}), skippable }), name: EventName.make("core.session.future") }, {})
  const elsewhere = stored(storedEvent("elsewhere", "noted", { tags: ["trace"], data: Schema.Struct({}), skippable: false }), {})

  const table: ReadonlyArray<readonly [string, ReadonlyArray<StoredDraft>, SessionState | string]> = [
    ["an empty journal", [], free(0)],
    ["a turn that started", [turnStarted(turn(1))], open(1)],
    ["a turn that started and ended", [turnStarted(turn(1)), turnEnded(turn(1), completed)], free(1)],
    ["a turn's other records change nothing", [turnStarted(turn(1)), note("Hello"), note("Hi"), turnEnded(turn(1), completed)], free(1)],
    ["two turns and a third open", [turnStarted(turn(1)), turnEnded(turn(1), { _tag: "Failed", reason: "x" }), turnStarted(turn(2)), turnEnded(turn(2), { _tag: "Interrupted" }), turnStarted(turn(3))], open(3)],
    ["an end with no start is refused as the transition refuses it", [turnEnded(turn(1), completed)], "NoOpenTurn"],
    ["a start inside an open turn is refused as the transition refuses it", [turnStarted(turn(1)), turnStarted(turn(2))], "SessionBusy"],
    ["an unknown core record that may be skipped", [turnStarted(turn(1)), future(true), turnEnded(turn(1), completed)], free(1)],
    ["an unknown core record that may not be skipped", [turnStarted(turn(1)), future(false), turnEnded(turn(1), completed)], "UnknownRecord"],
    ["a plugin's record, whatever it says", [turnStarted(turn(1)), elsewhere], open(1)],
  ]

  table.forEach(([name, drafts, state]) => {
    test(name, () => {
      const records = journal(...drafts)
      expect(told(sessionStateOf(records))).toEqual(state)
      for (let split = 0; split <= records.length; split++) {
        const first = sessionStateOf(records.slice(0, split))
        const resumed = Result.flatMap(first, (at) => resumeSessionState(at, records.slice(split)))
        expect(told(resumed)).toEqual(state)
      }
    })
  })

  test("a full replay can be mapped across journals without taking the array index for an initial state", () => {
    const states = [journal(), journal(turnStarted(turn(1)))].map(sessionStateOf)
    expect(states.map(told)).toEqual([free(0), open(1)])
  })

  test("equals the transitions applied in order, for every run of turns up to six", () => {
    // Every journal of up to six whole turns, each followed by one left open: the fold is the transitions, one by one.
    Array.from({ length: 7 }, (_, turns) => turns).forEach((turns) => {
      const whole = Array.from({ length: turns }, (_, index) => [turnStarted(turn(index + 1)), note(`m${index}`), turnEnded(turn(index + 1), completed)]).flat()
      expect(told(sessionStateOf(journal(...whole)))).toEqual(free(turns))
      expect(told(sessionStateOf(journal(...whole, turnStarted(turn(turns + 1)))))).toEqual(told(beginTurn(free(turns))))
    })
  })
})

describe("a turn whose writer is gone", () => {
  test("is the open one: a free session has none to close, and an abandoned turn folds as an ended one", () => {
    expect(abandonedTurn(newSession)).toEqual(Option.none())
    expect(abandonedTurn({ _tag: "Free", turns: 3 })).toEqual(Option.none())
    expect(abandonedTurn({ _tag: "TurnOpen", turn: TurnNumber.make(4) })).toEqual(Option.some(TurnNumber.make(4)))
    const one = TurnNumber.make(1)
    expect(Result.getOrThrow(sessionStateOf(journal(turnStarted(one), turnEnded(one, { _tag: "Abandoned" }))))).toEqual({ _tag: "Free", turns: 1 })
  })

  test("a turn begun on a session whose turn is open says how to close it when its writer is gone", () => {
    expect(Result.flip(beginTurn({ _tag: "TurnOpen", turn: TurnNumber.make(2) })).pipe(Result.getOrThrow).message)
      .toBe("turn 2 is still open: if the writer that opened it is gone, close it with `Sessions.recover`")
  })
})

describe("a session's header", () => {
  const at = (id: string, createdAt: number) => headerOf(SessionId.make(id), { owner: Owner.make("learner") }, createdAt)

  test("holds what the session was created with, when, and this kernel's format; a parent only when one was given", () => {
    expect(at("s-1", 42)).toEqual({ id: SessionId.make("s-1"), owner: Owner.make("learner"), createdAt: 42, format: JOURNAL_FORMAT })
    expect(headerOf(SessionId.make("s-2"), { owner: Owner.make("helper"), parent: SessionId.make("s-1") }, 43))
      .toEqual({ id: SessionId.make("s-2"), owner: Owner.make("helper"), parent: SessionId.make("s-1"), createdAt: 43, format: JOURNAL_FORMAT })
  })

  test("is listed by creation time, and by id for two created in the same millisecond", () => {
    const headers = [at("s-c", 30), at("s-b", 10), at("s-a", 10), at("s-d", 20)]
    expect(Arr.sort(headers, byCreation).map((header): string => header.id)).toEqual(["s-a", "s-b", "s-d", "s-c"])
    expect(Arr.sort(headers.toReversed(), byCreation).map((header): string => header.id)).toEqual(["s-a", "s-b", "s-d", "s-c"])
  })
})

describe("inspecting a session", () => {
  const header: SessionHeader = { id: SessionId.make("s-1"), owner: Owner.make("learner"), createdAt: 1_767_225_600_000, format: JOURNAL_FORMAT }

  test("gives its header, the state its journal folds to and its events", () => {
    const events = journal(turnStarted(TurnNumber.make(1)), note("Hello"), turnEnded(TurnNumber.make(1), { _tag: "Completed" }), turnStarted(TurnNumber.make(2)))
    const inspection = Result.getOrThrow(inspectionOf({ header, events }))
    expect(inspection).toEqual({ header, state: { _tag: "TurnOpen", turn: TurnNumber.make(2) }, events })
  })

  test("a header of this kernel's format is current; one of another format is refused, and still reads back", () => {
    const table: ReadonlyArray<readonly [number, string]> = [
      [JOURNAL_FORMAT, "current"],
      [JOURNAL_FORMAT + 1, `FormatMismatch: session s-1 was written in journal format ${JOURNAL_FORMAT + 1}, and this kernel reads format ${JOURNAL_FORMAT}: old journals are not migrated, so start a new session`],
      [JOURNAL_FORMAT + 41, `FormatMismatch: session s-1 was written in journal format ${JOURNAL_FORMAT + 41}, and this kernel reads format ${JOURNAL_FORMAT}: old journals are not migrated, so start a new session`],
    ]
    table.forEach(([format, expected]) => {
      const other: SessionHeader = { ...header, format }
      // A store may decode what it holds: a header of another format is a header, so a host can say what it found.
      expect(Schema.is(SessionHeaderSchema)(other)).toBe(true)
      expect(Result.match(currentFormat(other), { onSuccess: () => "current", onFailure: (refusal) => `${refusal.reason}: ${refusal.message}` })).toBe(expected)
    })
    expect(Result.match(inspectionOf({ header: { ...header, format: JOURNAL_FORMAT + 1 }, events: [] }), { onSuccess: () => "inspected", onFailure: (refusal) => "reason" in refusal ? refusal.reason : refusal._tag })).toBe("FormatMismatch")
  })

  test("refuses a journal the session's transitions do not allow", () => {
    const told = (...drafts: ReadonlyArray<StoredDraft>) => Result.match(inspectionOf({ header, events: journal(...drafts) }), { onSuccess: () => "inspected", onFailure: (refusal) => refusal._tag })
    expect(told(turnEnded(TurnNumber.make(1), { _tag: "Completed" }))).toBe("SessionRefused")
  })
})

describe("where a branch is cut", () => {
  const id = SessionId.make("s")
  /** Records each with its turn, at consecutive places. */
  const turns = (...records: ReadonlyArray<readonly [number, StoredDraft]>): ReadonlyArray<StoredEvent> =>
    records.map(([turn, draft], index) => ({ seq: Seq.make(index + 1), at: 0, turn: TurnNumber.make(turn), ...draft }))
  const one = TurnNumber.make(1)
  const two = TurnNumber.make(2)
  const closedOne: ReadonlyArray<readonly [number, StoredDraft]> = [[1, turnStarted(one)], [1, note("a")], [1, turnEnded(one, { _tag: "Completed" })]]
  const told = (result: Result.Result<Seq, { readonly reason: string }>) => Result.match(result, { onSuccess: (seq): number | string => seq, onFailure: (refusal) => refusal.reason })

  const table: ReadonlyArray<readonly [string, ReadonlyArray<StoredEvent>, number | undefined, number | string]> = [
    // the journal, the turn asked for (none: the last closed), the place cut at or the refusal
    ["a session with no turn", [], undefined, "NoClosedTurn"],
    ["a session whose only turn is open", turns([1, turnStarted(one)], [1, note("a")]), undefined, "NoClosedTurn"],
    ["a closed turn, then one open: the last closed", turns(...closedOne, [2, turnStarted(two)], [2, note("b")]), undefined, 3],
    ["a closed turn, then one open: the closed one asked for", turns(...closedOne, [2, turnStarted(two)]), 1, 3],
    ["a closed turn, then one open: the open one asked for", turns(...closedOne, [2, turnStarted(two)]), 2, "NoClosedTurn"],
    ["two closed turns: the last", turns(...closedOne, [2, turnStarted(two)], [2, turnEnded(two, { _tag: "Failed", reason: "x" })]), undefined, 5],
    ["two closed turns: the first asked for", turns(...closedOne, [2, turnStarted(two)], [2, turnEnded(two, { _tag: "Completed" })]), 1, 3],
    ["a turn that never began asked for", turns(...closedOne), 4, "NoClosedTurn"],
    ["a turn ended twice: the first end closes it", turns(...closedOne, [1, turnEnded(one, { _tag: "Abandoned" })]), 1, 3],
    ["a turn ended twice, the last closed: its first end too", turns(...closedOne, [1, turnEnded(one, { _tag: "Abandoned" })]), undefined, 3],
  ]

  table.forEach(([name, events, through, cut]) => {
    test(name, () => {
      expect(told(cutOf(id, events, through === undefined ? undefined : TurnNumber.make(through)))).toEqual(cut)
    })
  })

  test("a branch's header keeps the session's owner and parent, and says where it was cut", () => {
    const from: SessionHeader = { id, owner: Owner.make("learner"), parent: SessionId.make("caller"), createdAt: 5, format: JOURNAL_FORMAT }
    expect(branchHeaderOf(SessionId.make("b"), from, Seq.make(3), 9)).toEqual({
      id: SessionId.make("b"), owner: Owner.make("learner"), parent: SessionId.make("caller"), branch: { of: id, through: Seq.make(3) }, createdAt: 9, format: JOURNAL_FORMAT,
    })
  })

  test("a header with a branch reads back; read by a reader that does not know branches it is a session of its own", () => {
    const text = JSON.stringify({ id: "b", owner: "learner", branch: { of: "s", through: 3 }, createdAt: 9, format: JOURNAL_FORMAT })
    expect(Result.getOrThrow(Schema.decodeUnknownResult(Schema.fromJsonString(SessionHeaderSchema))(text)).branch).toEqual({ of: id, through: Seq.make(3) })
    const withoutBranches = SessionHeaderSchema.mapFields(({ branch: _branch, ...fields }) => fields)
    expect(Result.getOrThrow(Schema.decodeUnknownResult(Schema.fromJsonString(withoutBranches))(text))).toEqual({ id: SessionId.make("b"), owner: Owner.make("learner"), createdAt: 9, format: JOURNAL_FORMAT })
  })
})
