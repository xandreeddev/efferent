// Lesson 21 on the page's runtime, with Echo: tests every claim the mdx makes,
// including Tier 1 Free-Algebra `agent` (`definition.ts`), progressive
// `promptParts` (`table-layout` auto-matched on "table", `concise-bullets`
// loaded on demand via `loadPromptPart`), `.aroundTool` Kleisli status
// banners, `ctx.emitView` UI tables, progressive `skills`, Tier 2
// `interpretAgent`, swapping `engine.ts` to `promiseForeignStepBackend` and
// `durableReplayStepBackend`, catching `broken-backend` with the seven-check
// `stepBackendConformance` kit (`Lesson.kits.backend`), and all controls.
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

const BASE_OFFERED = ["calculator", "remember", "recall", "show", "loadSkill", "loadPromptPart"]
const WITH_CONVERT_OFFERED = ["calculator", "remember", "recall", "show", "loadSkill", "convert", "loadPromptPart"]

describe("lesson 21 on the page (portable agents, Echo)", () => {
  test("runs auto-matched promptParts, on-demand loadPromptPart, ctx.emitView UI views, .aroundTool and progressive skills on nativeStepBackend, and passes all seven kit checks", async () => {
    const page = await openPage()
    expect(page.built).toEqual({ _tag: "Built" })

    await page.say("Show a table of squares to 4.")
    const views = viewsOf(await page.runtime.journal())
    expect(views.map((v) => [String(v.id), v.view._tag === "Table" ? v.view.title : ""])).toEqual([["squares", "Squares to 4"]])
    expect(page.statuses()).toContain("tool: show")
    const firstPrompts = page.heard.flatMap((t) => (t._tag === "Prompt" ? [t] : []))
    // Turn 1 matched `table-layout` automatically on "table" at the tail without loading `concise-bullets`'s body.
    expect(firstPrompts[0]?.messages.at(-1)?.text).toContain("## table-layout")
    expect(firstPrompts[0]?.messages.at(-1)?.text).not.toContain("## concise-bullets")

    await page.say("Load prompt part concise-bullets.")
    expect(page.replies().at(-1)).toBe("Loaded prompt part concise-bullets.")

    await page.say("What is 144 / 12?")
    expect(page.replies().at(-1)).toBe("The tool answered: calculator says 12.")
    expect(page.statuses()).toContain("tool: calculator")

    await page.say("How far is 5 km in miles?")
    expect(page.replies().at(-1)).toBe("5 km is 3.1 mi.")

    const board = page.heard.reduce((all, trace) => record(all, trace, 0), emptyBoard(page.runtime.conversation))
    const turn4 = viewOf(board, 4)
    expect(turn4.calls.map((c) => c.tools)).toEqual([
      BASE_OFFERED,
      WITH_CONVERT_OFFERED,
      WITH_CONVERT_OFFERED,
    ])
    expect(turn4.steps.find((s) => s.id === "stored-answer-1")?.code).toBe("modelAnswer(stream, session)")
    expect(turn4.steps.find((s) => s.id === "tools-1")?.code).toBe("callTool(toolkit, call, session)")

    const kit = Result.getOrThrow(await page.runtime.runKit("backend", SOURCES))
    expect(kit.map((c) => [c.id, c.passed])).toEqual([
      ["direct-answer", true],
      ["kleisli-outside-in", true],
      ["parallel-pair-order", true],
      ["view-orthogonality", true],
      ["progressive-prompts", true],
      ["step-cap-courtesy", true],
      ["multi-turn", true],
    ])
  }, 20_000)

  test("promise-backend experiment: swapping makeBackend to promiseForeignStepBackend runs skills, promptParts, .aroundTool and show views unchanged, switches Context step hints, and passes all seven kit checks", async () => {
    const swapped = applied("promise-backend")
    const page = await openPage(swapped)
    expect(page.built).toEqual({ _tag: "Built" })

    await page.say("How far is 5 km in miles?")
    expect(page.replies().at(-1)).toBe("5 km is 3.1 mi.")
    expect(page.statuses()).toContain("tool: loadSkill")
    expect(page.statuses()).toContain("tool: convert")

    await page.say("Load prompt part concise-bullets.")
    expect(page.replies().at(-1)).toBe("Loaded prompt part concise-bullets.")

    await page.say("Show a table of squares to 4.")
    const views = viewsOf(await page.runtime.journal())
    expect(views.map((v) => [String(v.id), v.view._tag === "Table" ? v.view.title : ""])).toEqual([["squares", "Squares to 4"]])

    const board = page.heard.reduce((all, trace) => record(all, trace, 0), emptyBoard(page.runtime.conversation))
    const turn1 = viewOf(board, 1)
    expect(turn1.steps.find((s) => s.id === "stored-answer-1")?.code).toBe("session.append(assistantMessage(…))")
    expect(turn1.steps.find((s) => s.id === "tools-1")?.code).toBe("toolkit.handle(call.name, call.params)")

    const kit = Result.getOrThrow(await page.runtime.runKit("backend", swapped))
    expect(kit.filter((c) => !c.passed)).toEqual([])
    expect(kit).toHaveLength(7)
  }, 20_000)

  test("durable-backend experiment: wrapping nativeStepBackend with durableReplayStepBackend + inMemoryStepCheckpoints runs multi-turn skills and views and passes all seven kit checks", async () => {
    const durable = applied("durable-backend")
    const page = await openPage(durable)
    expect(page.built).toEqual({ _tag: "Built" })

    await page.say("How far is 5 km in miles?")
    expect(page.replies().at(-1)).toBe("5 km is 3.1 mi.")

    await page.say("Show a table of squares to 4.")
    const views = viewsOf(await page.runtime.journal())
    expect(views.map((v) => [String(v.id), v.view._tag === "Table" ? v.view.title : ""])).toEqual([["squares", "Squares to 4"]])

    const kit = Result.getOrThrow(await page.runtime.runKit("backend", durable))
    expect(kit.filter((c) => !c.passed)).toEqual([])
    expect(kit).toHaveLength(7)
  }, 20_000)

  test("broken-backend experiment: out-of-order concurrent tool commit is caught by parallel-pair-order in Run kit", async () => {
    const broken = applied("broken-backend")
    const page = await openPage(broken)
    expect(page.built).toEqual({ _tag: "Built" })

    await page.say("What is 144 / 12?")
    expect(page.replies().at(-1)).toBe("The tool answered: calculator says 12.")

    const kit = Result.getOrThrow(await page.runtime.runKit("backend", broken))
    expect(kit.filter((c) => !c.passed).map((c) => c.id)).toEqual(["parallel-pair-order"])
  }, 20_000)

  test("controls on definition.ts: setting MAX_STEPS = 1 triggers stepCapNote courtesy summary, and every control and experiment finds its line", async () => {
    expect(Object.keys(portableAgents.experiments)).toEqual(["promise-backend", "durable-backend", "broken-backend"])
    for (const [id, experiment] of Object.entries(portableAgents.experiments)) {
      const source = SOURCES[experiment.file] ?? ""
      const next = experiment.apply(source)
      expect([id, Option.isSome(next) && next.value !== source]).toEqual([id, true])
    }

    const maxSteps = portableAgents.controls.maxSteps!
    expect(maxSteps.read(SOURCES.definition ?? "")).toEqual(Option.some(5))
    const cappedDef = Option.getOrThrow(maxSteps.write(SOURCES.definition ?? "", 1))
    expect(maxSteps.read(cappedDef)).toEqual(Option.some(1))

    const system = portableAgents.controls.system!
    expect(Option.flatMap(system.write(SOURCES.definition ?? "", "Be brief."), system.read)).toEqual(Option.some("Be brief."))

    const page = await openPage({ ...SOURCES, definition: cappedDef })
    expect(page.built).toEqual({ _tag: "Built" })
    await page.say("How far is 5 km in miles?")
    expect(page.replies().at(-1)).toBe("Loaded units.")
    const prompts = page.heard.flatMap((t) => (t._tag === "Prompt" ? [t] : []))
    expect(prompts).toHaveLength(2)
    expect(prompts[1]?.messages.at(-1)?.text).toContain("[Host note: Summarize what ran so far in one short sentence.]")
  }, 20_000)
})
