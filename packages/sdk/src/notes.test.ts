import { describe, expect, test } from "bun:test"
import { Cause, Context, Effect, Layer, Option, Schema } from "effect"
import { LanguageModel, Prompt, Tool, Toolkit } from "effect/ai"
import { Core, dataOf, JournalStorage, kernel, messageOf, Sessions, stored, storedEvent, toolResultEvent, TurnNumber, turnStarted, userMessage } from "@xandreed/core"
import { runningTurn } from "./contracts/turn/running-turn.entity.functions.js"
import type { SessionId, StoredEvent } from "@xandreed/core"
import { askedOf, callTool, flatMemory, flatMemoryWith, inProcessJournal, Memory, modelAnswer, scriptedModel, sessions, summarizedEvent, Summarizer, summaryMemory, turnSource, turnsOf } from "./index.js"
import type { ModelScript, TurnRead } from "./index.js"

/*
 * Notes (ADR 0040), as a test: a host writes records about a conversation outside its turns, beside a turn that is
 * open and between turns, from the session plugin that runs the turns and from a second one over the same store. The
 * turns go on as they would without the notes; every stock memory sends what it sends without them; `turnsOf` reads
 * the same turns, each with the notes that name it among its records; a branch copies the notes of the turns it
 * copies.
 */

const Add = Tool.make("add", {
  description: "Add two numbers.",
  parameters: Schema.Struct({ a: Schema.Number, b: Schema.Number }),
  success: Schema.Number,
})
const Lookup = Tool.make("lookup", { description: "Look up the article.", parameters: Schema.Struct({}), success: Schema.String })
const tools = Toolkit.make(Add, Lookup)
const article = Array.from({ length: 30 }, (_, line) => `Line ${line + 1} of the article.`).join("\n")
const toolsLive = tools.toLayer({ add: ({ a, b }) => Effect.succeed(a + b), lookup: () => Effect.succeed(article) })

// #region note
// The host's own record about a conversation: no memory reads it, and it bears no message.
const takenEvent = storedEvent("notes", "taken", { data: Schema.Struct({ where: Schema.String }), skippable: true, tags: ["trace"] })

// A note, outside the turns, whether one is open or not: decided on the journal as it stands, taken once.
const noteOnce = (writer: Context.Service.Shape<typeof Sessions>, conversation: SessionId, where: string) =>
  writer.note(conversation, (events) => Effect.succeed({
    draft: events.some((event) => Option.exists(dataOf(takenEvent, event), (data) => data.where === where))
      ? Option.none()
      : Option.some(stored(takenEvent, { where })),
    result: where,
  }))
// #endregion note

/** Where the host takes a note, if it takes one: a hook its program calls at each of those moments. */
type Hook = (where: string) => Effect.Effect<void, unknown>

/** The host's turn: one message, the model asked until it answers, each call it asks for run. */
const answer = (conversation: SessionId, message: string, hook: Hook) =>
  Effect.scoped(
    Effect.gen(function* () {
      const model = yield* LanguageModel.LanguageModel
      const memory = yield* Memory
      const toolkit = yield* tools
      const session = yield* (yield* Sessions).open(conversation)
      yield* session.append(userMessage(message))
      yield* hook(`after "${message}"`)
      for (let step = 1; step <= 4; step++) {
        const prompt = Prompt.make([{ role: "system", content: "Use a tool when it helps." }, ...(yield* memory.context(session))])
        const said = yield* modelAnswer(model.streamText({ prompt, toolkit: tools, disableToolCallResolution: true, toolCallValidation: "deferred" }), session)
        if (said.toolCalls.length === 0) return said.text
        yield* hook(`between the calls of "${message}" and their results`)
        for (const call of said.toolCalls) yield* callTool(toolkit, call, session)
      }
      return "I stopped after 4 steps."
    }),
  )

/** The third message: long enough that the summary memory, under its budget, folds the turns before it. */
const THANKS = `Thanks. ${"That was all I needed to know today. ".repeat(4).trim()}`

