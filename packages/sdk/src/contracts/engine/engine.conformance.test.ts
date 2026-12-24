import { describe, expect, test } from "bun:test"
import { Array as Arr, Context, Effect, Layer, Match, Option, Order, Ref, Stream } from "effect"
import { AiError, LanguageModel, Toolkit } from "effect/ai"
import type { Prompt, Response, Tool } from "effect/ai"
import { kernel, SessionId } from "@xandreed/core"
import type { StoredEvent } from "@xandreed/core"
import {
  AgentEngine,
  AgentEngineError,
  agentEngineConformance,
  Approval,
  autoApprove,
  bridgeAgent,
  composeSystemPrompt,
  defineAgent,
  definePromptPart,
  defineSkill,
  fileHandlers,
  FilePath,
  Files,
  fileTools,
  flatMemory,
  inMemoryFiles,
  inProcessJournal,
  kernelEngine,
  promiseToolsOf,
  promptParts,
  sessions,
  skills,
  stepCapNoteText,
} from "../../index.js"
import type {
  AgentDefinition,
  AgentEngineSubject,
  AgentRunInput,
  AgentRunResult,
  EngineObservedStep,
  EngineScriptStep,
  LoopOptions,
  OwnAgentTools,
} from "../../index.js"

const zeroUsage = { inputTokens: { total: 10, uncached: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 4, text: 4, reasoning: 0 } }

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

/** Build an observed `LanguageModel` from `script` so `kernelEngine` can be checked with `agentEngineConformance`. */
const observedModel = (script: ReadonlyArray<EngineScriptStep>) => Effect.gen(function* () {
  const steps = yield* Ref.make<ReadonlyArray<EngineObservedStep>>([])
  const model = yield* LanguageModel.make({
    generateText: () => Effect.die("stream only"),
    streamText: (options) => Stream.unwrap(Ref.modify(steps, (seen) => {
      const idx = Math.min(seen.length, Math.max(0, script.length - 1))
      const entry = script[idx]
      const offeredTools = options.tools.map((t) => t.name)
      const toolsCallable = options.toolChoice !== "none"
      const record: EngineObservedStep = {
        offeredTools,
        promptText: promptTextOf(options.prompt),
        toolsCallable,
      }
      if (entry === undefined) {
        const failStream: Stream.Stream<Response.StreamPartEncoded, AiError.AiError> = Stream.fail(
          AiError.make({ module: "TestModel", method: "streamText", reason: new AiError.UnknownError({ description: "empty script" }) }),
        )
        return [failStream, [...seen, record]] as const
      }
      const pieces = entry.pieces ?? []
      const calls = toolsCallable ? (entry.calls ?? []) : []
      const parts: ReadonlyArray<Response.StreamPartEncoded> = [
        { type: "text-start", id: `t-${seen.length}` },
        ...pieces.map((delta) => ({ type: "text-delta" as const, id: `t-${seen.length}`, delta })),
        { type: "text-end", id: `t-${seen.length}` },
        ...calls.map((c, i) => ({ type: "tool-call" as const, id: `call-${seen.length + 1}-${i + 1}`, name: c.name, params: c.params })),
        { type: "finish", reason: calls.length > 0 ? "tool-calls" : "stop", usage: zeroUsage },
      ]
      const okStream: Stream.Stream<Response.StreamPartEncoded, AiError.AiError> = Stream.fromIterable(parts)
      return [okStream, [...seen, record]] as const
    })),
  })
  return { model: Layer.succeed(LanguageModel.LanguageModel, model), observed: Ref.get(steps) }
})

const kernelSubject: AgentEngineSubject = {
  open: (script, loopOptions) => Effect.gen(function* () {
    const { model, observed } = yield* observedModel(script)
    const stack = kernelEngine(loopOptions).pipe(
      Layer.provide(Layer.mergeAll(flatMemory, model)),
      Layer.provide(sessions()),
      Layer.provide(inProcessJournal()),
      Layer.provide(kernel()),
    )
    const built = yield* Layer.build(stack)
    return { engine: Context.get(built, AgentEngine), observed }
  }),
}

/**
 * A second, completely independent foreign Promise/JSON-Schema loop module (simulating Vercel AI SDK / LangGraph /
 * OpenAI Agents SDK): uses ZERO Effect AI `LanguageModel`, `Sessions`, `Memory`, `modelAnswer` or `callTool`. Instead,
 * it configures `LoopOptions` (`system`, `promptParts`, `maxSteps`, `stepCapNote`) on a plain `async` JavaScript loop
 * over `bridgeAgent` + `promiseToolsOf`!
 */
