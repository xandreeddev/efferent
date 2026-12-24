// Lesson 21 on the page's runtime, with Echo: tests every claim the mdx makes,
// including capability-only `defineAgent`, the configured loop module in
// `engine.ts` (`system`, hybrid progressive `promptParts`, `maxSteps`,
// `stepCapNote`), `CurrentTurn` UI views, progressive `skills`, swapping
// `makeLoop` to the async Promise loop over `bridgeAgent` and
// `promiseToolsOf`, the eight-check `agentEngineConformance` kit, and all
// controls and experiments.
import { afterEach, describe, expect, test } from "bun:test"
import { Option, Result } from "effect"
import { viewsOf } from "@xandreed/sdk"
import { loadEcho } from "../../models/mock.ts"
import { LessonRuntime } from "../../runtime.ts"
import type { Trace } from "../../runtime.ts"
import { emptyBoard, record, viewOf } from "../../trace-model.ts"
import { portableAgents } from "./lesson.ts"

const SOURCES: Record<string, string> = Object.fromEntries(portableAgents.files.map((file) => [file.id, file.defaultText]))

const applied = (id: string, sources = SOURCES) => {
  const experiment = portableAgents.experiments[id]!
  return { ...sources, [experiment.file]: Option.getOrThrow(experiment.apply(sources[experiment.file] ?? "")) }
}

const opened: Array<LessonRuntime> = []
afterEach(async () => { await Promise.all(opened.splice(0).map((runtime) => runtime.dispose())) })

const openPage = async (sources = SOURCES) => {
  const runtime = await LessonRuntime.create(portableAgents)
  opened.push(runtime)
  runtime.setModel(loadEcho())
  const heard: Array<Trace> = []
  runtime.onTrace((trace) => heard.push(trace))
  const until = (match: (trace: Trace) => boolean) => new Promise<void>((resolve) => {
    const stop = runtime.onTrace((trace) => {
      if (match(trace)) {
        stop()
        resolve()
      }
    })
  })
  const built = await runtime.start(sources)
  const say = async (text: string) => {
    const done = until((trace) => trace._tag === "Reply" || trace._tag === "Failed")
    runtime.send(text)
    await done
  }
  const replies = () => heard.flatMap((trace) => trace._tag === "Reply" ? [trace.text] : trace._tag === "Failed" ? [`failed: ${trace.message}`] : [])
  const statuses = () => heard.flatMap((trace) => trace._tag === "Status" ? [trace.text] : [])
  return { runtime, heard, built, say, replies, statuses }
}

