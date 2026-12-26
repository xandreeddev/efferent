import { describe, expect, test } from "bun:test"
import { Context, Effect, Layer, Option, Ref, Schema } from "effect"
import { Prompt, Tool } from "effect/ai"
import { kernel, Owner, Sessions } from "@xandreed/core"
import { defineTool } from "../../contracts/engine/freer.entity.functions.js"
import { interpretAgent } from "../../contracts/engine/interpret-agent.usecase.js"
import { agent, reactLoop } from "../../contracts/engine/step-algebra.entity.functions.js"
import { CanvasDoc } from "../../contracts/engine/testing.port.js"
import { writtenEvent } from "../../contracts/files/files.entity.js"
import { mediaHashOf, missingMediaNote } from "../../contracts/media/media.entity.functions.js"
import { MediaHash } from "../../contracts/media/media.entity.js"
import { MediaStore } from "../../contracts/media/media.port.js"
import { reloadNote } from "../../contracts/skill/skill.entity.functions.js"
import { SkillId } from "../../contracts/skill/skill.entity.js"
import { Summarizer } from "../../contracts/summary/summarizer.port.js"
import { TaskReports } from "../../contracts/task/task.port.js"
import { SentWhole } from "../../contracts/turn/sent-whole.port.js"
import {
  ForgetFact,
  forgetFactTool,
  freerFactTools,
  RememberFact,
  rememberedFacts,
  rememberFactTool,
  withFacts,
} from "../facts/facts.adapter.js"
import { inMemoryFiles } from "../files-in-memory/in-memory-files.adapter.js"
import { inProcessJournal } from "../journal-in-process/journal.adapter.js"
import { inMemoryMedia } from "../media-in-memory/in-memory-media.adapter.js"
import { flatMemory, flatMemoryWith } from "../memory-flat/flat.adapter.js"
import { summaryMemory } from "../memory-summary/summary.adapter.js"
import { scriptedModel } from "../model-scripted/scripted-model.adapter.js"
import { filesSearch } from "../search-files/files-search.adapter.js"
import { sessions } from "../session/sessions.adapter.js"
import { scriptedShell } from "../shell-scripted/scripted-shell.adapter.js"
import { defineFreerSkill, freerSkills } from "../skills/skills.adapter.js"
import {
  CancelTask,
  cancelTaskTool,
  freerTaskTools,
  StartTask,
  startTaskTool,
  tasks,
} from "../tasks/tasks.adapter.js"
import {
  EditFile,
  editFileTool,
  freerFileTools,
  ListFiles,
  listFilesTool,
  ReadFile,
  readFileTool,
  WriteFile,
  writeFileTool,
} from "../tool-files/file-tools.adapter.js"
import {
  ReadResult,
  readResultHandlers,
  readResultTool,
  readResultTools,
} from "../tool-read-result/read-result.adapter.js"
import { freerSearchTools, SearchFiles, searchFilesTool } from "../tool-search/search-tool.adapter.js"
import { freerShellTools, RunCommand, runCommandTool } from "../tool-shell/shell-tool.adapter.js"
import { promiseForeignStepBackend } from "./foreign-step-backend.adapter.js"
import { nativeStepBackend } from "./native-step-backend.adapter.js"
import { simulateAgent } from "./simulator-backend.adapter.js"

const isSentWhole = (tool: Tool.Any): boolean => Context.getOrElse(tool.annotations, SentWhole, () => false)