const script: ModelScript = [
  { _tag: "Calls", pieces: [], calls: [{ name: "add", params: { a: 2, b: 3 } }] },
  { _tag: "Answers", pieces: ["It is 5."] },
  { _tag: "Calls", pieces: [], calls: [{ name: "lookup", params: {} }] },
  { _tag: "Answers", pieces: ["Found it."] },
  { _tag: "Answers", pieces: ["You are welcome."] },
]

/**
 * Three turns of a conversation and a branch cut after the second; with `notes`, a note taken at every moment the
 * hook is called, before the first turn, between turns and after the last, by the plugin that runs the turns and by
 * a second one over the same store in turn. A note is a check-then-append: it is taken once at each moment.
 */
const conversation = (notes: boolean) => Effect.gen(function* () {
  const same = yield* Sessions
  const other = Context.get(yield* Layer.build(sessions().pipe(Layer.provide(Layer.merge(Layer.succeed(JournalStorage, yield* JournalStorage), Layer.succeed(Core, yield* Core))))), Sessions)
  const id = yield* same.create({ owner: "host" })
  let taken = 0
  const hook: Hook = (where) => {
    if (!notes) return Effect.void
    return Effect.asVoid(noteOnce(taken++ % 2 === 0 ? other : same, id, where))
  }
  yield* hook("before the first turn")
  yield* answer(id, "What is 2 + 3?", hook)
  yield* hook("between the first and second turns")
  yield* answer(id, "Look it up.", hook)
  yield* hook("between the second and third turns")
  yield* answer(id, THANKS, hook)
  yield* hook("after the last turn")
  const branch = yield* same.fork(id, { through: TurnNumber.make(2) })
  return { journal: (yield* same.read(id)).events, branch: (yield* same.read(branch)).events }
})

const store = Layer.provideMerge(sessions(), Layer.provideMerge(inProcessJournal(), kernel()))
const summarizer = Layer.succeed(Summarizer, Summarizer.of({ summarize: ({ messages }) => Effect.succeed(`${messages.length} messages folded`) }))
const memories: ReadonlyArray<readonly [string, Layer.Layer<Memory, unknown>]> = [
  ["flat", flatMemory],
  ["flat with pointers", flatMemoryWith({ pointers: { overTokens: 60, previewTokens: 20 } })],
  ["summary", summaryMemory({ budgetTokens: 100, pointers: { overTokens: 60, previewTokens: 20 } }).pipe(Layer.provide(summarizer))],
]

/** The conversation run over `memory`: its journal, its branch's, and every prompt the model was sent, as text. */
const ran = (memory: Layer.Layer<Memory, unknown>, notes: boolean) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const { model, calls } = yield* scriptedModel(script)
  const kept = yield* conversation(notes).pipe(Effect.provide(Layer.mergeAll(model, toolsLive, Layer.provideMerge(memory, store))))
  return { ...kept, sent: (yield* calls).map((prompt) => prompt.map((message) => message.text)) }
})))

/** A pointer names its result by its place, which a note before it moves: read as the result's rank among the journal's results. */
const byRank = (sent: ReadonlyArray<ReadonlyArray<string>>, journal: ReadonlyArray<StoredEvent>) => {
  const results = journal.filter((event) => event.name === toolResultEvent.name).map((event): number => event.seq)
  return sent.map((prompt) => prompt.map((text) => text.replace(/with result (\d+)/g, (_, seq: string) => `with the result ranked ${results.indexOf(Number(seq))}`)))
}

const isNote = (event: StoredEvent) => event.name === takenEvent.name
/** A turn as `turnsOf` reads it, its places left out (a note moves them) and its records named, the notes apart. */
const shape = (turn: TurnRead) => ({
  turn: Number(turn.turn),
  opened: Option.isSome(turn.opened),
  messages: turn.messages.map((message) => message.text),
  steps: turn.steps.map((step) => ({ text: step.text, calls: step.calls.map((call) => ({ name: call.name, input: call.input, result: Option.getOrNull(Option.map(call.result, (result) => result.result)) })) })),
  answer: Option.getOrNull(turn.answer),
  closed: Option.getOrNull(Option.map(turn.closed, (closed) => closed.outcome)),
  records: turn.records.filter((event) => !isNote(event)).map((event): string => event.name),
})
const notesOf = (events: ReadonlyArray<StoredEvent>) => events.filter(isNote).map((event) => ({ turn: Number(event.turn), data: JSON.stringify(event.data) }))

