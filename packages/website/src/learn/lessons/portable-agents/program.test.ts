// Lesson 21's seven files, compiled with tsc and run against
// stepBackendConformance; its agent.ts derived from the base program, which
// still holds each piece replaced; zero-IO inspectAgent verification on
// definition.ts; durable crash-replay verification; and type-level checks that
// omitting `backendLive`, `flatMemory` or `chatOn(pane)` from `main` is rejected
// by TypeScript while `freerSkills` needs zero extra tool-handler layers.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Context, Effect, Layer, Match, Option, Predicate, Ref, Result, Schema, Stream } from "effect"
import { AiError, LanguageModel } from "effect/ai"
import type { Prompt, Response } from "effect/ai"
import { kernel } from "@xandreed/core"
import type { Sessions } from "@xandreed/core"
import {
  agent,
  AgentEngineError,
  defineTool,
  durableReplayStepBackend,
  DurableRunId,
  flatMemory,
  foreignStepBackend,
  inMemoryStepCheckpoints,
  inProcessJournal,
  interpretAgent,
  reactLoop,
  sessions,
  StepBackend,
  stepBackendConformance,
  StepCheckpointStore,
} from "@xandreed/sdk"
import type { AgentInspection, Memory, StepBackendObservedStep, StepBackendScriptStep } from "@xandreed/sdk"
import { BASE_AGENT, IMPORTS as BASE_IMPORTS } from "../base/agent.source.ts"
import { CHAT } from "../tools/chat.source.ts"
import { DEFAULT_MEMORY, memoryModuleOf } from "../tools/memory.source.ts"
import { DEFAULT_TOOLS, toolsModuleOf } from "../render/tools.source.ts"
import { DEFAULT_AGENT, IMPORTS, moduleOf, REPLACED, REPLACED_IMPORTS } from "./agent.source.ts"
import { brokenBackend, durableBackend, promiseBackend } from "./config-edit.ts"
import { DEFAULT_DEFINITION, definitionModuleOf } from "./definition.source.ts"
import { DEFAULT_ENGINE, engineModuleOf } from "./engine.source.ts"
import { DEFAULT_SKILLS, skillsModuleOf } from "./skills.source.ts"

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

const observedModel = (script: ReadonlyArray<StepBackendScriptStep>) => Effect.gen(function* () {
  const steps = yield* Ref.make<ReadonlyArray<StepBackendObservedStep>>([])
  const model = yield* LanguageModel.make({
    generateText: () => Effect.die("stream only"),
    streamText: (options) => Stream.unwrap(Ref.modify(steps, (seen) => {
      const idx = Math.min(seen.length, Math.max(0, script.length - 1))
      const entry = script[idx]
      const toolsCallable = options.toolChoice !== "none"
      const record: StepBackendObservedStep = {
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
        ...calls.map((c, i) => ({
          type: "tool-call" as const,
          id: `c-${seen.length + 1}-${i + 1}`,
          name: c.name,
          params: Predicate.isObject(c.params) ? c.params : {},
        })),
        { type: "finish", reason: calls.length > 0 ? "tool-calls" : "stop", usage: zeroUsage },
      ]
      const okStream: Stream.Stream<Response.StreamPartEncoded, AiError.AiError> = Stream.fromIterable(parts)
      return [okStream, [...seen, record]] as const
    })),
  })
  return { model: Layer.succeed(LanguageModel.LanguageModel, model), observed: Ref.get(steps) }
})

type BackendLayer = Layer.Layer<StepBackend, never, Sessions | Memory | LanguageModel.LanguageModel>
type MakeBackend = () => BackendLayer

