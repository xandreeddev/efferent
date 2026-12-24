import { describe, expect, test } from "bun:test"
import { Array as Arr, Context, Effect, Layer, Match, Option, Order, Ref, Schema } from "effect"
import { Tool, Toolkit } from "effect/ai"
import { kernel, ModelSpend, modelSpendMemory, Sessions } from "@xandreed/core"
import {
  AgentEngine,
  agentEngineConformance,
  defineAgent,
  definePromptPart,
  defineSkill,
  flatMemory,
  foreignTurnEngine,
  inProcessJournal,
  inspectPlan,
  kernelEngine,
  planAll,
  planAround,
  planChain,
  planIsolated,
  planMap,
  planPipe,
  planPure,
  planSequence,
  planTurn,
  planWithBudget,
  planZip,
  promiseStepEngine,
  promptParts,
  runPlan,
  scriptedModel,
  sessions,
  skills,
} from "../../index.js"
import type {
  AgentEngineSubject,
  EngineObservedStep,
  EngineScriptStep,
  LoopOptions,
} from "../../index.js"

const Double = Tool.make("double", {
  description: "Double n.",
  parameters: Schema.Struct({ n: Schema.Number }),
  success: Schema.Number,
})

const Verify = Tool.make("verify", {
  description: "Verify an answer.",
  parameters: Schema.Struct({ value: Schema.Number }),
  success: Schema.Boolean,
})

/**
 * Build a complete `AgentEngineSubject` from `promiseStepEngine` in ~20 lines — proving an external SDK only needs to
 * implement the primitive `generateStep` functor to satisfy all eight `agentEngineConformance` laws.
 */
const promiseStepSubject: AgentEngineSubject = {
  open: (script, loopOptions) => Effect.gen(function* () {
    const observed = yield* Ref.make<ReadonlyArray<EngineObservedStep>>([])
    const services = yield* Effect.context<never>()
    const runEffect = Effect.runPromiseWith(services)

    const engineLayer = promiseStepEngine(async (req) => {
      const promptLines: Array<string> = [
        ...(req.system === undefined ? [] : [`system: ${req.system}`]),
        ...req.records.flatMap((ev) =>
          Option.match(Option.fromNullishOr(ev.message), {
            onNone: () => [],
            onSome: (msg) =>
              Match.valueTags(msg, {
                User: ({ text }) => [`user: ${text}`],
                Assistant: ({ text }) => [`assistant: ${text}`],
                ToolResult: ({ name, isFailure, result }) => [
                  `tool(${name}): ${isFailure ? "failed: " : ""}${JSON.stringify(result)}`,
                ],
              }),
          })),
        ...(req.tailNote === undefined ? [] : [`user: ${req.tailNote}`]),
      ]
      const idx = await runEffect(Ref.modify(observed, (seen) => {
        const current = Math.min(seen.length, Math.max(0, script.length - 1))
        const row: EngineObservedStep = {
          offeredTools: req.tools.map((t) => t.name),
          promptText: promptLines.join("\n"),
          toolsCallable: req.toolsCallable,
        }
        return [current, [...seen, row]] as const
      }))
      const planned: EngineScriptStep = script[idx] ?? {}
      for (const piece of planned.pieces ?? []) {
        if (req.onText !== undefined) await req.onText(piece)
      }
      const calls = req.toolsCallable
        ? (planned.calls ?? []).map((c, i) => ({ id: `pstep-${idx + 1}-${i + 1}`, name: c.name, params: c.params }))
        : []
      return { text: (planned.pieces ?? []).join(""), toolCalls: calls }
    }, loopOptions)

    const built = yield* Layer.build(engineLayer)
    return { engine: Context.get(built, AgentEngine), observed: Ref.get(observed) }
  }),
}

const failedChecks = (subject: AgentEngineSubject) =>
  Effect.runPromise(
    Effect.forEach(
      agentEngineConformance(subject),
      (check) => Effect.result(check.run).pipe(
        Effect.map((res) => (res._tag === "Failure" ? [check.id] : [])),
      ),
      { concurrency: 1 },
    ),
  ).then((all) => Arr.sort(all.flat(), Order.String))