describe("lesson 21 on the page (portable agents, Echo)", () => {
  test("runs auto-matched promptParts, on-demand loadPromptPart, CurrentTurn UI views, and progressive skills on kernelEngine, and passes all eight kit checks", async () => {
    const page = await openPage()
    expect(page.built).toEqual({ _tag: "Built" })

    await page.say("What is 144 / 12?")
    expect(page.replies().at(-1)).toBe("The tool answered: calculator says 12.")
    expect(page.statuses()).toContain("tool: calculator")
    const firstPrompts = page.heard.flatMap((t) => (t._tag === "Prompt" ? [t] : []))
    // Turn 1 matched `math-steps` automatically at the tail without loading `table-layout`'s body.
    expect(firstPrompts[0]?.messages.at(-1)?.text).toContain("## math-steps")
    expect(firstPrompts[0]?.messages.at(-1)?.text).not.toContain("## table-layout")

    await page.say("Load prompt part table-layout.")
    expect(page.replies().at(-1)).toBe("Loaded prompt part table-layout.")

    await page.say("Show a table of squares to 4.")
    const views = viewsOf(await page.runtime.journal())
    expect(views.map((v) => [v.id, v.view._tag === "Table" ? v.view.title : ""])).toEqual([["squares", "Squares to 4"]])

    await page.say("How far is 5 km in miles?")
    expect(page.replies().at(-1)).toBe("5 km is 3.1 mi.")

    const board = page.heard.reduce((all, trace) => record(all, trace, 0), emptyBoard(page.runtime.conversation))
    const turn4 = viewOf(board, 4)
    expect(turn4.calls.map((c) => c.tools)).toEqual([
      ["calculator", "show", "loadSkill", "loadPromptPart"],
      ["calculator", "show", "loadSkill", "convert", "loadPromptPart"],
      ["calculator", "show", "loadSkill", "convert", "loadPromptPart"],
    ])
    expect(turn4.steps.find((s) => s.id === "stored-answer-1")?.code).toBe("modelAnswer(stream, session)")
    expect(turn4.steps.find((s) => s.id === "tools-1")?.code).toBe("callTool(toolkit, call, session)")

    const kit = Result.getOrThrow(await page.runtime.runKit("engine", SOURCES))
    expect(kit.map((c) => [c.id, c.passed])).toEqual([
      ["direct-answer", true],
      ["tool-loop", true],
      ["tool-failure-recovers", true],
      ["current-turn", true],
      ["progressive-skills", true],
      ["progressive-prompts", true],
      ["step-cap", true],
      ["multi-turn", true],
    ])
  }, 20_000)

  test("promise-engine experiment: swapping makeLoop in engine.ts to an async Promise loop runs skills, promptParts, and CurrentTurn views unchanged and passes all eight kit checks", async () => {
    const swapped = applied("promise-engine")
    const page = await openPage(swapped)
    expect(page.built).toEqual({ _tag: "Built" })

    await page.say("How far is 5 km in miles?")
    expect(page.replies().at(-1)).toBe("5 km is 3.1 mi.")
    expect(page.statuses()).toContain("tool: loadSkill")
    expect(page.statuses()).toContain("tool: convert")

    await page.say("Load prompt part table-layout.")
    expect(page.replies().at(-1)).toBe("Loaded prompt part table-layout.")

    await page.say("Show a table of squares to 4.")
    const views = viewsOf(await page.runtime.journal())
    expect(views.map((v) => [v.id, v.view._tag === "Table" ? v.view.title : ""])).toEqual([["squares", "Squares to 4"]])

    const board = page.heard.reduce((all, trace) => record(all, trace, 0), emptyBoard(page.runtime.conversation))
    const turn1 = viewOf(board, 1)
    expect(turn1.steps.find((s) => s.id === "stored-answer-1")?.code).toBe("session.append(assistantMessage(…))")
    expect(turn1.steps.find((s) => s.id === "tools-1")?.code).toBe("toolkit.handle(call.name, call.params)")

    const kit = Result.getOrThrow(await page.runtime.runKit("engine", swapped))
    expect(kit.filter((c) => !c.passed)).toEqual([])
    expect(kit).toHaveLength(8)
  }, 20_000)

  test("drop-around experiment: silences the tool status wrapper in the chat and fails tool-loop in Run the kit", async () => {
    const broken = applied("drop-around")
    const page = await openPage(broken)
    expect(page.built).toEqual({ _tag: "Built" })

    await page.say("What is 144 / 12?")
    expect(page.replies().at(-1)).toBe("The tool answered: calculator says 12.")
    expect(page.statuses().filter((s) => s.startsWith("tool:"))).toEqual([])

    const kit = Result.getOrThrow(await page.runtime.runKit("engine", broken))
    expect(kit.filter((c) => !c.passed).map((c) => c.id)).toEqual(["tool-loop"])
  }, 20_000)

  test("one-step-cap experiment: hitting maxSteps = 1 on loopOptions runs stepCapNote with tools disabled and ends cleanly", async () => {
    const capped = applied("one-step-cap")
    const page = await openPage(capped)
    expect(page.built).toEqual({ _tag: "Built" })

    await page.say("How far is 5 km in miles?")
    expect(page.replies().at(-1)).toBe("Loaded units.")
    const prompts = page.heard.flatMap((t) => (t._tag === "Prompt" ? [t] : []))
    expect(prompts).toHaveLength(2)
    expect(prompts[1]?.messages.at(-1)?.text).toContain("[Host note: Summarize what ran so far in one short sentence.]")
  }, 20_000)

  test("every control and experiment finds its line in engine.ts while definition.ts stays pure", () => {
    expect(Object.keys(portableAgents.experiments)).toEqual(["promise-engine", "drop-around", "one-step-cap"])
    for (const [id, experiment] of Object.entries(portableAgents.experiments)) {
      const source = SOURCES[experiment.file] ?? ""
      const next = experiment.apply(source)
      expect([id, Option.isSome(next) && next.value !== source]).toEqual([id, true])
    }
    const maxSteps = portableAgents.controls.maxSteps!
    expect(maxSteps.read(SOURCES.engine ?? "")).toEqual(Option.some(5))
    expect(Option.flatMap(maxSteps.write(SOURCES.engine ?? "", 3), maxSteps.read)).toEqual(Option.some(3))

    const system = portableAgents.controls.system!
    expect(Option.flatMap(system.write(SOURCES.engine ?? "", "Be brief."), system.read)).toEqual(Option.some("Be brief."))
  })
})
