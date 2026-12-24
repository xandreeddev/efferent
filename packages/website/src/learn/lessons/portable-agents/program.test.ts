// Lesson 21's seven files, compiled with tsc and run against
// agentEngineConformance; its agent.ts derived from the base program, which
// still holds each piece replaced; and type-level checks that omitting
// `engineLive` or `unitsLive` from `main` is rejected by TypeScript.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Context, Effect, Layer, Match, Option, Ref, Stream } from "effect"
import { AiError, LanguageModel } from "effect/ai"
import type { Prompt, Response } from "effect/ai"
import { kernel } from "@xandreed/core"
import type { Sessions } from "@xandreed/core"
import { AgentEngine, agentEngineConformance, flatMemory, inProcessJournal, sessions } from "@xandreed/sdk"
import type { EngineObservedStep, EngineScriptStep, LoopOptions, Memory } from "@xandreed/sdk"
import { BASE_AGENT, IMPORTS as BASE_IMPORTS } from "../base/agent.source.ts"
import { CHAT } from "../tools/chat.source.ts"
import { DEFAULT_MEMORY, memoryModuleOf } from "../tools/memory.source.ts"
import { DEFAULT_TOOLS, toolsModuleOf } from "../render/tools.source.ts"
import { DEFAULT_SKILLS, skillsModuleOf } from "../skills/skills.source.ts"
import { DEFAULT_AGENT, IMPORTS, moduleOf, REPLACED, REPLACED_IMPORTS } from "./agent.source.ts"
import { dropAround, promiseEngine } from "./config-edit.ts"
import { DEFAULT_DEFINITION, definitionModuleOf } from "./definition.source.ts"
import { DEFAULT_ENGINE, engineModuleOf } from "./engine.source.ts"

const dir = new URL("./generated-program-check/", import.meta.url)
const tsconfig = new URL("./tsconfig.json", dir)

const write = (name: string, options: { readonly agent?: string; readonly engine?: string; readonly definition?: string } = {}) => {
  const at = new URL(`./${name}/`, dir)
  mkdirSync(at, { recursive: true })
  writeFileSync(new URL("./agent.ts", at), moduleOf(options.agent ?? DEFAULT_AGENT))
  writeFileSync(new URL("./definition.ts", at), definitionModuleOf(options.definition ?? DEFAULT_DEFINITION))
  writeFileSync(new URL("./engine.ts", at), engineModuleOf(options.engine ?? DEFAULT_ENGINE))
  writeFileSync(new URL("./skills.ts", at), skillsModuleOf(DEFAULT_SKILLS))
  writeFileSync(new URL("./tools.ts", at), toolsModuleOf(DEFAULT_TOOLS))
  writeFileSync(new URL("./memory.ts", at), memoryModuleOf(DEFAULT_MEMORY))
  writeFileSync(new URL("./chat.ts", at), CHAT)
  return at
}

const zeroUsage = {
  inputTokens: { total: 10, uncached: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 4, text: 4, reasoning: 0 },
}

const partText = (part: Prompt.Part): string =>
  Match.value(part).pipe(
    Match.discriminators("type")({
      text: ({ text }) => text,
      "tool-call": ({ name, params }) => `${name}(${JSON.stringify(params)})`,
      "tool-result": ({ isFailure, result }) => `→ ${isFailure ? "failed: " : ""}${JSON.stringify(result)}`,
    }),
    Match.orElse(() => ""),
  )

const promptTextOf = (prompt: Prompt.Prompt): string =>
  prompt.content
    .map((msg) => `${msg.role}: ${typeof msg.content === "string" ? msg.content : msg.content.map(partText).join("")}`)
    .join("\n")

const observedModel = (script: ReadonlyArray<EngineScriptStep>) => Effect.gen(function* () {
  const steps = yield* Ref.make<ReadonlyArray<EngineObservedStep>>([])
  const model = yield* LanguageModel.make({
    generateText: () => Effect.die("stream only"),
    streamText: (options) => Stream.unwrap(Ref.modify(steps, (seen) => {
      const idx = Math.min(seen.length, Math.max(0, script.length - 1))
      const entry = script[idx]
      const toolsCallable = options.toolChoice !== "none"
      const record: EngineObservedStep = {
        offeredTools: options.tools.map((t) => t.name),
        promptText: promptTextOf(options.prompt),
        toolsCallable,
      }
      if (entry === undefined) {
        const failStream: Stream.Stream<Response.StreamPartEncoded, AiError.AiError> = Stream.fail(
          AiError.make({ module: "KitModel", method: "streamText", reason: new AiError.UnknownError({ description: "empty script" }) }),
        )
        return [failStream, [...seen, record]] as const
      }
      const calls = toolsCallable ? (entry.calls ?? []) : []
      const parts: ReadonlyArray<Response.StreamPartEncoded> = [
        { type: "text-start", id: `t-${seen.length}` },
        ...(entry.pieces ?? []).map((delta) => ({ type: "text-delta" as const, id: `t-${seen.length}`, delta })),
        { type: "text-end", id: `t-${seen.length}` },
        ...calls.map((c, i) => ({ type: "tool-call" as const, id: `c-${seen.length + 1}-${i + 1}`, name: c.name, params: c.params })),
        { type: "finish", reason: calls.length > 0 ? "tool-calls" : "stop", usage: zeroUsage },
      ]
      const okStream: Stream.Stream<Response.StreamPartEncoded, AiError.AiError> = Stream.fromIterable(parts)
      return [okStream, [...seen, record]] as const
    })),
  })
  return { model: Layer.succeed(LanguageModel.LanguageModel, model), observed: Ref.get(steps) }
})

