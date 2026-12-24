// Lesson 6's four files, compiled as written, type-checked, and run on the
// kernel with a scripted model: show stores a view in the turn its call runs
// in via ctx.emitView, the model's next prompt holds a few words and none of
// the cells, and invoking show.run directly outside a turn fails to compile
// because CurrentTurn is missing.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Deferred, Effect, Fiber, Option, Ref } from "effect"
import type { Layer } from "effect"
import type { LanguageModel } from "effect/ai"
import { scriptedModel } from "@xandreed/sdk"
import { CHAT } from "../tools/chat.source.ts"
import { DEFAULT_MEMORY, memoryModuleOf } from "../tools/memory.source.ts"
import { DEFAULT_TOOLS as BASE_TOOLS, TOOLS_IMPORTS as BASE_TOOLS_IMPORTS } from "../tools/tools.source.ts"
import { DEFAULT_AGENT, moduleOf } from "./agent.source.ts"
import { slowShow, tableAsResult } from "./config-edit.ts"
import { DEFAULT_TOOLS, REPLACED_TOOLS, REPLACED_TOOLS_IMPORTS, toolsModuleOf } from "./tools.source.ts"

const dir = new URL("./generated-program-check/", import.meta.url)
const tsconfig = new URL("./tsconfig.json", dir)

interface Shown {
  readonly pieces: ReadonlyArray<string>
  readonly replies: ReadonlyArray<string>
  readonly errors: ReadonlyArray<string>
  readonly status: ReadonlyArray<string>
}

const write = (name: string, agent: string = DEFAULT_AGENT, tools: string = DEFAULT_TOOLS) => {
  const at = new URL(`./${name}/`, dir)
  mkdirSync(at, { recursive: true })
  writeFileSync(new URL("./agent.ts", at), moduleOf(agent))
  writeFileSync(new URL("./chat.ts", at), CHAT)
  writeFileSync(new URL("./memory.ts", at), memoryModuleOf(DEFAULT_MEMORY))
  writeFileSync(new URL("./tools.ts", at), toolsModuleOf(tools))
  return new URL("./agent.ts", at)
}

type Pane = { readonly onSend: (send: (text: string) => void) => void; readonly appendToAnswer: (piece: string) => void; readonly finishAnswer: (text: string) => void; readonly showError: (error: unknown) => void; readonly showStatus: (text: string) => void }
type Run = (pane: Pane, model: Layer.Layer<LanguageModel.LanguageModel>) => Effect.Effect<void, unknown>

/**
 * Run `main` from the module at `file` with the scripted model, send `messages`, and stop once `answers` replies or
 * errors are shown. `onStatus` may send more, as a learner typing while the agent works.
 */
const runMain = (file: URL, messages: ReadonlyArray<string>, script: Parameters<typeof scriptedModel>[0], answers = messages.length, onStatus: (status: string, send: (text: string) => void) => void = () => {}) => Effect.gen(function* () {
  const { run } = (yield* Effect.promise(() => import(file.href))) as { run: Run }
  const { model, calls } = yield* scriptedModel(script)
  const shown = yield* Ref.make<Shown>({ pieces: [], replies: [], errors: [], status: [] })
  const done = yield* Deferred.make<void>()
  const sent = yield* Deferred.make<(text: string) => void>()
  let send: (text: string) => void = () => {}
  const note = (key: keyof Shown, text: string) => Effect.runSync(Ref.update(shown, (all) => ({ ...all, [key]: [...all[key], text] })))
  const settled = () => Effect.runSync(Effect.flatMap(Ref.get(shown), (all) => all.replies.length + all.errors.length >= answers ? Deferred.succeed(done, undefined) : Effect.void))
  const pane: Pane = {
    onSend: (given) => { send = given; Effect.runSync(Deferred.succeed(sent, given)) },
    appendToAnswer: (piece) => note("pieces", piece),
    finishAnswer: (text) => { note("replies", text); onStatus(`reply: ${text}`, send); settled() },
    showError: (error) => { note("errors", String(error)); settled() },
    showStatus: (text) => { note("status", text); onStatus(text, send) },
  }
  const program = yield* Effect.forkChild(run(pane, model))
  const given = yield* Deferred.await(sent)
  messages.forEach(given)
  yield* Deferred.await(done)
  yield* Fiber.interrupt(program)
  return { shown: yield* Ref.get(shown), calls: yield* calls }
}).pipe(Effect.scoped, Effect.timeout("10 seconds"))

afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

const squares = { id: "squares", table: "squares", n: 3 }
const script = [
  { _tag: "Calls" as const, pieces: [], calls: [{ name: "show", params: squares }] },
  { _tag: "Answers" as const, pieces: ["There it is."] },
]

