import { describe, expect, test } from "bun:test"
import { Array as Arr, Context, Effect, Layer, Option, Order, Scheduler, Schema } from "effect"
import type { Scope } from "effect"
import { LanguageModel, Prompt, Tool, Toolkit } from "effect/ai"
import { assistantMessage, Core, dataOf, JournalStorage, kernel, SessionId, Sessions, toolResult, userMessage, userMessageEvent } from "@xandreed/core"
import type { StoredEvent } from "@xandreed/core"
import {
  askedOf, callTool, enqueue, flatMemory, inProcessJournal, Memory, modelAnswer, QueueId, questionOf, reportText, scriptedModel, sessions, takeNext, takeSteers,
  taskReport, TaskId, turnsOf, waitingOf,
} from "./index.js"
import type { ModelScript, QueueInput, TaskReport } from "./index.js"

/*
 * The stored queue (ADR 0042), as a test: inputs queued for a session by notes, from the plugin that runs its turns or
 * from a second one over the store, and taken by its open turn, each as the person's message, which is its receipt.
 */

const Lookup = Tool.make("lookup", { description: "Look something up.", parameters: Schema.Struct({}), success: Schema.String })
const tools = Toolkit.make(Lookup)
const toolsLive = tools.toLayer({ lookup: () => Effect.succeed("The shop opens at nine.") })

const store = Layer.provideMerge(sessions(), Layer.provideMerge(inProcessJournal(), kernel()))
/** A second session plugin over the store the first one uses: another request's, or another part of the host's. */
const another = Effect.gen(function* () {
  const built = yield* Layer.build(sessions().pipe(Layer.provide(Layer.merge(Layer.succeed(JournalStorage, yield* JournalStorage), Layer.succeed(Core, yield* Core)))))
  return Context.get(built, Sessions)
})

const id = (text: string) => QueueId.make(text)
const steer = (text: string): QueueInput => ({ text, delivery: "steer" })
const next = (text: string): QueueInput => ({ text, delivery: "next" })

/** The host's turn: the message, then the model until it answers, a step's calls run, and between steps the steers taken. */
const answer = (conversation: SessionId, message: Option.Option<string>, between: Effect.Effect<void, unknown, Sessions>) => Effect.scoped(Effect.gen(function* () {
  const model = yield* LanguageModel.LanguageModel
  const memory = yield* Memory
  const toolkit = yield* tools
  const session = yield* (yield* Sessions).open(conversation)
  yield* Option.match(message, { onNone: () => Effect.asVoid(takeNext(session)), onSome: (text) => Effect.asVoid(session.append(userMessage(text))) })
  for (let step = 1; step <= 4; step++) {
    const prompt = Prompt.make([{ role: "system", content: "Answer briefly." }, ...(yield* memory.context(session))])
    const said = yield* modelAnswer(model.streamText({ prompt, toolkit: tools, disableToolCallResolution: true, toolCallValidation: "deferred" }), session)
    if (said.toolCalls.length === 0) return said.text
    yield* between
    yield* takeSteers(session)                                    // a call waits for its result: nothing is taken
    for (const call of said.toolCalls) yield* callTool(toolkit, call, session)
    yield* takeSteers(session)                                    // between this step and the next
  }
  return "stopped"
}))

const script: ModelScript = [
  { _tag: "Calls", pieces: [], calls: [{ name: "lookup", params: {} }] },
  { _tag: "Answers", pieces: ["It opens at nine, and today is Monday."] },
]

const ran = <A, E>(program: Effect.Effect<A, E, Sessions | LanguageModel.LanguageModel | Memory | Core | JournalStorage | Tool.Handler<"lookup"> | Scope.Scope>) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const { model, calls } = yield* scriptedModel(script)
  const value = yield* program.pipe(Effect.provide(Layer.mergeAll(model, toolsLive, Layer.provideMerge(flatMemory, store))))
  return { value, sent: (yield* calls).map((prompt) => prompt.map((message) => [message.role, message.text])) }
})))

const isTaken = (event: StoredEvent) => Option.exists(dataOf(userMessageEvent, event), (data) => data.queued !== undefined)