type EngineLayer = Layer.Layer<AgentEngine, never, Sessions | Memory | LanguageModel.LanguageModel>
type MakeLoop = (options?: LoopOptions) => EngineLayer

const failedChecks = (makeLoop: MakeLoop) =>
  Effect.runPromise(
    Effect.forEach(
      agentEngineConformance({
        open: (script, kitLoopOptions) => Effect.gen(function* () {
          const { model, observed } = yield* observedModel(script)
          const built = yield* Layer.build(
            makeLoop(kitLoopOptions).pipe(
              Layer.provide(Layer.mergeAll(flatMemory, model)),
              Layer.provide(sessions()),
              Layer.provide(inProcessJournal()),
              Layer.provide(kernel()),
            ),
          )
          return { engine: Context.get(built, AgentEngine), observed }
        }),
      }),
      (check) => Effect.match(check.run, { onFailure: () => [check.id], onSuccess: () => [] }),
      { concurrency: 1 },
    ).pipe(Effect.map((ids) => ids.flat())),
  )

const runTsc = (include: ReadonlyArray<string>) => {
  writeFileSync(tsconfig, JSON.stringify({ extends: "../../../../../tsconfig.learn.json", include, exclude: [] }))
  return Bun.spawnSync(["bunx", "tsc", "-p", fileURLToPath(tsconfig)], {
    cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
  })
}

afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

describe("lesson 21's displayed program", () => {
  test("the base program still holds every piece this lesson replaces in it", () => {
    for (const [from] of REPLACED) expect({ from, held: BASE_AGENT.split(from).length - 1 }).toEqual({ from, held: 1 })
    for (const [from] of REPLACED_IMPORTS) expect({ from, held: BASE_IMPORTS.split(from).length - 1 }).toEqual({ from, held: 1 })
    expect(IMPORTS).toContain('import { assistant } from "./definition.ts"')
    expect(IMPORTS).toContain('import { engineLive } from "./engine.ts"')
    expect(DEFAULT_AGENT).toContain("yield* engine.run(assistant, {")
    expect(DEFAULT_AGENT).not.toMatch(/\bmodelAnswer\b|\bcallTool\b/)
  })

  test("both starter kernelEngine and the async Promise-loop module pass all eight agentEngineConformance checks, while drop-around fails tool-loop", async () => {
    const stockAt = write("stock")
    const { makeLoop: stockLoop } = (await import(new URL("./engine.ts", stockAt).href)) as { makeLoop: MakeLoop }
    expect(await failedChecks(stockLoop)).toEqual([])

    const promiseAt = write("promise", { engine: Option.getOrThrow(promiseEngine(DEFAULT_ENGINE)) })
    const { makeLoop: asyncLoop } = (await import(new URL("./engine.ts", promiseAt).href)) as { makeLoop: MakeLoop }
    expect(await failedChecks(asyncLoop)).toEqual([])

    const brokenAt = write("broken", { engine: Option.getOrThrow(dropAround(DEFAULT_ENGINE)) })
    const { makeLoop: brokenLoop } = (await import(new URL("./engine.ts", brokenAt).href)) as { makeLoop: MakeLoop }
    expect(await failedChecks(brokenLoop)).toEqual(["tool-loop"])
  })

  test("type-checks all seven files for both starter kernelEngine and the async Promise-loop module", () => {
    write("typed-stock")
    write("typed-promise", { engine: Option.getOrThrow(promiseEngine(DEFAULT_ENGINE)) })
    const checked = runTsc(["./typed-stock/*.ts", "./typed-promise/*.ts"])
    expect(`${checked.stdout.toString()}${checked.stderr.toString()}`).toBe("")
    expect(checked.exitCode).toBe(0)
  }, 120_000)

  test("type-level: dropping engineLive or unitsLive from main is rejected by tsc naming the missing service", () => {
    write("missing-engine", {
      agent: DEFAULT_AGENT.replace("  Effect.provide(engineLive), // the loop module: swap engine.ts without changing definition.ts\n", ""),
    })
    const noEngine = runTsc(["./missing-engine/*.ts"])
    expect(noEngine.exitCode).not.toBe(0)
    expect(`${noEngine.stdout.toString()}${noEngine.stderr.toString()}`).toContain("AgentEngine")

    write("missing-units", {
      agent: DEFAULT_AGENT.replace("  Effect.provide(unitsLive), // what the units skill's tool does, loaded or not\n", ""),
    })
    const noUnits = runTsc(["./missing-units/*.ts"])
    expect(noUnits.exitCode).not.toBe(0)
    expect(`${noUnits.stdout.toString()}${noUnits.stderr.toString()}`).toContain("convert")
  }, 120_000)
})