const failedChecks = (makeBackend: MakeBackend) =>
  Effect.runPromise(
    Effect.forEach(
      stepBackendConformance({
        open: (script) => Effect.gen(function* () {
          const { model, observed } = yield* observedModel(script)
          const built = yield* Layer.build(
            makeBackend().pipe(
              Layer.provide(Layer.mergeAll(flatMemory, model)),
              Layer.provide(sessions()),
              Layer.provide(inProcessJournal()),
              Layer.provide(kernel()),
            ),
          )
          return { backend: Context.get(built, StepBackend), observed }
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
    expect(IMPORTS).toContain('import { backendLive } from "./engine.ts"')
    expect(DEFAULT_AGENT).toContain("yield* interpretAgent(assistant, {")
    expect(DEFAULT_AGENT).not.toMatch(/\bmodelAnswer\b|\bcallTool\b/)
  })

  test("definition.ts's inspectAgent(assistant) extracts static Tier 1 topology, skills, promptParts and interceptor metadata with zero IO", async () => {
    const stockAt = write("inspect")
    const { profile } = (await import(new URL("./definition.ts", stockAt).href)) as { profile: AgentInspection }
    expect(profile.name).toBe("assistant")
    expect(profile.topologyKind).toBe("react")
    expect(profile.maxSteps).toBe(5)
    expect(profile.usesSkills).toBe(true)
    expect(profile.baseTools).toEqual(["calculator", "remember", "recall", "show", "loadSkill"])
    expect(profile.interceptors.tool).toEqual(["status-banner"])
    expect(profile.promptParts.map((p) => [String(p.id), p.autoMatch])).toEqual([
      ["table-layout", true],
      ["concise-bullets", false],
    ])
  })

  test("starter nativeStepBackend, promiseForeignStepBackend and durableReplayStepBackend pass all seven stepBackendConformance checks, while broken-backend fails parallel-pair-order", async () => {
    const stockAt = write("stock")
    const { makeBackend: stockBackend } = (await import(new URL("./engine.ts", stockAt).href)) as { makeBackend: MakeBackend }
    expect(await failedChecks(stockBackend)).toEqual([])

    const promiseAt = write("promise", { engine: Option.getOrThrow(promiseBackend(DEFAULT_ENGINE)) })
    const { makeBackend: asyncBackend } = (await import(new URL("./engine.ts", promiseAt).href)) as { makeBackend: MakeBackend }
    expect(await failedChecks(asyncBackend)).toEqual([])

    const durableAt = write("durable", { engine: Option.getOrThrow(durableBackend(DEFAULT_ENGINE)) })
    const { makeBackend: replayBackend } = (await import(new URL("./engine.ts", durableAt).href)) as { makeBackend: MakeBackend }
    expect(await failedChecks(replayBackend)).toEqual([])

    const brokenAt = write("broken", { engine: Option.getOrThrow(brokenBackend(DEFAULT_ENGINE)) })
    const { makeBackend: buggyBackend } = (await import(new URL("./engine.ts", brokenAt).href)) as { makeBackend: MakeBackend }
    expect(await failedChecks(buggyBackend)).toEqual(["parallel-pair-order"])
  })

  test("durableReplayStepBackend + inMemoryStepCheckpoints replays committed Infer and ExecuteTools steps on crash recovery with zero duplicate calls", async () => {
    let toolRuns = 0
    let inferRuns = 0
    const deploy = defineTool("deploy", {
      description: "Mutate target.",
      parameters: Schema.Struct({ target: Schema.String }),
      success: Schema.String,
      execute: function* ({ target }) {
        toolRuns += 1
        return `ok:${target}#${toolRuns}`
      },
    })
    const spec = agent("deployer").init({ tools: [deploy], prompts: { system: "Deploy." } }).loop(reactLoop({ maxSteps: 4 }))
    const builtCp = await Effect.runPromise(Effect.scoped(Layer.build(inMemoryStepCheckpoints())))
    const sharedCheckpoints = Layer.succeed(StepCheckpointStore, Context.get(builtCp, StepCheckpointStore))
    const runId = DurableRunId.make("lesson21-crash-run")

    const crashedBackend = durableReplayStepBackend({ runId }).pipe(
      Layer.provide(
        Layer.merge(
          sharedCheckpoints,
          foreignStepBackend({
            generateStep: () =>
              Effect.gen(function* () {
                inferRuns += 1
                if (inferRuns === 1) {
                  return { text: "", toolCalls: [{ id: "c1", name: "deploy", params: { target: "eu" } }] }
                }
                return yield* Effect.fail(new AgentEngineError({ reason: "ModelFailed", message: "crashed at step 2" }))
              }),
          }),
        ),
      ),
    )

    const first = await Effect.runPromise(Effect.result(interpretAgent(spec, { message: "Deploy eu" }).pipe(Effect.provide(crashedBackend))))
    expect(Result.isFailure(first)).toBe(true)
    expect(toolRuns).toBe(1)

    let recoveryInferRuns = 0
    const recoveredBackend = durableReplayStepBackend({ runId }).pipe(
      Layer.provide(
        Layer.merge(
          sharedCheckpoints,
          foreignStepBackend({
            generateStep: () =>
              Effect.sync(() => {
                recoveryInferRuns += 1
                return { text: "Recovered cleanly." }
              }),
          }),
        ),
      ),
    )

    const second = await Effect.runPromise(interpretAgent(spec, { message: "Deploy eu" }).pipe(Effect.provide(recoveredBackend)))
    expect(second.text).toBe("Recovered cleanly.")
    expect(toolRuns).toBe(1)
    expect(recoveryInferRuns).toBe(1)
  })

  test("type-checks all seven files across nativeStepBackend, promiseForeignStepBackend, durableReplayStepBackend and broken-backend", () => {
    write("typed-stock")
    write("typed-promise", { engine: Option.getOrThrow(promiseBackend(DEFAULT_ENGINE)) })
    write("typed-durable", { engine: Option.getOrThrow(durableBackend(DEFAULT_ENGINE)) })
    write("typed-broken", { engine: Option.getOrThrow(brokenBackend(DEFAULT_ENGINE)) })
    const checked = runTsc([
      "./typed-stock/*.ts",
      "./typed-promise/*.ts",
      "./typed-durable/*.ts",
      "./typed-broken/*.ts",
    ])
    expect(`${checked.stdout.toString()}${checked.stderr.toString()}`).toBe("")
    expect(checked.exitCode).toBe(0)
  }, 120_000)

  test("type-level: dropping backendLive, flatMemory or chatOn(pane) from main is rejected by tsc naming the missing service", () => {
    write("missing-backend", {
      agent: DEFAULT_AGENT.replace(
        "  Effect.provide(backendLive), // Tier 3 step backend: swap engine.ts without changing definition.ts\n",
        "",
      ),
    })
    const noBackend = runTsc(["./missing-backend/*.ts"])
    expect(noBackend.exitCode).not.toBe(0)
    expect(`${noBackend.stdout.toString()}${noBackend.stderr.toString()}`).toContain("StepBackend")

    const withoutMemory = DEFAULT_AGENT.replace(
      "  Effect.provide(flatMemory), // what of the journal the model sees\n",
      "",
    )
    expect(withoutMemory).not.toBe(DEFAULT_AGENT)
    write("missing-memory", { agent: withoutMemory })
    const noMemory = runTsc(["./missing-memory/*.ts"])
    expect(noMemory.exitCode).not.toBe(0)
    expect(`${noMemory.stdout.toString()}${noMemory.stderr.toString()}`).toContain("Memory")

    write("missing-chat", {
      agent: DEFAULT_AGENT.replace(
        "  Effect.provide(chatOn(pane)), // the chat pane: your messages in, answers out\n",
        "",
      ),
    })
    const noChat = runTsc(["./missing-chat/*.ts"])
    expect(noChat.exitCode).not.toBe(0)
    expect(`${noChat.stdout.toString()}${noChat.stderr.toString()}`).toContain("Chat")
  }, 120_000)
})
