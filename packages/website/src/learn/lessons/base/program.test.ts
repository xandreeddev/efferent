// The base program, lesson 2's on `reactLoop`: lesson 2's text still holds
// every piece replaced, the result compiles, and, run as the page runs a
// lesson on one scripted model, lesson 2's `customLoop` and the base's
// `reactLoop` receive the same prompts and leave the same conversation in the
// journal, step limits and dying tool handlers included.
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Context, Effect, Layer, Option, Result, Schema, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import { CONVERSATION_VOCABULARY, Core, messageOf, readJournal, turnStartedEvent, vocabularyOf } from "@xandreed/core"
import { agent, defineTool, interpretAgent, Memory, nativeStepBackend, paired, promptMessage, reactLoop, scriptedModel } from "@xandreed/sdk"
import { programOf, run, runStatements } from "../../evaluate.ts"
import { formatRegion } from "../../format.ts"
import type { Lesson, PageParts, Sources } from "../../lesson.ts"
import { Chat } from "../../page-chat.ts"
import { LessonRuntime } from "../../runtime.ts"
import type { Trace } from "../../runtime.ts"
import { DEFAULT_AGENT as TOOLS_AGENT, IMPORTS as TOOLS_IMPORTS } from "../tools/agent.source.ts"
import { CHAT } from "../tools/chat.source.ts"
import { BAD_TOOLS_LIST, tools as toolsLesson } from "../tools/lesson.ts"
import { DEFAULT_MEMORY, memoryModuleOf } from "../tools/memory.source.ts"
import { DEFAULT_TOOLS, isDefinedToolsList, toolsBodyOf, toolsModuleOf } from "../tools/tools.source.ts"
import { BASE_AGENT, IMPORTS, KERNEL_FUNCTIONS, KERNEL_IMPORTS, moduleOf, withKernelFunctions } from "./agent.source.ts"

const dir = new URL("./generated-program-check/", import.meta.url)
const tsconfig = new URL("./tsconfig.json", dir)

afterAll(() => { rmSync(dir, { recursive: true, force: true }) })
const opened: Array<LessonRuntime> = []
afterEach(async () => { await Promise.all(opened.splice(0).map((runtime) => runtime.dispose())) })

/** How many times `piece` is in `text`. */
const times = (text: string, piece: string): number => text.split(piece).length - 1

/** Every name an import line of `imports` brings in. */
const importedNames = (imports: string): ReadonlyArray<string> =>
  Array.from(imports.matchAll(/import \{\s*([^}]+?)\s*\}/gs), (match) => match[1] ?? "")
    .flatMap((names) => names.split(",").map((name) => name.trim()).filter((name) => name.length > 0))

/** The names lesson 2's memory.ts and tools.ts import, as its page gives them. */
const memoryNames = { Effect, Layer, Option, CONVERSATION_VOCABULARY, messageOf, vocabularyOf, readJournal, Memory, paired, promptMessage }
const toolsNames = { Effect, Schema, defineTool }

/**
 * The base as the page would run it: lesson 2's files and its memory and tools, with the names the base's agent.ts
 * imports (`reactLoop` in place of `customLoop`). Lesson 2's own definition runs `customLoop`.
 */
const baseLesson: Lesson = {
  ...toolsLesson,
  slug: "base",
  evaluate: (sources: Sources, parts: PageParts) =>
    Result.flatMap(run("memory.ts did not run: ", sources.memory ?? "", memoryNames), (memory) => {
      if (!Layer.isLayer(memory)) return Result.fail("memory.ts did not run: flatMemory is not a layer.")
      return Result.flatMap(runStatements("tools.ts did not run: ", toolsBodyOf(sources.tools ?? ""), "tools", toolsNames), (tools) => {
        if (!isDefinedToolsList(tools)) return Result.fail(BAD_TOOLS_LIST)
        return Result.flatMap(runStatements("agent.ts did not run: ", sources.agent ?? "", "main", {
          Effect, Stream,
          Core, turnStartedEvent,
          agent, interpretAgent, nativeStepBackend, reactLoop,
          Chat,
          kernel: parts.kernel, inProcessJournal: parts.inProcessJournal, sessions: parts.sessions, chatOn: parts.chatOn,
          flatMemory: parts.watchMemory(memory), tools, pane: parts.pane, model: parts.model,
        }), programOf)
      })
    }),
}

type Script = Parameters<typeof scriptedModel>[0]

/**
 * Run one program on the page's runtime with a scripted model: each message is sent once the one before is
 * answered, so each is a turn of its own. What comes back is what the model was sent, call by call, the chat
 * session's journal, and what the chat was told.
 */