describe("a conversation with notes beside and between its turns", () => {
  for (const [name, memory] of memories) {
    test(`the ${name} memory sends exactly what it sends without the notes`, async () => {
      const [plain, noted] = [await ran(memory, false), await ran(memory, true)]
      expect(noted.sent.length).toBe(5)
      expect(byRank(noted.sent, noted.journal)).toEqual(byRank(plain.sent, plain.journal))
      // The notes are there, each taken once, by the two plugins in turn.
      expect(noted.journal.filter(isNote).length).toBe(9)
    })
  }

  test("the memories under test do what they are there for: a result is pointed, and the summary folds", async () => {
    const pointing = await ran(memories[1]![1], true)
    expect(pointing.sent.flat().some((text) => text.includes("call readResult with result"))).toBe(true)
    const folding = await ran(memories[2]![1], true)
    expect(folding.journal.some((event) => event.name === summarizedEvent.name)).toBe(true)
    expect(folding.sent.at(-1)?.[1]).toContain("<conversation-summary>")
  })

  test("turnsOf reads the same turns, each holding the notes that name it; a note after the last turn is no turn until the next opens", async () => {
    const [plain, noted] = [await ran(flatMemory, false), await ran(flatMemory, true)]
    const turns = turnsOf(noted.journal)
    expect(turns.map(shape)).toEqual(turnsOf(plain.journal).map(shape))
    expect(turns.map((turn) => turn.records.filter(isNote).map((event) => event.data))).toEqual([
      [{ where: "before the first turn" }, { where: 'after "What is 2 + 3?"' }, { where: 'between the calls of "What is 2 + 3?" and their results' }],
      [{ where: "between the first and second turns" }, { where: 'after "Look it up."' }, { where: 'between the calls of "Look it up." and their results' }],
      [{ where: "between the second and third turns" }, { where: `after "${THANKS}"` }],
    ])
    // The last turn of the list is the one that ran, as a host that curates the turn that just ran reads it, the note after it
    // taken: its source is the one the conversation without notes gives.
    const last = (journal: ReadonlyArray<StoredEvent>) => turnSource(turnsOf(journal), Option.getOrElse(Option.map(Option.fromNullishOr(turnsOf(journal).at(-1)), (turn) => turn.turn), () => TurnNumber.make(1)))
    expect(Number(turns.at(-1)?.turn)).toBe(3)
    expect(Option.map(last(noted.journal), (source) => source.said)).toEqual(Option.map(last(plain.journal), (source) => source.said))
    expect(Option.isSome(last(noted.journal))).toBe(true)
    // The turns a journal holds never go down along it: a note names the turn whose records it sits among.
    expect(noted.journal.map((event): number => event.turn)).toEqual([...noted.journal.map((event): number => event.turn)].sort((a, b) => a - b))
  })

  test("work reaches check-then-append through its turn: what it decided is stored, its decision's failure is its own, a refused write a defect", async () => {
    const outcome = await Effect.runPromise(Effect.gen(function* () {
      const all = yield* Sessions
      const id = yield* all.create({ owner: "host" })
      return yield* all.turn(id, (session) => Effect.gen(function* () {
        const turn = runningTurn(session)
        const kept = yield* turn.transact((events) => Effect.succeed({ draft: Option.some(stored(takenEvent, { where: "in a tool" })), result: events.length }))
        const failed = yield* Effect.flip(turn.transact(() => Effect.fail("no room for a note" as const)))
        const refused = yield* Effect.exit(turn.transact(() => Effect.succeed({ draft: Option.some(turnStarted(TurnNumber.make(2))), result: 0 })))
        return { read: kept.result, stored: Option.map(kept.stored, (event) => Number(event.seq)), failed, refused: refused._tag === "Failure" && Cause.hasDies(refused.cause) }
      }))
    }).pipe(Effect.provide(store)))
    expect(outcome).toEqual({ read: 1, stored: Option.some(2), failed: "no room for a note", refused: true })
  })

  test("the person's message noted on a free session is the next turn's: recall asks it, the summary keeps it out of the fold, the turn answers it, and a branch carries it with that turn", async () => {
    // The third message, said while the session is free: with `noted`, the host notes it between the turns and the third
    // turn appends none; without, the third turn appends it as the others are.
    const run = (noted: boolean) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { model, calls } = yield* scriptedModel(script)
      const kept = yield* Effect.gen(function* () {
        const all = yield* Sessions
        const id = yield* all.create({ owner: "host" })
        yield* answer(id, "What is 2 + 3?", () => Effect.void)
        yield* answer(id, "Look it up.", () => Effect.void)
        const note = noted ? yield* all.note(id, () => Effect.succeed({ draft: Option.some(userMessage(THANKS)), result: undefined })) : undefined
        const asked = askedOf((yield* all.read(id)).events)
        yield* Effect.scoped(Effect.gen(function* () {
          const session = yield* all.open(id)
          if (!noted) yield* session.append(userMessage(THANKS))
          const prompt = Prompt.make([{ role: "system", content: "Use a tool when it helps." }, ...(yield* (yield* Memory).context(session))])
          yield* modelAnswer((yield* LanguageModel.LanguageModel).streamText({ prompt, toolkit: tools, disableToolCallResolution: true, toolCallValidation: "deferred" }), session)
        }))
        const [through2, through3] = [yield* all.fork(id, { through: TurnNumber.make(2) }), yield* all.fork(id, { through: TurnNumber.make(3) })]
        return {
          noteTurn: Option.getOrNull(Option.flatMap(Option.fromNullishOr(note), (taken) => Option.map(taken.stored, (event): number => event.turn))),
          asked,
          journal: (yield* all.read(id)).events,
          branches: [(yield* all.read(through2)).events, (yield* all.read(through3)).events],
        }
      }).pipe(Effect.provide(Layer.mergeAll(model, toolsLive, Layer.provideMerge(memories[2]![1], store))))
      return { ...kept, sent: (yield* calls).map((prompt) => prompt.map((message) => message.text)) }
    })))
    const [plain, noted] = [await run(false), await run(true)]
    const thanks = (events: ReadonlyArray<StoredEvent>) => events.filter((event) => event.name === userMessage(THANKS).name && Option.exists(messageOf(event), (message) => message._tag === "User" && message.text === THANKS))
    // Stored under the turn it is the message of, the next of the free session: recall asks it, with the turn before.
    expect(noted.noteTurn).toBe(3)
    expect(noted.asked).toEqual({ last: THANKS, before: { user: "Look it up.", answer: "Found it." } })
    // The summary folds the first two turns and sends the message after its note, as when the turn appended it.
    expect(noted.journal.some((event) => event.name === summarizedEvent.name)).toBe(true)
    expect(noted.sent).toEqual(plain.sent)
    expect(noted.sent.at(-1)?.at(-1)).toBe(THANKS)
    // turnsOf reads the turn as the one that appended it, the message before its start among its records.
    const asked = userMessage(THANKS).name
    expect(turnsOf(noted.journal).map(shape)).toEqual(turnsOf(plain.journal).map(shape).map((turn) =>
      turn.turn === 3 ? { ...turn, records: [asked, ...turn.records.filter((name) => name !== asked)] } : turn))
    // A branch through the second turn holds no part of the third; one through the third holds its message.
    expect(noted.branches.map((branch) => thanks(branch).map((event): number => event.turn))).toEqual([[], [3]])
  })

  test("a branch cut after the second turn copies the notes of the turns it copies, and none that names the third", async () => {
    const [plain, noted] = [await ran(flatMemory, false), await ran(flatMemory, true)]
    expect(noted.branch.filter((event) => !isNote(event)).map((event) => event.name)).toEqual(plain.branch.map((event) => event.name))
    expect(notesOf(noted.branch)).toEqual(notesOf(noted.journal).filter((note) => note.turn <= 2))
    expect(notesOf(noted.branch).map((note) => note.turn)).toEqual([1, 1, 1, 2, 2, 2])
  })
})