describe("lesson 6's displayed program", () => {
  test("lesson 2's tools.ts still holds every piece this lesson replaces in it", () => {
    for (const [from] of REPLACED_TOOLS) expect({ from, held: BASE_TOOLS.split(from).length - 1 }).toEqual({ from, held: 1 })
    for (const [from] of REPLACED_TOOLS_IMPORTS) expect({ from, held: BASE_TOOLS_IMPORTS.split(from).length - 1 }).toEqual({ from, held: 1 })
    expect(DEFAULT_TOOLS).toContain('export const show = defineTool("show", {')
    expect(DEFAULT_TOOLS).toContain("export const tools = [calculator, remember, recall, show]")
  })

  test("show stores the view it worked out in the turn its call runs in, and no message the model reads holds the table", async () => {
    const result = await Effect.runPromise(runMain(write("shows"), ["Show me squares."], script))
    expect(result.shown.replies).toEqual(["There it is."])
    expect(result.calls[1]?.slice(-2)).toEqual([
      { role: "assistant", text: `show(${JSON.stringify(squares)})` },
      { role: "tool", text: "→ \"shown as squares\"" },
    ])
    expect(result.calls[1]?.some((message) => message.text.includes("n²"))).toBe(false)
  })

  test("the wrong way, the table returned as the result, puts the cells in the model's next prompt", async () => {
    const result = await Effect.runPromise(runMain(write("as-result", DEFAULT_AGENT, Option.getOrThrow(tableAsResult(DEFAULT_TOOLS))), ["Show me squares."], script))
    expect(result.calls[1]?.at(-1)?.text).toContain("n | n²")
  })

  test("type-level: invoking show.run directly outside a turn does not compile because CurrentTurn is missing; interpretAgent with nativeStepBackend compiles", () => {
    const runnable = "\nexport const runnable: (pane: ChatPane, model: Layer.Layer<LanguageModel.LanguageModel>) => Effect.Effect<unknown, unknown, never> = run\n"
    const directAgent = DEFAULT_AGENT.replace(
      "    const waiting = yield* chat.drain",
      '    yield* show.run({ id: ViewId.make("squares"), table: "squares", n: 3 }, "call-1")\n    const waiting = yield* chat.drain',
    )
    expect(directAgent).not.toBe(DEFAULT_AGENT)
    const directModule = moduleOf(directAgent)
      .replace('import { tools } from "./tools.ts"', 'import { show, tools } from "./tools.ts"\nimport { ViewId } from "@xandreed/sdk"')
    const at = new URL("./refused/", dir)
    for (const [name, content] of [
      ["with-turn", `${moduleOf(DEFAULT_AGENT)}${runnable}`],
      ["no-turn", `${directModule}${runnable}`],
    ] as const) {
      const folder = new URL(`./${name}/`, at)
      mkdirSync(folder, { recursive: true })
      writeFileSync(new URL("./agent.ts", folder), content)
      writeFileSync(new URL("./chat.ts", folder), CHAT)
      writeFileSync(new URL("./memory.ts", folder), memoryModuleOf(DEFAULT_MEMORY))
      writeFileSync(new URL("./tools.ts", folder), toolsModuleOf(DEFAULT_TOOLS))
    }
    const config = new URL("./tsconfig.json", at)
    writeFileSync(config, JSON.stringify({ extends: "../../../../../../tsconfig.learn.json", include: ["./*/*.ts"], exclude: [] }))
    const checked = Bun.spawnSync(["bunx", "tsc", "-p", fileURLToPath(config)], { cwd: fileURLToPath(new URL("../../../../", import.meta.url)) })
    const said = `${checked.stdout.toString()}${checked.stderr.toString()}`
    const errors = said.split("\n").filter((line) => line.includes("error TS"))
    rmSync(at, { recursive: true, force: true })
    // Only the folder that called show.run directly fails, naming CurrentTurn.
    expect(errors.length).toBeGreaterThanOrEqual(1)
    expect(errors.every((line) => line.includes("refused/no-turn/agent.ts"))).toBe(true)
    expect(said).toContain("CurrentTurn")
    expect(checked.exitCode).not.toBe(0)
  }, 120_000)

  test("type-checks as TypeScript, all four files and both experiments", () => {
    write("typed")
    write("typed-slow", DEFAULT_AGENT, Option.getOrThrow(slowShow(DEFAULT_TOOLS)))
    write("typed-as-result", DEFAULT_AGENT, Option.getOrThrow(tableAsResult(DEFAULT_TOOLS)))
    writeFileSync(tsconfig, JSON.stringify({ extends: "../../../../../tsconfig.learn.json", include: ["./*/*.ts"], exclude: [] }))
    const checked = Bun.spawnSync(["bunx", "tsc", "-p", fileURLToPath(tsconfig)], { cwd: fileURLToPath(new URL("../../../../", import.meta.url)) })
    expect(`${checked.stdout.toString()}${checked.stderr.toString()}`).toBe("")
    expect(checked.exitCode).toBe(0)
  }, 120_000)
})