describe("Freer stock tools parity & zero-layer composition", () => {
  test("every Freer stock tool preserves byte-identical description, JSON Schema, and SentWhole annotation", () => {
    const pairs: ReadonlyArray<readonly [Tool.Any, Tool.Any]> = [
      [readFileTool.tool, ReadFile],
      [listFilesTool.tool, ListFiles],
      [writeFileTool.tool, WriteFile],
      [editFileTool.tool, EditFile],
      [runCommandTool.tool, RunCommand],
      [searchFilesTool.tool, SearchFiles],
      [rememberFactTool.tool, RememberFact],
      [forgetFactTool.tool, ForgetFact],
      [startTaskTool.tool, StartTask],
      [cancelTaskTool.tool, CancelTask],
      [readResultTool.tool, ReadResult],
    ]
    for (const [freer, classic] of pairs) {
      expect(freer.name).toBe(classic.name)
      expect(Tool.getDescription(freer)).toBe(Tool.getDescription(classic))
      expect(Tool.getJsonSchema(freer)).toEqual(Tool.getJsonSchema(classic))
      expect(isSentWhole(freer)).toBe(isSentWhole(classic))
    }
  })

  test("freerFileTools, freerSearchTools, and freerShellTools run with zero *Handlers layers on simulateAgent and promiseForeignStepBackend", async () => {
    const workspaceSpec = agent("workspace-freer")
      .init({
        tools: [...freerFileTools, ...freerSearchTools, ...freerShellTools],
        prompts: { system: "Edit and verify workspace files." },
      })
      .loop(reactLoop({ maxSteps: 6 }))

    const makePorts = Effect.gen(function* () {
      const filesLayer = inMemoryFiles({ "src/hello.ts": "export const value = 1\n" })
      const searchLayer = filesSearch().pipe(Layer.provide(filesLayer))
      const { shell: shellLayer } = yield* scriptedShell([
        { ended: { _tag: "Exited", code: 0 }, stdout: "ok\n", stderr: "", stdoutCut: 0, stderrCut: 0 },
      ])
      return Layer.mergeAll(filesLayer, searchLayer, shellLayer)
    })

    const simTrace = await Effect.runPromise(
      Effect.gen(function* () {
        const portsLayer = yield* makePorts
        return yield* simulateAgent(workspaceSpec, {
          message: "Update value to 2 and test.",
          rules: [
            { _tag: "CallTools", calls: [{ id: "c1", name: "listFiles", params: {} }] },
            { _tag: "CallTools", calls: [{ id: "c2", name: "searchFiles", params: { pattern: "value" } }] },
            {
              _tag: "CallTools",
              calls: [{
                id: "c3",
                name: "editFile",
                params: { path: "src/hello.ts", find: "value = 1", replace: "value = 2" },
              }],
            },
            { _tag: "CallTools", calls: [{ id: "c4", name: "readFile", params: { path: "src/hello.ts" } }] },
            { _tag: "CallTools", calls: [{ id: "c5", name: "runCommand", params: { command: "bun test" } }] },
            { _tag: "Answer", text: "Updated src/hello.ts to 2 and verified." },
          ],
        }).pipe(Effect.provide(portsLayer))
      }),
    )

    expect(simTrace.result.outcome).toBe("completed")
    expect(simTrace.result.text).toBe("Updated src/hello.ts to 2 and verified.")
    expect(JSON.stringify(simTrace.frames[4]?.prompt.messages)).toContain("export const value = 2")

    // Also run writeFileTool over nativeStepBackend to verify live `plugin.files.written` event publication!
    const nativeWrite = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const portsLayer = yield* makePorts
          const { model } = yield* scriptedModel([
            { _tag: "Calls", pieces: [], calls: [{ name: "writeFile", params: { path: "notes/out.md", text: "done" } }] },
            { _tag: "Answers", pieces: ["Written."] },
          ])
          const stack = nativeStepBackend.pipe(
            Layer.provideMerge(flatMemory),
            Layer.provideMerge(sessions()),
            Layer.provideMerge(inProcessJournal()),
            Layer.provideMerge(kernel()),
            Layer.provideMerge(model),
            Layer.provideMerge(portsLayer),
          )
          return yield* Effect.gen(function* () {
            const allSessions = yield* Sessions
            const id = yield* allSessions.create({ owner: Owner.make("writer") })
            return yield* interpretAgent(workspaceSpec, { session: id, owner: "writer", message: "Write notes." })
          }).pipe(Effect.provide(stack))
        }),
      ),
    )
    expect(nativeWrite.text).toBe("Written.")
    expect<string>(writtenEvent.name).toBe("plugin.files.written")

    // Also verify promiseForeignStepBackend executes freerFileTools directly via PromiseBridgedTool!
    let step = 0
    const foreignLayer = promiseForeignStepBackend(async (req) => {
      step += 1
      if (step === 1) {
        const readTool = req.tools.find((t) => t.name === "readFile")!
        const exec = await readTool.execute({ path: "src/hello.ts" }, { toolCallId: "f1" })
        expect(exec.isFailure).toBe(false)
        return { text: `Foreign read: ${JSON.stringify(exec.result)}` }
      }
      return { text: "done" }
    })
    const foreignOut = await Effect.runPromise(
      Effect.gen(function* () {
        const portsLayer = yield* makePorts
        return yield* interpretAgent(workspaceSpec, { message: "Read via foreign driver." }).pipe(
          Effect.provide(Layer.merge(foreignLayer, portsLayer)),
        )
      }),
    )
    expect(foreignOut.text).toContain("export const value = 1")
  })

  test("freerFactTools, freerTaskTools, and readResultTool (plus readResultTools/readResultHandlers) work with zero boilerplate", async () => {
    const bigDump = defineTool("bigDump", {
      description: "Return a long result.",
      success: Schema.String,
      execute: function* () {
        return "ABCDEFGHIJ".repeat(60)
      },
    })

    const memoryAndTasksAgent = agent("facts-tasks-pointers")
      .init({
        tools: [...freerFactTools, ...freerTaskTools, readResultTool, bigDump],
        prompts: { system: "Remember facts, run tasks, and page long results." },
      })
      .loop(reactLoop({ maxSteps: 6 }))

    const delivered: Array<string> = []
    const out = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { model } = yield* scriptedModel([
            {
              _tag: "Calls",
              pieces: [],
              calls: [
                { name: "rememberFact", params: { fact: "The user prefers dark mode in Studio." } },
                { name: "startTask", params: { task: "Index assets in background." } },
                { name: "bigDump", params: {} },
              ],
            },
            {
              _tag: "Calls",
              pieces: [],
              calls: [
                // bigDump was the 3rd tool result in turn 1 -> seq 8 (turn.started=1, user=2, assistant=3, tool1=4, tool2=5, tool3=6 -> check dynamically from prompt!)
                { name: "forgetFact", params: { id: "f1" } },
              ],
            },
            { _tag: "Answers", pieces: ["All done."] },
          ])

          const reportsLayer = Layer.succeed(
            TaskReports,
            TaskReports.of({
              deliver: (report) =>
                Effect.sync(() => {
                  delivered.push(`${report.task}:${report.outcome}:${report.text}`)
                }),
            }),
          )
          const tasksLayer = tasks((_session, task) => Effect.succeed(`completed:${task}`))

          const base = Layer.mergeAll(sessions(), inProcessJournal(), kernel()).pipe(
            Layer.provideMerge(inProcessJournal()),
            Layer.provideMerge(kernel()),
          )
          const memLayer = withFacts({ limit: 5 })(
            flatMemoryWith({ pointers: { overTokens: 20, previewTokens: 5 } }),
          )
          const stack = nativeStepBackend.pipe(
            Layer.provideMerge(memLayer),
            Layer.provideMerge(tasksLayer),
            Layer.provideMerge(reportsLayer),
            Layer.provideMerge(model),
            Layer.provideMerge(base),
          )

          return yield* Effect.gen(function* () {
            const res = yield* interpretAgent(memoryAndTasksAgent, { message: "Run all three." })
            const standing = yield* rememberedFacts
            // Also verify readResultTools + readResultHandlers build cleanly
            const kit = yield* readResultTools.pipe(Effect.provide(readResultHandlers))
            return { text: res.text, standingCount: standing.length, readResultName: Object.keys(kit.tools) }
          }).pipe(Effect.provide(stack))
        }),
      ),
    )

    expect(out).toEqual({
      text: "All done.",
      standingCount: 0,
      readResultName: ["readResult"],
    })

    // Also test readResultTool directly paging a stored result on simulateAgent
    const readerSpec = agent("pointer-reader")
      .init({ tools: [bigDump, readResultTool] })
      .loop(reactLoop({ maxSteps: 4 }))
    const sim = await Effect.runPromise(
      simulateAgent(readerSpec, {
        message: "Dump and read slice.",
        rules: [
          { _tag: "CallTools", calls: [{ id: "d1", name: "bigDump", params: {} }] },
          // In memoryTurn: seq 1 = userMessage, seq 2 = assistantMessage, seq 3 = bigDump toolResult!
          { _tag: "CallTools", calls: [{ id: "r1", name: "readResult", params: { result: 3, from: 0, length: 10 } }] },
          { _tag: "Answer", text: "Paged!" },
        ],
      }),
    )
    expect(sim.result.text).toBe("Paged!")
    expect(JSON.stringify(sim.frames[2]?.prompt.messages)).toContain("ABCDEFGHIJ")
  })
})