describe("AgentPlan Free Algebra & promiseStepEngine Step Functor (ADR 0053)", () => {
  test("a whole-turn foreign framework engine (foreignTurnEngine owning its own loop + allTools + activeToolNames) passes all eight agentEngineConformance laws", async () => {
    const foreignWholeTurnSubject: AgentEngineSubject = {
      open: (script, loopOptions) => Effect.gen(function* () {
        const observed = yield* Ref.make<ReadonlyArray<EngineObservedStep>>([])
        const services = yield* Effect.context<never>()
        const runEffect = Effect.runPromiseWith(services)

        // Simulates a real external framework (Vercel ToolLoopAgent / LangGraph / OpenAI Runner) that owns the ENTIRE
        // multi-step turn loop, static tool map (`turn.allTools`), and per-step `activeToolNames()` filtering itself:
        const engineLayer = foreignTurnEngine(async (turn) => {
          const toolRegistry = new Map(turn.allTools.map((t) => [t.name, t]))
          let lastText = ""
          let steps = 0

          const formatStepPrompt = async (extraNote?: string) => {
            const events = await turn.records()
            const tail = await turn.tailNote()
            const lines: Array<string> = [
              ...(turn.systemPrompt === undefined ? [] : [`system: ${turn.systemPrompt}`]),
              ...events.flatMap((ev) =>
                Option.match(Option.fromNullishOr(ev.message), {
                  onNone: () => [],
                  onSome: (msg) =>
                    Match.valueTags(msg, {
                      User: ({ text }) => [`user: ${text}`],
                      Assistant: ({ text }) => [`assistant: ${text}`],
                      ToolResult: ({ name, isFailure, result }) => [
                        `tool(${name}): ${isFailure ? "failed: " : ""}${JSON.stringify(result)}`,
                      ],
                    }),
                })),
              ...(tail === undefined ? [] : [`user: ${tail}`]),
              ...(extraNote === undefined ? [] : [`user: ${extraNote}`]),
            ]
            return lines.join("\n")
          }

          for (let step = 1; step <= turn.maxSteps; step += 1) {
            steps += 1
            const activeNames = await turn.activeToolNames()
            const promptText = await formatStepPrompt()
            const idx = await runEffect(Ref.modify(observed, (seen) => {
              const current = Math.min(seen.length, Math.max(0, script.length - 1))
              return [current, [...seen, { offeredTools: activeNames, promptText, toolsCallable: true }]] as const
            }))
            const planned: EngineScriptStep = script[idx] ?? {}
            for (const piece of planned.pieces ?? []) {
              if (turn.onText !== undefined) await turn.onText(piece)
            }
            const text = (planned.pieces ?? []).join("")
            if (text.trim().length > 0 || step === 1) lastText = text
            const calls = (planned.calls ?? []).map((c, i) => ({
              id: `fturn-${idx + 1}-${i + 1}`,
              name: c.name,
              params: c.params,
            }))
            await turn.recordAssistant(text, calls)
            if (calls.length === 0) {
              return { outcome: "completed", text, steps }
            }
            for (const call of calls) {
              const handler = toolRegistry.get(call.name)
              if (handler !== undefined) {
                await handler.execute(call.params, { toolCallId: call.id })
              } else {
                // Unknown tool name still routes cleanly through activeTools / first tool or records failure:
                const active = await turn.activeTools()
                const fallback = active.find((t) => t.name === call.name)
                if (fallback !== undefined) {
                  await fallback.execute(call.params, { toolCallId: call.id })
                } else {
                  // Execute via any registered tool bridge or let bridgeAgent handle unknown calls:
                  await (await turn.activeTools())[0]?.execute(call.params, { toolCallId: call.id })
                }
              }
            }
          }

          if (turn.stepCapNote !== undefined) {
            steps += 1
            const activeNames = await turn.activeToolNames()
            const promptText = await formatStepPrompt(turn.stepCapNote)
            const idx = await runEffect(Ref.modify(observed, (seen) => {
              const current = Math.min(seen.length, Math.max(0, script.length - 1))
              return [current, [...seen, { offeredTools: activeNames, promptText, toolsCallable: false }]] as const
            }))
            const closing = script[idx] ?? {}
            const closingText = (closing.pieces ?? []).join("")
            if (closingText.trim().length > 0) lastText = closingText
            await turn.recordAssistant(closingText, [])
          }

          return { outcome: "step-cap", text: lastText, steps }
        }, loopOptions)

        const built = yield* Layer.build(engineLayer)
        return { engine: Context.get(built, AgentEngine), observed: Ref.get(observed) }
      }),
    }

    expect(await failedChecks(foreignWholeTurnSubject)).toEqual([])
  })

  test("a minimal promiseStepEngine driver passes all eight agentEngineConformance laws automatically", async () => {
    expect(await failedChecks(promiseStepSubject)).toEqual([])
  })

  test("satisfies Monad and Functor equational laws (left identity, right identity, associativity, map composition)", async () => {
    const emptyEngine = promiseStepEngine(async () => ({ text: "unused" }))
    const evalPlan = <A>(plan: import("../../index.js").AgentPlan<A>) =>
      Effect.runPromise(runPlan(plan).pipe(Effect.provide(emptyEngine)))

    const f = (n: number) => planPure(n + 10)
    const g = (n: number) => planPure(n * 3)

    // Left identity: chain(pure(a), f) === f(a)
    expect(await evalPlan(planChain(planPure(5), f))).toBe(await evalPlan(f(5)))

    // Right identity: chain(m, pure) === m
    const m = planPure(42)
    expect(await evalPlan(planChain(m, planPure))).toBe(await evalPlan(m))

    // Associativity: chain(chain(m, f), g) === chain(m, x => chain(f(x), g))
    expect(await evalPlan(planChain(planChain(planPure(4), f), g))).toBe(
      await evalPlan(planChain(planPure(4), (x) => planChain(f(x), g))),
    )

    // Functor composition: map(map(m, u), v) === map(m, x => v(u(x)))
    const u = (n: number) => n + 2
    const v = (n: number) => `val=${n * 5}`
    expect(await evalPlan(planMap(planMap(planPure(7), u), v))).toBe(
      await evalPlan(planMap(planPure(7), (x) => v(u(x)))),
    )
  })

  test("inspectPlan folds a nested Free AST statically with zero IO before any interpreter is provided", () => {
    const verifySkill = defineSkill({
      id: "verifier-tools",
      summary: "Verification checks.",
      instructions: "Call verify.",
      tools: Toolkit.make(Verify),
    })
    const finder = defineAgent({ name: "finder", tools: Toolkit.make(Double) })
    const verifier = defineAgent({ name: "verifier", skills: skills(Toolkit.empty, verifySkill) })
    const parts = promptParts(
      definePromptPart({
        id: "concurrency-rules",
        summary: "Lock and fiber ordering checks.",
        instructions: "Check semaphore ordering.",
        match: ({ request }) => request.includes("concurrency"),
      }),
      definePromptPart({
        id: "sql-rules",
        summary: "Postgres transaction checks.",
        instructions: "Verify READ COMMITTED.",
      }),
    )

    const passA = planIsolated("child", planTurn(finder, { message: "Audit concurrency" }, { promptParts: parts, maxSteps: 4 }))
    const passB = planIsolated("child", planTurn(finder, { message: "Audit SQL" }, { promptParts: parts, maxSteps: 4 }))
    const synthesis = planWithBudget(
      0.02,
      planTurn(verifier, { message: "Synthesize" }, { maxSteps: 3 }),
    )

    const workflow = planWithBudget(
      0.08,
      planAround(
        (run) => run,
        planPipe(
          planAll([passA, passB], { concurrency: 2 }),
          () => synthesis,
          { label: "find-then-verify", preview: synthesis },
        ),
        { label: "audit-tools" },
      ),
    )

    const profile = inspectPlan(workflow)
    expect(profile.turnCount).toBe(3)
    expect(profile.maxStepsBound).toEqual(Option.some(11))
    expect(profile.maxParallelism).toBe(2)
    expect(profile.rootBudgetUsd).toEqual(Option.some(0.08))
    expect(profile.budgetCapsUsd).toEqual([0.08, 0.02])
    expect(profile.baseTools).toEqual(["double"])
    expect(profile.usesSkills).toBe(true)
    expect(profile.isolations).toEqual(["child", "child"])
    expect(profile.promptParts.map((p) => [String(p.id), p.autoMatch])).toEqual([
      ["concurrency-rules", true],
      ["sql-rules", false],
    ])
  })

  test("interprets one composed AgentPlan (planWithBudget + planAround + planIsolated + planZip + planSequence) identically on kernelEngine and promiseStepEngine", async () => {
    const mathTools = Toolkit.make(Double)
    const mathHandlers = mathTools.toLayer({ double: ({ n }) => Effect.succeed(n * 2) })
    const worker = defineAgent({ name: "worker", tools: mathTools })

    const intercepted: Array<string> = []
    const program = planWithBudget(
      0.05,
      planAround(
        (run, call) => Effect.tap(run, () => Effect.sync(() => { intercepted.push(call.name) })),
        planSequence(
          planPure("boot"),
          planMap(
            planZip(
              planIsolated("child", planTurn(worker, { message: "Double 10" })),
              planIsolated("child", planTurn(worker, { message: "Double 11" })),
              { concurrency: 1 },
            ),
            ([left, right]) => `${left.text} & ${right.text}`,
          ),
        ),
      ),
    )

    const loopOpts: LoopOptions = { system: "Double numbers.", maxSteps: 4 }

    // 1. Interpret on Efferent's kernelEngine + Sessions + ModelSpend:
    const kernelOut = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { model } = yield* scriptedModel([
        { _tag: "Calls", pieces: [], calls: [{ name: "double", params: { n: 10 } }] },
        { _tag: "Answers", pieces: ["20"] },
        { _tag: "Calls", pieces: [], calls: [{ name: "double", params: { n: 11 } }] },
        { _tag: "Answers", pieces: ["22"] },
      ])
      const base = sessions().pipe(Layer.provideMerge(inProcessJournal()), Layer.provideMerge(kernel()))
      const engine = kernelEngine(loopOpts).pipe(
        Layer.provide(Layer.mergeAll(flatMemory, model)),
        Layer.provide(base),
      )
      const rootSession = yield* Effect.flatMap(Sessions, (s) => s.create({ owner: "host" })).pipe(Effect.provide(base))
      return yield* runPlan(program, { session: rootSession, owner: "host" }).pipe(
        Effect.provide(Layer.mergeAll(engine, base, mathHandlers, modelSpendMemory)),
      )
    })))

    // 2. Interpret the EXACT SAME `program` AST on a 10-line foreign `promiseStepEngine`:
    let stepNo = 0
    const foreignSteps: ReadonlyArray<EngineScriptStep> = [
      { calls: [{ name: "double", params: { n: 10 } }] },
      { pieces: ["20"] },
      { calls: [{ name: "double", params: { n: 11 } }] },
      { pieces: ["22"] },
    ]
    const foreignEngine = promiseStepEngine(async () => {
      const entry = foreignSteps[stepNo] ?? {}
      stepNo += 1
      return {
        text: (entry.pieces ?? []).join(""),
        toolCalls: (entry.calls ?? []).map((c, idx) => ({ id: `f-${stepNo}-${idx}`, name: c.name, params: c.params })),
      }
    }, loopOpts)
    const baseForIsolation = sessions().pipe(Layer.provideMerge(inProcessJournal()), Layer.provideMerge(kernel()))
    const foreignOut = await Effect.runPromise(
      runPlan(program, { owner: "host" }).pipe(
        Effect.provide(Layer.mergeAll(foreignEngine, baseForIsolation, mathHandlers, modelSpendMemory)),
      ),
    )

    expect(kernelOut).toBe("20 & 22")
    expect(foreignOut).toBe("20 & 22")
    // `planAround` distributed across both isolated branches on both interpreters (2 calls x 2 runs = 4)!
    expect(intercepted).toEqual(["double", "double", "double", "double"])
  })
})
