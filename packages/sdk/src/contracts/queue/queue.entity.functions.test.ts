import { describe, expect, test } from "bun:test"
import { Effect, Exit, Option } from "effect"
import { assistantMessage, Seq, SessionId, stored, toolResult, TurnNumber, turnStarted, userMessage } from "@xandreed/core"
import type { StoredDraft, StoredEvent } from "@xandreed/core"
import { enqueued, steerable, takenDraft, waitingOf } from "./queue.entity.functions.js"
import { INPUT_LIMIT, queuedEvent, QueueId } from "./queue.entity.js"
import type { QueueInput } from "./queue.entity.js"

/** A journal of drafts, stored one after another in one turn. */
const journal = (...drafts: ReadonlyArray<StoredDraft>): ReadonlyArray<StoredEvent> =>
  drafts.map((draft, at): StoredEvent => ({
    seq: Seq.make(at + 1),
    at: 0,
    turn: TurnNumber.make(1),
    name: draft.name,
    data: draft.data,
    tags: draft.tags,
    skippable: draft.skippable,
    ...(draft.message === undefined ? {} : { message: draft.message }),
  }))

const id = (text: string) => QueueId.make(text)
const steer = (text: string): QueueInput => ({ text, delivery: "steer" })
const next = (text: string): QueueInput => ({ text, delivery: "next" })
const task = SessionId.make("task-session")

/** What `enqueued` decides over a journal: the draft's data, or the failure's tag, or `retry` for a no-op. */
const decided = (events: ReadonlyArray<StoredEvent>, key: string, input: QueueInput, capacity?: number) =>
  Exit.match(Effect.runSyncExit(enqueued(id(key), input, capacity === undefined ? {} : { capacity })(events)), {
    onFailure: (cause) => ["QueueConflict", "QueueFull", "QueueRefused"].find((tag) => String(cause).includes(tag)) ?? "defect",
    onSuccess: (done) => Option.match(done.draft, { onNone: () => (done.result.fresh ? "fresh, no draft" : "retry"), onSome: (draft) => draft.data }),
  })

/** A queued record as `enqueued` makes it, for a journal. */
const queued = (key: string, input: QueueInput) => Option.getOrThrow(Effect.runSync(enqueued(id(key), input)([])).draft)
const takenOf = (key: string, input: QueueInput) => takenDraft({ id: id(key), input, seq: 0 })
/** A text one character over what `enqueued` takes, and a record holding it, as another writer or a later limit stores it. */
const OVER = "x".repeat(INPUT_LIMIT + 1)
const storedOver = (key: string): StoredDraft => stored(queuedEvent, { id: id(key), text: OVER, delivery: "steer" })

describe("waitingOf", () => {
  test("the inputs queued and taken by no user message, in the order queued", () => {
    const cases: ReadonlyArray<readonly [string, ReadonlyArray<StoredEvent>, ReadonlyArray<string>]> = [
      ["nothing queued", journal(userMessage("hello")), []],
      ["two queued, none taken", journal(queued("a", steer("A")), queued("b", next("B"))), ["a", "b"]],
      ["the first taken", journal(queued("a", steer("A")), queued("b", next("B")), takenOf("a", steer("A"))), ["b"]],
      ["a person's message with no queued key takes nothing", journal(queued("a", steer("A")), userMessage("A")), ["a"]],
      ["a message naming an id never queued takes nothing", journal(queued("a", steer("A")), userMessage("Z", { queued: "z" })), ["a"]],
      ["a queued record that does not decode is passed over", journal({ ...queued("a", steer("A")), data: { id: "a" } } as StoredDraft, queued("b", next("B"))), ["b"]],
      ["one queued twice under one id waits once", journal(queued("a", steer("A")), queued("a", steer("A"))), ["a"]],
      ["a record whose text is over the limit enqueued takes still waits", journal(storedOver("a")), ["a"]],
    ]
    for (const [, events, ids] of cases) expect(waitingOf(events).map((one) => String(one.id))).toEqual([...ids])
  })
})