const onThePage = async (lesson: Lesson, agentSource: string, script: Script, messages: ReadonlyArray<string>, toolsSource: string = DEFAULT_TOOLS) => {
  const runtime = await LessonRuntime.create(lesson)
  opened.push(runtime)
  const scripted = await Effect.runPromise(scriptedModel(script))
  const model = await Effect.runPromise(Effect.scoped(Effect.map(Layer.build(scripted.model), (built) => Context.get(built, LanguageModel.LanguageModel))))
  runtime.setModel({ choice: { id: "scripted", kind: "echo", label: "Scripted", blurb: "A model that follows a script.", memoryMB: 0 }, model, interrupt: () => {}, dispose: () => {} })
  const heard: Array<Trace> = []
  runtime.onTrace((trace) => heard.push(trace))
  expect(await runtime.start({ agent: agentSource, tools: toolsSource, memory: DEFAULT_MEMORY })).toEqual({ _tag: "Built" })
  for (const message of messages) {
    const answered = new Promise<void>((resolve) => { const stop = runtime.onTrace((trace) => { if (trace._tag === "Reply" || trace._tag === "Failed") { stop(); resolve() } }) })
    runtime.send(message)
    await answered
  }
  const journal = await runtime.journal()
  return {
    prompts: await Effect.runPromise(scripted.calls),
    conversation: journal.map((record) => ({ name: String(record.name), turn: Number(record.turn), message: record.message })),
    data: journal.flatMap((record) => (record.name === "conversation.assistant.message" ? [record.data] : [])),
    told: heard.flatMap((trace) => (trace._tag === "Piece" || trace._tag === "Reply" || trace._tag === "Failed" || trace._tag === "Status" ? [trace] : [])),
  }
}

const MESSAGES = ["Hello.", "What is 6 * 7?", "What is 1 / 0?", "Search for x, and add six to seven."]
const SCRIPT: Script = [
  // A plain answer, in two pieces.
  { _tag: "Answers", pieces: ["Hi ", "there."] },
  // A call that succeeds, with words before it.
  { _tag: "Calls", pieces: ["Let me work it out."], calls: [{ name: "calculator", params: { a: 6, op: "*", b: 7 } }] },
  { _tag: "Answers", pieces: ["It is 42."] },
  // A call the tool fails.
  { _tag: "Calls", pieces: [], calls: [{ name: "calculator", params: { a: 1, op: "/", b: 0 } }] },
  { _tag: "Answers", pieces: ["That cannot be done."] },
  // A tool that does not exist, and parameters the toolkit refuses, in one answer.
  { _tag: "Calls", pieces: [], calls: [{ name: "search", params: { q: "x" } }, { name: "calculator", params: { a: "six", op: "+", b: 7 } }] },
  { _tag: "Answers", pieces: ["Neither worked."] },
]