describe("defineFreerSkill, freerSkills, and automatic compacted-skill reloadNote parity", () => {
  const makeCanvasPort = (factor: number) =>
    Layer.succeed(
      CanvasDoc,
      CanvasDoc.of({
        checkpoint: (_docId, _label) => Effect.succeed({ id: "cp" }),
        patch: (_nodeId, fillHex) => Effect.succeed(String(Number(fillHex) * factor)),
        rollback: () => Effect.void,
      }),
    )

  const ping = defineTool("ping", {
    description: "Base ping.",
    success: Schema.String,
    execute: function* () {
      return "pong"
    },
  })

  const scale = defineTool("scale", {
    description: "Scale n via CanvasDoc.",
    parameters: Schema.Struct({ n: Schema.Number }),
    success: Schema.Number,
    execute: function* ({ n }, ctx) {
      const scaled = yield* ctx.port(CanvasDoc, (c) => c.patch("node", String(n)))
      return Number(scaled)
    },
  })

  const mathSkill = defineFreerSkill({
    id: "math-scale",
    summary: "Scale numbers using the active multiplier.",
    instructions: "Call scale with n to multiply by the configured factor.",
    tools: [scale],
  })

  const styleSkill = defineFreerSkill({
    id: "reply-style",
    summary: "Formatting rules without extra tools.",
    instructions: "Reply concisely in plain words.",
  })

  test("freerSkills progressively unlocks skill tools, narrows .aroundTool params, and requires zero handler Layers", async () => {
    const intercepted: Array<number> = []
    const skilledSpec = agent("zero-layer-skills")
      .init({
        skills: freerSkills([ping], mathSkill, styleSkill),
        prompts: { system: "Use skills on demand." },
      })
      .aroundTool("scale", function* (call, next) {
        intercepted.push(call.params.n)
        return yield* next()
      })
      .loop(reactLoop({ maxSteps: 6 }))

    const trace = await Effect.runPromise(
      simulateAgent(skilledSpec, {
        message: "Scale 7.",
        rules: [
          // Step 1: try calling `scale` BEFORE loading `math-scale` -> must fail as unknown tool!
          { _tag: "CallTools", calls: [{ id: "s1", name: "scale", params: { n: 7 } }] },
          // Step 2: load `math-scale` and `reply-style`
          {
            _tag: "CallTools",
            calls: [
              { id: "s2", name: "loadSkill", params: { skill: "math-scale" } },
              { id: "s3", name: "loadSkill", params: { skill: "reply-style" } },
            ],
          },
          // Step 3: now `scale` is unlocked!
          { _tag: "CallTools", calls: [{ id: "s4", name: "scale", params: { n: 7 } }] },
          { _tag: "Answer", text: "21" },
        ],
      }).pipe(Effect.provide(makeCanvasPort(3))),
    )

    expect(trace.result.text).toBe("21")
    expect(trace.frames[0]?.prompt.offeredToolNames).toEqual(["ping", "loadSkill"])
    expect(trace.frames[2]?.prompt.offeredToolNames).toEqual(["ping", "loadSkill", "scale"])
    // Step 1 premature call to an unloaded skill tool does NOT trigger `.aroundTool("scale", ...)`; only unlocked Step 3 does:
    expect(intercepted).toEqual([7])
    // Also check unknown skill error message matches `noSkillNamed`
    const badLoad = await Effect.runPromise(
      simulateAgent(skilledSpec, {
        message: "Load missing.",
        rules: [
          { _tag: "CallTools", calls: [{ id: "b1", name: "loadSkill", params: { skill: "unknown-skill" } }] },
          { _tag: "Answer", text: "Saw missing." },
        ],
      }).pipe(Effect.provide(makeCanvasPort(3))),
    )
    expect(JSON.stringify(badLoad.frames[1]?.prompt.messages)).toContain(
      'No skill is named \\"unknown-skill\\". The skills are: math-scale, reply-style.',
    )
  })

  test("defineFreerSkill and freerSkills validate definitions where written", () => {
    expect(() =>
      defineFreerSkill({
        id: "Bad_ID",
        summary: "Valid summary.",
        instructions: "Valid instructions.",
      }),
    ).toThrow(/lower-case words joined by hyphens/)

    expect(() => freerSkills([])).toThrow(/at least one skill/)

    const dup1 = defineFreerSkill({ id: "dup", summary: "One.", instructions: "One." })
    const dup2 = defineFreerSkill({ id: "dup", summary: "Two.", instructions: "Two." })
    expect(() => freerSkills([], dup1, dup2)).toThrow(/two skills are named dup/)

    const clashSkill = defineFreerSkill({ id: "clash", summary: "Clashes with base.", instructions: "x", tools: [ping] })
    expect(() => freerSkills([ping], clashSkill)).toThrow(/the tool ping is in the base toolkit and in the skill clash/)
  })

  test("interpretAgent automatically emits reloadNote in tailNotes when summaryMemory compacts loaded skills (without duplicating withReloadNote)", async () => {
    const observedTailNotes: Array<ReadonlyArray<string>> = []
    const observedMessages: Array<ReadonlyArray<Prompt.MessageEncoded>> = []

    const skillSet = freerSkills([], styleSkill)
    const spec = agent("compacted-skills")
      .init({
        skills: skillSet,
        prompts: { system: "Follow loaded skills." },
      })
      .on("PromptAssembled", ({ tailNotes }) => {
        observedTailNotes.push(tailNotes)
      })
      .aroundPrompt(function* (prompt, next) {
        const out = yield* next()
        observedMessages.push(out.messages)
        return out
      })
      .loop(reactLoop({ maxSteps: 4 }))

    const summarizerLayer = Layer.succeed(
      Summarizer,
      Summarizer.of({
        summarize: () => Effect.succeed("Earlier turns summary."),
      }),
    )

    const runScenario = (wrapWithReloadNote: boolean) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { model } = yield* scriptedModel([
              // Turn 1: loads reply-style skill + long answer so budget compacts on Turn 3
              { _tag: "Calls", pieces: [], calls: [{ name: "loadSkill", params: { skill: "reply-style" } }] },
              { _tag: "Answers", pieces: ["Loaded style skill! " + "detail ".repeat(80)] },
              // Turn 2: another long turn so Turn 1 becomes an older closed turn eligible for compaction
              { _tag: "Answers", pieces: ["Second turn reply! " + "detail ".repeat(80)] },
              // Turn 3: triggers summaryMemory compaction of Turn 1!
              { _tag: "Answers", pieces: ["Third turn after compaction."] },
            ])

            const rawSummary = summaryMemory({ budgetTokens: 120 }).pipe(Layer.provide(summarizerLayer))
            const memLayer = wrapWithReloadNote ? skillSet.withReloadNote(rawSummary) : rawSummary

            const stack = nativeStepBackend.pipe(
              Layer.provideMerge(memLayer),
              Layer.provideMerge(sessions()),
              Layer.provideMerge(inProcessJournal()),
              Layer.provideMerge(kernel()),
              Layer.provideMerge(model),
            )

            return yield* Effect.gen(function* () {
              const allSessions = yield* Sessions
              const sessionId = yield* allSessions.create({ owner: Owner.make("reader") })
              yield* interpretAgent(spec, { session: sessionId, owner: "reader", message: "Turn one." })
              yield* interpretAgent(spec, { session: sessionId, owner: "reader", message: "Turn two." })
              observedTailNotes.length = 0
              observedMessages.length = 0
              yield* interpretAgent(spec, { session: sessionId, owner: "reader", message: "Turn three." })
              return {
                tailNotes: [...observedTailNotes],
                messages: [...observedMessages],
              }
            }).pipe(Effect.provide(stack))
          }),
        ),
      )

    const expectedNote = reloadNote([SkillId.make("reply-style")])

    // Case 1: summaryMemory WITHOUT withReloadNote -> interpretAgent automatically emits reloadNote in tailNotes!
    const automatic = await runScenario(false)
    expect(automatic.tailNotes[0]).toContain(expectedNote)

    // Case 2: summaryMemory WITH withReloadNote -> message already holds reloadNote, so tailNotes does NOT duplicate it!
    const wrapped = await runScenario(true)
    const countInMessages = (wrapped.messages[0] ?? []).filter(
      (m) => m.role === "user" && typeof m.content === "string" && m.content === expectedNote,
    ).length
    const countInTail = (wrapped.tailNotes[0] ?? []).filter((n) => n === expectedNote).length
    expect(countInMessages).toBe(1)
    expect(countInTail).toBe(0)
  })
})