describe("enqueued", () => {
  test("a retry is a no-op, other content under the id a conflict, a full queue refused, else the record", () => {
    const one = journal(queued("a", steer("A")))
    const taken = journal(queued("a", steer("A")), takenOf("a", steer("A")))
    const full = journal(queued("a", steer("A")), queued("b", steer("B")))
    const cases: ReadonlyArray<readonly [string, ReadonlyArray<StoredEvent>, string, QueueInput, number | undefined, unknown]> = [
      ["a new input", [], "a", steer("A"), undefined, { id: "a", text: "A", delivery: "steer" }],
      ["from another session", [], "r", { ...next("report"), from: task }, undefined, { id: "r", text: "report", delivery: "next", from: task }],
      ["the same input again, waiting", one, "a", steer("A"), undefined, "retry"],
      ["the same input again, taken", taken, "a", steer("A"), undefined, "retry"],
      ["other text under the id", one, "a", steer("B"), undefined, "QueueConflict"],
      ["another delivery under the id", one, "a", next("A"), undefined, "QueueConflict"],
      ["the same text from another session", one, "a", { ...steer("A"), from: task }, undefined, "QueueConflict"],
      ["other text under a taken id", taken, "a", steer("B"), undefined, "QueueConflict"],
      ["as many waiting as the capacity", full, "c", steer("C"), 2, "QueueFull"],
      ["one taken frees a place", journal(queued("a", steer("A")), queued("b", steer("B")), takenOf("a", steer("A"))), "c", steer("C"), 2, { id: "c", text: "C", delivery: "steer" }],
      ["a capacity that is no whole number of 1 or more", [], "a", steer("A"), 0, "defect"],
      ["no text", [], "a", steer(""), undefined, "QueueRefused"],
      ["blank text", [], "a", steer(" \n\t"), undefined, "QueueRefused"],
      ["text of the limit", [], "a", steer("x".repeat(INPUT_LIMIT)), undefined, { id: "a", text: "x".repeat(INPUT_LIMIT), delivery: "steer" }],
      ["text over the limit", [], "a", steer("x".repeat(INPUT_LIMIT + 1)), undefined, "QueueRefused"],
      ["blank text under an id already queued", one, "a", steer(" "), undefined, "QueueConflict"],
      ["other text under the id of a stored record over the limit", journal(storedOver("a")), "a", steer("A"), undefined, "QueueConflict"],
      ["the same text again under the id of a stored record over the limit", journal(storedOver("a")), "a", steer(OVER), undefined, "retry"],
    ]
    for (const [name, events, key, input, capacity, expected] of cases) expect<unknown>([name, decided(events, key, input, capacity)]).toEqual([name, expected])
  })

  test("a refused text is said in words: which input, and why", () => {
    const refusal = (input: QueueInput) => Effect.runSync(Effect.flip(enqueued(id("cmd-1"), input)([])))
    expect(refusal(steer(" "))).toMatchObject({ _tag: "QueueRefused", id: "cmd-1", message: "the input cmd-1 has no words: an input is the person's text, 1 to 24000 characters" })
    expect(refusal(next("x".repeat(INPUT_LIMIT + 5)))).toMatchObject({ _tag: "QueueRefused", id: "cmd-1", message: "the input cmd-1 is 24005 characters long: an input is at most 24000" })
  })
})

describe("takenDraft", () => {
  test("the person's message as userMessage makes it, naming the input and the session it came from", () => {
    expect(takenOf("a", steer("A"))).toMatchObject({ name: "conversation.user.message", data: { queued: "a" }, message: { _tag: "User", text: "A" }, tags: ["conversation"] })
    expect(takenOf("r", { ...next("report"), from: task }).data).toEqual({ queued: "r", from: task })
  })
})

describe("steerable", () => {
  const call = { id: "c1", name: "lookup", params: {} }
  test("no steer lands between a tool call and its result; an earlier turn's call is not the open turn's", () => {
    const cases: ReadonlyArray<readonly [string, ReadonlyArray<StoredDraft>, boolean]> = [
      ["a turn that only started", [turnStarted(TurnNumber.make(1))], true],
      ["an answer with no call", [turnStarted(TurnNumber.make(1)), userMessage("hi"), assistantMessage("hello")], true],
      ["a call waiting for its result", [turnStarted(TurnNumber.make(1)), userMessage("hi"), assistantMessage("", { toolCalls: [call] })], false],
      ["a call answered", [turnStarted(TurnNumber.make(1)), userMessage("hi"), assistantMessage("", { toolCalls: [call] }), toolResult(call, "found", false)], true],
      ["two calls, one answered", [turnStarted(TurnNumber.make(1)), assistantMessage("", { toolCalls: [call, { ...call, id: "c2" }] }), toolResult(call, "found", false)], false],
      ["an earlier turn's unanswered call", [turnStarted(TurnNumber.make(1)), assistantMessage("", { toolCalls: [call] }), turnStarted(TurnNumber.make(2))], true],
    ]
    for (const [name, drafts, expected] of cases) expect([name, steerable(journal(...drafts))]).toEqual([name, expected])
  })
})