describe("a stored queue of input for a session", () => {
  test("an input queued by a second plugin while a turn runs is taken by that turn as a steer, after the call's result, and sent as the person's message", async () => {
    const queuedBeside = await ran(Effect.gen(function* () {
      const all = yield* Sessions
      const other = yield* another
      const conversation = yield* all.create({ owner: "host" })
      const queued = Effect.asVoid(Effect.provideService(enqueue(conversation, id("cmd-1"), steer("Also say what day it is.")), Sessions, other))
      const reply = yield* answer(conversation, Option.some("When does the shop open?"), queued)
      return { reply, journal: (yield* all.read(conversation)).events }
    }))
    expect(queuedBeside.value.reply).toBe("It opens at nine, and today is Monday.")
    const names = queuedBeside.value.journal.map((event): string => event.name)
    expect(names).toEqual([
      "core.session.turn.started", "conversation.user.message", "conversation.assistant.message", "plugin.queue.queued", "conversation.tool.result",
      "conversation.user.message", "conversation.assistant.message", "core.session.turn.ended",
    ])
    // The second prompt holds the result, then the person's steer, as a user message.
    expect(queuedBeside.sent[1]?.slice(-2)).toEqual([["tool", "→ \"The shop opens at nine.\""], ["user", "Also say what day it is."]])
    expect(waitingOf(queuedBeside.value.journal)).toEqual([])
    // turnsOf, askedOf and questionOf read it as the person's message.
    expect(turnsOf(queuedBeside.value.journal)[0]?.messages.map((message) => message.text)).toEqual(["When does the shop open?", "Also say what day it is."])
    expect(askedOf(queuedBeside.value.journal).last).toBe("Also say what day it is.")
    expect(questionOf(queuedBeside.value.journal)).toBe("Also say what day it is.")
  })

  test("taking the next input mid-turn takes nothing while a tool call waits for its result, and takes it once the result is stored", async () => {
    const result = await ran(Effect.gen(function* () {
      const all = yield* Sessions
      const conversation = yield* all.create({ owner: "host" })
      yield* enqueue(conversation, id("cmd-1"), next("And tomorrow?"))
      return yield* all.turn(conversation, (session) => Effect.gen(function* () {
        const call = { id: "c1", name: "lookup", params: {} }
        yield* session.append(userMessage("When does the shop open?"))
        yield* session.append(assistantMessage("", { toolCalls: [call] }))
        const waiting = yield* takeNext(session)
        yield* session.append(toolResult(call, "The shop opens at nine.", false))
        const answered = yield* takeNext(session)
        return { waiting: Option.isSome(waiting), answered: Option.map(answered, (one) => String(one.id)) }
      }))
    }))
    expect(result.value).toEqual({ waiting: false, answered: Option.some("cmd-1") })
  })

  test("a retry under one id stores nothing, other content under it is a conflict, and a full queue refuses", async () => {
    const result = await ran(Effect.gen(function* () {
      const all = yield* Sessions
      const conversation = yield* all.create({ owner: "host" })
      const first = yield* enqueue(conversation, id("cmd-1"), next("Hello."), { capacity: 2 })
      const again = yield* enqueue(conversation, id("cmd-1"), next("Hello."), { capacity: 2 })
      const conflict = yield* Effect.flip(enqueue(conversation, id("cmd-1"), next("Hello there."), { capacity: 2 }))
      yield* enqueue(conversation, id("cmd-2"), next("And you?"), { capacity: 2 })
      const full = yield* Effect.flip(enqueue(conversation, id("cmd-3"), next("One more."), { capacity: 2 }))
      return { first: first.fresh, again: again.fresh, conflict: conflict._tag, full: full._tag, waiting: waitingOf((yield* all.read(conversation)).events).map((one) => String(one.id)) }
    }))
    expect(result.value).toEqual({ first: true, again: false, conflict: "QueueConflict", full: "QueueFull", waiting: ["cmd-1", "cmd-2"] })
  })

  test("two plugins queueing under one id at once store it once: the same input is fresh for one and a retry for the other, other content a conflict, wherever they are preempted", async () => {
    const budgets = [3, 5, 8, 13, 21]
    const result = await ran(Effect.forEach(budgets, (budget) => Effect.gen(function* () {
      const all = yield* Sessions
      const other = yield* another
      const conversation = yield* all.create({ owner: "host" })
      const queue = (input: QueueInput, by: typeof all) => Effect.match(Effect.provideService(enqueue(conversation, id("cmd-1"), input), Sessions, by), {
        onFailure: (error) => error._tag,
        onSuccess: (receipt) => receipt.fresh ? "fresh" : "retry",
      })
      const same = yield* Effect.all([queue(next("Hello."), all), queue(next("Hello."), other)], { concurrency: "unbounded" })
      const otherConversation = yield* all.create({ owner: "host" })
      const clash = yield* Effect.all([
        Effect.provideService(Effect.match(enqueue(otherConversation, id("cmd-1"), next("Hello.")), { onFailure: (error) => error._tag, onSuccess: () => "stored" }), Sessions, all),
        Effect.provideService(Effect.match(enqueue(otherConversation, id("cmd-1"), next("Goodbye.")), { onFailure: (error) => error._tag, onSuccess: () => "stored" }), Sessions, other),
      ], { concurrency: "unbounded" })
      const queued = (events: ReadonlyArray<StoredEvent>) => events.filter((event) => event.name === "plugin.queue.queued").length
      return {
        same: Arr.sort(same, Order.String),
        clash: Arr.sort(clash, Order.String),
        stored: [queued((yield* all.read(conversation)).events), queued((yield* all.read(otherConversation)).events)],
      }
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget)), { concurrency: 1 }))
    expect(result.value).toEqual(budgets.map(() => ({ same: ["fresh", "retry"], clash: ["QueueConflict", "stored"], stored: [1, 1] })))
  })

  test("a steer queued between turns waits, and is taken as the next turn's message; a retry after it was taken stores nothing", async () => {
    const result = await ran(Effect.gen(function* () {
      const all = yield* Sessions
      const conversation = yield* all.create({ owner: "host" })
      yield* enqueue(conversation, id("cmd-1"), steer("When does the shop open?"))
      const reply = yield* answer(conversation, Option.none(), Effect.void)
      const retry = yield* enqueue(conversation, id("cmd-1"), steer("When does the shop open?"))
      const journal = (yield* all.read(conversation)).events
      return { reply, retry: retry.fresh, taken: journal.filter(isTaken).map((event) => [Number(event.turn), event.data]), waiting: waitingOf(journal) }
    }))
    expect(result.value).toEqual({ reply: "It opens at nine, and today is Monday.", retry: false, taken: [[1, { queued: "cmd-1" }]], waiting: [] })
  })

  test("only an open turn takes: a second plugin's turn opened to take what waits is refused while the first one's is open, and the input is taken once", async () => {
    const result = await ran(Effect.gen(function* () {
      const all = yield* Sessions
      const other = yield* another
      const conversation = yield* all.create({ owner: "host" })
      yield* enqueue(conversation, id("cmd-1"), next("Hello."))
      const [mine, refused] = yield* Effect.scoped(Effect.gen(function* () {
        const session = yield* all.open(conversation)
        const refused = yield* Effect.flip(other.turn(conversation, takeNext))
        return [yield* takeNext(session), refused] as const
      }))
      const theirs = yield* other.turn(conversation, takeNext)
      const journal = (yield* all.read(conversation)).events
      return { mine: Option.map(mine, (one) => String(one.id)), refused: refused._tag === "SessionRefused" ? refused.reason : refused._tag, theirs, taken: journal.filter(isTaken).length }
    }))
    expect(result.value).toEqual({ mine: Option.some("cmd-1"), refused: "SessionBusy", theirs: Option.none(), taken: 1 })
  })

  test("a background task's report is delivered as next, from its session: the record a turn takes is the report taskReport makes, and recall skips it", async () => {
    const report: TaskReport = { task: TaskId.make("t1"), parent: SessionId.make("parent"), session: SessionId.make("task-session"), outcome: "Finished", text: "The shop opens at nine." }
    const result = await ran(Effect.gen(function* () {
      const all = yield* Sessions
      const conversation = yield* all.create({ owner: "host" })
      yield* all.turn(conversation, (session) => session.append(userMessage("Find out when the shop opens.")))
      yield* enqueue(conversation, id(`report-${report.task}`), { text: reportText(report), delivery: "next", from: report.session })
      yield* all.turn(conversation, takeNext)
      return (yield* all.read(conversation)).events
    }))
    const taken = result.value.find(isTaken)
    const made = taskReport(report)
    expect(taken?.message).toEqual(made.message)
    expect(taken?.data).toEqual({ ...made.data as object, queued: "report-t1" })
    expect(questionOf(result.value)).toBe("Find out when the shop opens.")
    expect(askedOf(result.value).last).toBe("Find out when the shop opens.")
  })
})