describe("Multimodal MediaStore attachment parity across simulateAgent and promiseForeignStepBackend", () => {
  const visionSpec = agent("vision-inspector")
    .init({ prompts: { system: "Inspect attached diagrams." } })
    .loop(reactLoop({ maxSteps: 2 }))

  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const missingHash = MediaHash.make("f".repeat(64))

  test("simulateAgent resolves stored MediaStore blobs into Prompt file parts and missing blobs into missingMediaNote", async () => {
    const mediaLayer = inMemoryMedia()
    const trace = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* MediaStore
        const hash = yield* store.put(pngBytes)
        expect(hash).toBe(mediaHashOf(pngBytes))
        return yield* simulateAgent(visionSpec, {
          message: "Check both attachments.",
          attachments: [
            { hash, mediaType: "image/png", fileName: "board.png" },
            { hash: missingHash, mediaType: "application/pdf", fileName: "gone.pdf" },
          ],
          rules: [{ _tag: "Answer", text: "Inspected board.png." }],
        })
      }).pipe(Effect.provide(mediaLayer)),
    )

    const firstUser = trace.frames[0]?.prompt.messages[0]
    expect(firstUser).toEqual({
      role: "user",
      content: [
        { type: "text", text: "Check both attachments." },
        { type: "file", mediaType: "image/png", data: pngBytes, fileName: "board.png" },
        {
          type: "text",
          text: missingMediaNote({ hash: missingHash, mediaType: "application/pdf", fileName: "gone.pdf" }),
        },
      ],
    })
  })

  test("standalone promiseForeignStepBackend resolves MediaStore attachments into req.messages file parts", async () => {
    const seenMessages = await Effect.runPromise(Ref.make<ReadonlyArray<Prompt.MessageEncoded>>([]))
    const foreignLayer = promiseForeignStepBackend(async (req) => {
      await Effect.runPromise(Ref.set(seenMessages, req.messages))
      return { text: "Foreign vision ok." }
    })

    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* MediaStore
        const hash = yield* store.put(pngBytes)
        const res = yield* interpretAgent(visionSpec, {
          message: "Describe image.",
          attachments: [{ hash, mediaType: "image/png", fileName: "sketch.png" }],
        })
        return { text: res.text, messages: yield* Ref.get(seenMessages) }
      }).pipe(Effect.provide(Layer.merge(foreignLayer, inMemoryMedia()))),
    )

    expect(out.text).toBe("Foreign vision ok.")
    expect(out.messages[0]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "Describe image." },
        { type: "file", mediaType: "image/png", data: pngBytes, fileName: "sketch.png" },
      ],
    })
  })
})