describe("the base program", () => {
  test("lesson 2's text holds every piece the base replaces, once, and the base is what the replacements leave", () => {
    for (const [from] of KERNEL_FUNCTIONS) expect({ from, held: times(TOOLS_AGENT, from) }).toEqual({ from, held: 1 })
    for (const [from] of KERNEL_IMPORTS) expect({ from, held: times(TOOLS_IMPORTS, from) }).toEqual({ from, held: 1 })
    expect(withKernelFunctions(TOOLS_AGENT)).toBe(BASE_AGENT)
    // Nothing of the hand-written customLoop is left, and reactLoop is there.
    for (const gone of ["customLoop", "assemblePrompt", "executeTools", "step.drainSteers", "step.finish"]) {
      expect({ gone, left: BASE_AGENT.includes(gone) }).toEqual({ gone, left: false })
    }
    expect(times(BASE_AGENT, "reactLoop({ maxSteps: MAX_STEPS })")).toBe(1)
    expect(BASE_AGENT.includes("\n\n\n")).toBe(false)
  })

  test("the base imports exactly the names its code uses", () => {
    const names = importedNames(IMPORTS)
    expect(names).toEqual([
      "Effect", "Stream",
      "Core", "kernel", "turnStartedEvent",
      "agent", "inProcessJournal", "interpretAgent", "nativeStepBackend", "reactLoop", "sessions",
      "Chat", "chatOn", "flatMemory", "tools",
    ])
    expect(names.filter((name) => !new RegExp(`\\b${name}\\b`).test(BASE_AGENT))).toEqual([])
  })

  test("Format leaves the base as it is", async () => {
    expect(await formatRegion(BASE_AGENT, "")).toEqual({ ok: true, text: BASE_AGENT })
  })

  test("lesson 2's customLoop and the base's reactLoop receive the same prompts and leave the same conversation in the journal", async () => {
    const byHand = await onThePage(toolsLesson, TOOLS_AGENT, SCRIPT, MESSAGES)
    const base = await onThePage(baseLesson, BASE_AGENT, SCRIPT, MESSAGES)
    expect(base.prompts).toEqual(byHand.prompts)
    expect(base.conversation).toEqual(byHand.conversation)
    expect(base.told).toEqual(byHand.told)
    expect(base.data).toEqual(byHand.data)
    // What both were compared on is the run the script describes: seven model calls, four turns, each kind of result.
    expect(byHand.prompts).toHaveLength(7)
    expect(byHand.conversation.map((record) => record.name)).toEqual([
      "core.session.turn.started", "conversation.user.message", "conversation.assistant.message", "core.session.turn.ended",
      "core.session.turn.started", "conversation.user.message", "conversation.assistant.message", "conversation.tool.result", "conversation.assistant.message", "core.session.turn.ended",
      "core.session.turn.started", "conversation.user.message", "conversation.assistant.message", "conversation.tool.result", "conversation.assistant.message", "core.session.turn.ended",
      "core.session.turn.started", "conversation.user.message", "conversation.assistant.message", "conversation.tool.result", "conversation.tool.result", "conversation.assistant.message", "core.session.turn.ended",
    ])
    expect(byHand.conversation.flatMap((record) => (record.message?._tag === "ToolResult" ? [[record.message.name, record.message.isFailure, record.message.result]] : []))).toEqual([
      ["calculator", false, 42],
      ["calculator", true, "cannot divide by zero"],
      ["search", true, "Toolkit.search.handle: Tool 'search' not found. Available tools: calculator, remember, recall"],
      // The calculator returns its failures (failureMode: "return"), so the toolkit hands the refusal back as its result.
      ["calculator", true, { _tag: "AiError", module: "Toolkit", method: "calculator.handle", reason: { _tag: "ToolParameterValidationError", toolName: "calculator", description: "Expected number\n  at [\"a\"]" } }],
    ])
    expect(byHand.told.flatMap((trace) => (trace._tag === "Reply" ? [trace.text] : []))).toEqual(["Hi there.", "It is 42.", "That cannot be done.", "Neither worked."])
    expect(base.data).toEqual(Array.from({ length: 7 }, () => ({ usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 } })))
  }, 30_000)

  test("both stop at MAX_STEPS with the same reply, and both store a dying tool handler's message as a failed result", async () => {
    const dying = DEFAULT_TOOLS.replace(
      "    notes.push(note)\n    return `Saved. ${notes.length} notes so far.`",
      "    throw new Error(`the note pad is full: ${note}`)",
    )
    expect(dying).not.toBe(DEFAULT_TOOLS)
    const script: Script = [
      { _tag: "Calls", pieces: [], calls: [{ name: "remember", params: { note: "milk" } }] },
      { _tag: "Answers", pieces: ["I could not save it."] },
      { _tag: "Calls", pieces: [], calls: [{ name: "calculator", params: { a: 1, op: "+", b: 1 } }] },
    ]
    const failure = (ran: Awaited<ReturnType<typeof onThePage>>) => ran.conversation.flatMap((record) => (record.message?._tag === "ToolResult" ? [{ ...record.message, id: String(record.message.id) }] : []))
    const byHand = await onThePage(toolsLesson, TOOLS_AGENT.replace("const MAX_STEPS = 5", "const MAX_STEPS = 1"), script, ["Remember milk."], dying)
    const base = await onThePage(baseLesson, BASE_AGENT.replace("const MAX_STEPS = 5", "const MAX_STEPS = 1"), script, ["Remember milk."], dying)
    expect(failure(byHand)).toEqual([{ _tag: "ToolResult", id: "call-1-1", name: "remember", result: "the note pad is full: milk", isFailure: true }])
    expect(failure(base)).toEqual(failure(byHand))
    expect(byHand.told.at(-1)).toMatchObject({ _tag: "Reply", text: "I stopped after 1 steps." })
    expect(base.told.at(-1)).toEqual(byHand.told.at(-1))
  })

  test("type-checks as TypeScript, with lesson 2's chat, memory and tools", () => {
    const at = new URL("./typed/", dir)
    mkdirSync(at, { recursive: true })
    writeFileSync(new URL("./agent.ts", at), moduleOf(BASE_AGENT))
    writeFileSync(new URL("./chat.ts", at), CHAT)
    writeFileSync(new URL("./memory.ts", at), memoryModuleOf(DEFAULT_MEMORY))
    writeFileSync(new URL("./tools.ts", at), toolsModuleOf(DEFAULT_TOOLS))
    writeFileSync(tsconfig, JSON.stringify({ extends: "../../../../../tsconfig.learn.json", include: ["./*/*.ts"], exclude: [] }))
    const checked = Bun.spawnSync(["bunx", "tsc", "-p", fileURLToPath(tsconfig)], { cwd: fileURLToPath(new URL("../../../../", import.meta.url)) })
    expect(`${checked.stdout.toString()}${checked.stderr.toString()}`).toBe("")
    expect(checked.exitCode).toBe(0)
  }, 120_000)
})