const foreignPromiseSubject: AgentEngineSubject = {
  open: (script, loopOptions = {}) => Effect.gen(function* () {
    const steps = yield* Ref.make<ReadonlyArray<EngineObservedStep>>([])
    const histories = new Map<string, ReadonlyArray<StoredEvent>>()
    let sessionCounter = 0

    const engine = AgentEngine.of({
      run: <Tools extends Record<string, Tool.Any>>(
        agent: AgentDefinition<Tools> & OwnAgentTools<Tools>,
        input: AgentRunInput<Tools>,
      ) => Effect.gen(function* () {
        sessionCounter += 1
        const sessionId = input.session ?? SessionId.make(`foreign-session-${sessionCounter}`)
        const initial = histories.get(sessionId) ?? []
        const bridged = yield* bridgeAgent(agent, {
          ...loopOptions,
          initial,
          ...(input.around === undefined ? {} : { around: input.around }),
        })
        const promiseBridge = yield* promiseToolsOf(bridged)
        const services = yield* Effect.context<never>()
        const runEffect = Effect.runPromiseWith(services)

        const result = yield* Effect.tryPromise({
          try: async (): Promise<AgentRunResult> => {
            await promiseBridge.appendUser(input.message)
            const transcript: Array<string> = [
              ...(promiseBridge.systemPrompt === undefined ? [] : [`system: ${promiseBridge.systemPrompt}`]),
              ...initial.flatMap((ev) =>
                Option.match(Option.fromNullishOr(ev.message), {
                  onNone: () => [],
                  onSome: (msg) =>
                    Match.valueTags(msg, {
                      User: ({ text }) => [`user: ${text}`],
                      Assistant: ({ text }) => [`assistant: ${text}`],
                      ToolResult: () => [],
                    }),
                })),
              `user: ${input.message}`,
            ]
            let totalToolCalls = 0
            let lastText = ""

            const callForeignModel = async (toolsCallable: boolean, extraNote?: string) => {
              const tools = await promiseBridge.tools()
              const tail = await promiseBridge.tailNote()
              const tailLines = [tail, extraNote].filter((s): s is string => s !== undefined && s.length > 0)
              const promptLines = tailLines.length === 0 ? transcript : [...transcript, `user: ${tailLines.join("\n\n")}`]
              const idx = await runEffect(Ref.modify(steps, (seen) => {
                const currentIdx = Math.min(seen.length, Math.max(0, script.length - 1))
                const entry: EngineObservedStep = {
                  offeredTools: tools.map((t) => t.name),
                  promptText: promptLines.join("\n"),
                  toolsCallable,
                }
                return [currentIdx, [...seen, entry]] as const
              }))
              const planned = script[idx] ?? { pieces: [] }
              for (const piece of planned.pieces ?? []) {
                if (input.onText !== undefined) {
                  await runEffect(input.onText(piece))
                }
              }
              return {
                text: (planned.pieces ?? []).join(""),
                calls: toolsCallable ? (planned.calls ?? []) : [],
                tools,
              }
            }

            for (let step = 1; step <= promiseBridge.maxSteps; step += 1) {
              const reply = await callForeignModel(true)
              if (reply.text.length > 0 || step === 1) lastText = reply.text
              const modelCalls = reply.calls.map((c, i) => ({ id: `fcall-${step}-${i + 1}`, name: c.name, params: c.params }))
              await promiseBridge.appendAssistant(reply.text, modelCalls)
              if (modelCalls.length === 0) {
                const done = await promiseBridge.finish({
                  outcome: "completed",
                  text: reply.text,
                  steps: step,
                  toolCalls: totalToolCalls,
                  session: Option.some(sessionId),
                })
                histories.set(sessionId, done.records)
                return done
              }
              for (const call of modelCalls) {
                totalToolCalls += 1
                const found = reply.tools.find((t) => t.name === call.name)
                if (found !== undefined) {
                  const exec = await found.execute(call.params, { toolCallId: call.id })
                  transcript.push(`tool(${call.name}): ${exec.isFailure ? "failed: " : ""}${JSON.stringify(exec.result)}`)
                }
              }
            }

            let finalSteps = promiseBridge.maxSteps
            if (Option.isSome(promiseBridge.stepCapNote)) {
              const closing = await callForeignModel(false, stepCapNoteText(promiseBridge.stepCapNote.value))
              finalSteps += 1
              if (closing.text.trim().length > 0) lastText = closing.text
              await promiseBridge.appendAssistant(closing.text, [])
            }
            const capped = await promiseBridge.finish({
              outcome: "step-cap",
              text: lastText,
              steps: finalSteps,
              toolCalls: totalToolCalls,
              session: Option.some(sessionId),
            })
            histories.set(sessionId, capped.records)
            return capped
          },
          catch: (cause) => new AgentEngineError({ reason: "ExecutionFailed", message: "foreign engine failed", cause }),
        })

        return result
      }),
    })

    return { engine, observed: Ref.get(steps) }
  }),
}

const failedChecks = (subject: AgentEngineSubject) =>
  Effect.runPromise(
    Effect.forEach(
      agentEngineConformance(subject),
      (check) => Effect.result(check.run).pipe(
        Effect.map((res) => res._tag === "Failure" ? [res.failure.check === check.id ? check.id : `${check.id} as ${res.failure.check}`] : []),
      ),
      { concurrency: 1 },
    ),
  ).then((all) => Arr.sort(all.flat(), Order.String))

/** Build a careless loop wrapper around `kernelSubject` to prove each conformance check rejects broken behavior. */
const careless = (
  mutate: (base: AgentEngine["Service"], loopOptions?: LoopOptions) => AgentEngine["Service"],
  mutateOptions?: (options: LoopOptions | undefined) => LoopOptions | undefined,
): AgentEngineSubject => ({
  open: (script, loopOptions) =>
    Effect.map(
      kernelSubject.open(script, mutateOptions === undefined ? loopOptions : mutateOptions(loopOptions)),
      ({ engine, observed }) => ({
        engine: mutate(engine, loopOptions),
        observed,
      }),
    ),
})

describe("agentEngineConformance and configurable loop modules (ADR 0053)", () => {
  test("lists the eight checks in documented order", () => {
    expect(agentEngineConformance(kernelSubject).map((c) => c.id)).toEqual([
      "direct-answer",
      "tool-loop",
      "tool-failure-recovers",
      "current-turn",
      "progressive-skills",
      "progressive-prompts",
      "step-cap",
      "multi-turn",
    ])
  })

  test("kernelEngine(options) passes all eight checks", async () => {
    expect(await failedChecks(kernelSubject)).toEqual([])
  })

  test("an independent foreign Promise/JSON-Schema loop over bridgeAgent and promiseToolsOf passes all eight checks", async () => {
    expect(await failedChecks(foreignPromiseSubject)).toEqual([])
  })

  test("careless loop modules fail the specific checks whose invariants they break", async () => {
    // Drops onText streaming callbacks.
    const noStreaming = careless((base) => AgentEngine.of({
      run: (agent, input) => {
        const { onText: _dropped, ...withoutOnText } = input
        return base.run(agent, withoutOnText)
      },
    }))
    expect(await failedChecks(noStreaming)).toEqual(["direct-answer"])

    // Drops loopOptions.system when configuring the loop module.
    const noSystem = careless(
      (base) => base,
      (opts) => (opts === undefined ? undefined : { ...opts, system: "" }),
    )
    expect(await failedChecks(noSystem)).toEqual(["direct-answer", "progressive-skills"])

    // Drops loopOptions.promptParts when configuring the loop module.
    const noPromptParts = careless(
      (base) => base,
      (opts) => {
        if (opts === undefined) return undefined
        const { promptParts: _dropped, ...rest } = opts
        return rest
      },
    )
    expect(await failedChecks(noPromptParts)).toEqual(["progressive-prompts"])

    // Drops aroundTools wrapper.
    const noAround = careless((base) => AgentEngine.of({
      run: (agent, input) => {
        const { around: _dropped, ...withoutAround } = input
        return base.run(agent, withoutAround)
      },
    }))
    expect(await failedChecks(noAround)).toEqual(["tool-loop"])

    // Drops folded views from the result.
    const noViews = careless((base) => AgentEngine.of({
      run: (agent, input) => Effect.map(base.run(agent, input), (res) => ({ ...res, views: [] })),
    }))
    expect(await failedChecks(noViews)).toEqual(["current-turn"])

    // Ignores stepCapNote and reports completed at cap.
    const badCap = careless(
      (base) => AgentEngine.of({
        run: (agent, input) => Effect.map(base.run(agent, input), (res) => ({ ...res, outcome: "completed" as const })),
      }),
      (opts) => (opts === undefined ? undefined : { ...opts, stepCapNote: "" }),
    )
    expect(await failedChecks(badCap)).toEqual(["step-cap"])

    // Ignores input.session so every turn opens a brand-new conversation.
    const statelessPretendingStateful = careless((base) => AgentEngine.of({
      run: (agent, input) => {
        const { session: _dropped, ...withoutSession } = input
        return base.run(agent, withoutSession)
      },
    }))
    expect(await failedChecks(statelessPretendingStateful)).toEqual(["multi-turn"])
  })

  test("composeSystemPrompt combines loop system text, skill catalogue, and prompt-part catalogue without duplication", () => {
    expect(composeSystemPrompt({})).toEqual(Option.none())
    expect(composeSystemPrompt({ system: "   " })).toEqual(Option.none())
    const sampleSkill = defineSkill({
      id: "math",
      summary: "Run math helpers.",
      instructions: "Use math.",
      tools: Toolkit.empty,
    })
    const agent = defineAgent({ skills: skills(Toolkit.empty, sampleSkill) })
    const parts = promptParts(
      definePromptPart({
        id: "style",
        summary: "Formatting rules.",
        instructions: "Use bullets.",
      }),
    )
    const composed = Option.getOrThrow(
      composeSystemPrompt({
        system: "Be concise.",
        skillCatalogue: agent.catalogue,
        promptCatalogue: Option.some(parts.catalogue),
      }),
    )
    expect(composed).toContain("Be concise.")
    expect(composed).toContain("Run math helpers.")
    expect(composed).toContain("- style: Formatting rules.")
    expect(
      Option.getOrThrow(
        composeSystemPrompt({
          system: composed,
          skillCatalogue: agent.catalogue,
          promptCatalogue: Option.some(parts.catalogue),
        }),
      ),
    ).toBe(composed)
  })

  test("the exact same capability-only AgentDefinition runs unchanged across configured kernelEngine and foreign Promise loops with hybrid promptParts", async () => {
    const notesSkill = defineSkill({
      id: "workspace-notes",
      summary: "Read and write markdown notes in the workspace.",
      instructions: "Write requested summaries to notes/summary.md using writeFile.",
      tools: fileTools,
    })
    const skillSet = skills(Toolkit.empty, notesSkill)
    const portableAgent = defineAgent({
      name: "notes-assistant",
      skills: skillSet,
    })
    const loopConfig: LoopOptions = {
      system: "Help the user organize workspace notes.",
      promptParts: promptParts(
        definePromptPart({
          id: "markdown-style",
          summary: "Markdown heading rules for summary notes.",
          instructions: "Start summary notes with an H1 heading.",
          match: ({ request }) => /\bsummary\b/i.test(request),
        }),
      ),
      maxSteps: 4,
    }

    const script: ReadonlyArray<EngineScriptStep> = [
      { calls: [{ name: "loadSkill", params: { skill: "workspace-notes" } }] },
      { calls: [{ name: "writeFile", params: { path: "notes/summary.md", text: "# Portable\nSame agent, swapped loop." } }] },
      { pieces: ["Saved notes/summary.md."] },
    ]

    const runWithSubject = (subject: AgentEngineSubject) =>
      Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const { engine, observed } = yield* subject.open(script, loopConfig)
        const workspace = inMemoryFiles({ "README.md": "hello" })
        const approvalPolicy = autoApprove(() => true)(
          Layer.succeed(Approval, Approval.of({ ask: () => Effect.succeed({ _tag: "Refused" as const }) })),
        )
        const handlers = Layer.mergeAll(fileHandlers, skillSet.handlers, approvalPolicy).pipe(Layer.provideMerge(workspace))
        return yield* Effect.gen(function* () {
          const result = yield* engine.run(portableAgent, { message: "Save the summary note." })
          const written = yield* (yield* Files).read(FilePath.make("notes/summary.md"))
          return { result, written, steps: yield* observed }
        }).pipe(Effect.provide(handlers))
      })))

    const kernelRun = await runWithSubject(kernelSubject)
    const foreignRun = await runWithSubject(foreignPromiseSubject)

    expect(kernelRun.result.outcome).toBe("completed")
    expect(foreignRun.result.outcome).toBe("completed")
    expect(kernelRun.result.text).toBe("Saved notes/summary.md.")
    expect(foreignRun.result.text).toBe("Saved notes/summary.md.")
    expect(kernelRun.written).toBe("# Portable\nSame agent, swapped loop.")
    expect(foreignRun.written).toBe("# Portable\nSame agent, swapped loop.")
    expect(kernelRun.steps[0]?.promptText).toContain("Start summary notes with an H1 heading.")
    expect(foreignRun.steps[0]?.promptText).toContain("Start summary notes with an H1 heading.")
  })
})
