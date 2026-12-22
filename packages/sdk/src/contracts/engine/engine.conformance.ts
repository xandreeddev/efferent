import { Effect, Layer, Option, Ref, Schema } from "effect"
import type { Context, Scope } from "effect"
import { Tool, Toolkit } from "effect/ai"
import type { ConformanceCheck } from "@xandreed/core"
import { approve, grantsOf } from "../approval/approval.entity.functions.js"
import { Approval } from "../approval/approval.port.js"
import { expect, show, unexpected } from "../conformance.entity.functions.js"
import { showView } from "../render/render.entity.functions.js"
import { ViewId } from "../render/render.entity.js"
import { catalogue, defineSkill, loadedOf, noSkillNamed, offeredBy, rankOf } from "../skill/skill.entity.functions.js"
import { LOAD_SKILL, LoadedSkill } from "../skill/skill.entity.js"
import { CurrentTurn } from "../turn/current-turn.port.js"
import { SentWhole } from "../turn/sent-whole.port.js"
import { defineAgent } from "./engine.entity.functions.js"
import type { AgentSkillSource } from "./engine.entity.js"
import type { AgentEngine } from "./engine.port.js"

type AgentEngineShape = Context.Service.Shape<typeof AgentEngine>

/**
 * One scripted model step handed to an `AgentEngineSubject` during conformance testing (`agentEngineConformance`).
 *
 * @public
 */
export interface EngineScriptStep {
  readonly pieces?: ReadonlyArray<string>
  readonly calls?: ReadonlyArray<{ readonly name: string; readonly params: unknown }>
}

/**
 * What an `AgentEngineSubject` records at each model request so `agentEngineConformance` can verify progressive skill
 * unlocking, tool-result feedback, `stepCapNote` framing, and multi-turn memory regardless of which underlying model
 * client the engine uses.
 *
 * @public
 */
export interface EngineObservedStep {
  readonly offeredTools: ReadonlyArray<string>
  readonly promptText: string
  readonly toolsCallable: boolean
}

/**
 * An `AgentEngine` under test (`agentEngineConformance`): opens a fresh engine instance driven by `script`, whether the
 * engine is `kernelEngine`, a custom Effect loop, or a foreign Promise/JSON-Schema framework adapter.
 *
 * @public
 */
export interface AgentEngineSubject {
  readonly statefulSessions?: boolean
  readonly open: (
    script: ReadonlyArray<EngineScriptStep>,
  ) => Effect.Effect<{
    readonly engine: AgentEngineShape
    readonly observed: Effect.Effect<ReadonlyArray<EngineObservedStep>>
  }, never, Scope.Scope>
}

const Add = Tool.make("add", {
  description: "Add two numbers.",
  parameters: Schema.Struct({ a: Schema.Number, b: Schema.Number }),
  success: Schema.Number,
})

const Divide = Tool.make("divide", {
  description: "Divide a by b.",
  parameters: Schema.Struct({ a: Schema.Number, b: Schema.Number }),
  success: Schema.Number,
  failure: Schema.String,
  failureMode: "return",
})

const RenderAndApprove = Tool.make("publishCard", {
  description: "Approve and publish a status card.",
  parameters: Schema.Struct({ title: Schema.String }),
  success: Schema.String,
  failure: Schema.String,
  failureMode: "return",
  dependencies: [Approval, CurrentTurn],
})

const ConvertUnits = Tool.make("convertUnits", {
  description: "Convert kilometres to miles.",
  parameters: Schema.Struct({ km: Schema.Number }),
  success: Schema.Number,
})

const KitLoadSkill = Tool.make(LOAD_SKILL, {
  description: "Load a skill by name.",
  parameters: Schema.Struct({ skill: Schema.String }),
  success: LoadedSkill,
  failure: Schema.String,
  failureMode: "return",
}).annotate(SentWhole, true)

/**
 * The `AgentEngine` contract (`ADR 0053`) as seven runnable behavioral checks:
 * - `direct-answer`: streams `onText` pieces in order and finishes in 1 step when no tool is called
 * - `tool-loop`: runs tool calls across steps, feeds results back to the model, and preserves `aroundTools`
 * - `tool-failure-recovers`: captures tool handler failures as failed tool results so the model recovers on the next step
 * - `current-turn`: supplies `CurrentTurn` so `showView` populates `result.views` and `approve` persists `"Always"` grants
 * - `progressive-skills`: offers only base tools and `loadSkill` initially, unlocking a skill's tools once loaded
 * - `step-cap`: stops at `maxSteps` (`outcome: "step-cap"`) and runs one tool-free closing summary when `stepCapNote` is set
 * - `multi-turn`: preserves prior turn context when `result.session` is passed back to a stateful engine
 *
 * @public
 */
export const agentEngineConformance = (subject: AgentEngineSubject): ReadonlyArray<ConformanceCheck> => {
  const check = (
    id: string,
    name: string,
    script: ReadonlyArray<EngineScriptStep>,
    body: (
      engine: AgentEngineShape,
      observed: Effect.Effect<ReadonlyArray<EngineObservedStep>>,
    ) => Effect.Effect<void, { readonly _tag: string; readonly message: string }>,
  ): ConformanceCheck => ({
    id,
    name,
    run: Effect.scoped(Effect.gen(function* () {
      const opened = yield* subject.open(script)
      yield* body(opened.engine, opened.observed)
    })).pipe(unexpected(id)),
  })

  return [
    check(
      "direct-answer",
      "streams text pieces in order and completes in one step when no tool is called",
      [{ pieces: ["Hello, ", "world!"] }],
      (engine) => Effect.gen(function* () {
        const streamed: Array<string> = []
        const agent = defineAgent({ instructions: "Be helpful." })
        const result = yield* engine.run(agent, {
          message: "Say hi.",
          onText: (piece) => Effect.sync(() => { streamed.push(piece) }),
        })
        yield* expect(
          "direct-answer",
          result.outcome === "completed" && result.text === "Hello, world!" && result.steps === 1 && result.toolCalls === 0,
          `unexpected direct-answer result: ${show(result)}`,
        )
        yield* expect("direct-answer", show(streamed) === show(["Hello, ", "world!"]), `streamed pieces out of order: ${show(streamed)}`)
      }),
    ),

    check(
      "tool-loop",
      "executes tool calls across steps, sends results to the next request, and applies aroundTools wrappers",
      [
        { pieces: [], calls: [{ name: "add", params: { a: 19, b: 23 } }] },
        { pieces: ["The sum is 42."] },
      ],
      (engine, observed) => Effect.gen(function* () {
        const wrappedCalls: Array<string> = []
        const tools = Toolkit.make(Add)
        const handlers = tools.toLayer({ add: ({ a, b }) => Effect.succeed(a + b) })
        const agent = defineAgent({ instructions: "Use add.", tools, maxSteps: 4 })
        const result = yield* engine.run(agent, {
          message: "What is 19 + 23?",
          around: (run, call) => Effect.tap(run, () => Effect.sync(() => { wrappedCalls.push(call.name) })),
        }).pipe(Effect.provide(handlers))
        const steps = yield* observed
        yield* expect(
          "tool-loop",
          result.outcome === "completed" && result.text === "The sum is 42." && result.steps === 2 && result.toolCalls === 1,
          `unexpected tool-loop result: ${show(result)}`,
        )
        yield* expect("tool-loop", show(wrappedCalls) === show(["add"]), `aroundTools did not run around add: ${show(wrappedCalls)}`)
        yield* expect("tool-loop", (steps[1]?.promptText ?? "").includes("42"), `step 2 prompt did not include tool result 42: ${show(steps)}`)
      }),
    ),

    check(
      "tool-failure-recovers",
      "records a tool failure as data instead of crashing the turn so the model recovers on the next step",
      [
        { pieces: [], calls: [{ name: "divide", params: { a: 10, b: 0 } }] },
        { pieces: [], calls: [{ name: "divide", params: { a: 10, b: 2 } }] },
        { pieces: ["10 / 2 = 5."] },
      ],
      (engine, observed) => Effect.gen(function* () {
        const tools = Toolkit.make(Divide)
        const handlers = tools.toLayer({
          divide: ({ a, b }) => b === 0 ? Effect.fail("Cannot divide by zero; pass a non-zero divisor.") : Effect.succeed(a / b),
        })
        const agent = defineAgent({ instructions: "Divide safely.", tools, maxSteps: 5 })
        const result = yield* engine.run(agent, { message: "Divide 10 by 0, then 10 by 2." }).pipe(Effect.provide(handlers))
        const steps = yield* observed
        yield* expect(
          "tool-failure-recovers",
          result.outcome === "completed" && result.steps === 3 && result.toolCalls === 2 && result.text === "10 / 2 = 5.",
          `engine did not recover from tool failure: ${show(result)}`,
        )
        yield* expect(
          "tool-failure-recovers",
          (steps[1]?.promptText ?? "").includes("Cannot divide by zero"),
          `step 2 prompt did not carry the tool failure message: ${show(steps)}`,
        )
      }),
    ),

    check(
      "current-turn",
      "provides CurrentTurn so showView populates result.views and standing approve grants persist across calls",
      [
        { pieces: [], calls: [{ name: "publishCard", params: { title: "First" } }, { name: "publishCard", params: { title: "Second" } }] },
        { pieces: ["Published both cards."] },
      ],
      (engine) => Effect.gen(function* () {
        const asks = yield* Ref.make(0)
        const approvalLive = Layer.succeed(Approval, Approval.of({
          ask: () => Effect.as(Ref.update(asks, (n) => n + 1), { _tag: "ApprovedAlways" as const }),
        }))
        const tools = Toolkit.make(RenderAndApprove)
        const handlers = tools.toLayer({
          publishCard: ({ title }) => Effect.gen(function* () {
            yield* approve({ action: "card.publish", detail: `Publish ${title}` })
            const turn = yield* CurrentTurn
            yield* turn.append(showView(ViewId.make("status-card"), { _tag: "Card", title, body: `Body: ${title}` }))
            return `Published ${title}`
          }),
        })
        const agent = defineAgent({ instructions: "Publish cards.", tools })
        const result = yield* engine.run(agent, { message: "Publish First and Second." }).pipe(
          Effect.provide(Layer.merge(handlers, approvalLive)),
        )
        const askCount = yield* Ref.get(asks)
        yield* expect(
          "current-turn",
          askCount === 1 && grantsOf(result.records).includes("card.publish"),
          `ApprovedAlways did not persist in CurrentTurn (asks=${askCount}, grants=${show(grantsOf(result.records))})`,
        )
        yield* expect(
          "current-turn",
          result.views.length === 1 && result.views[0]?.view._tag === "Card" && result.views[0].view.title === "Second",
          `showView records did not fold into result.views: ${show(result.views)}`,
        )
      }),
    ),

    check(
      "progressive-skills",
      "offers only base tools and loadSkill until a skill is loaded, then unlocks the skill's tools",
      [
        { pieces: [], calls: [{ name: LOAD_SKILL, params: { skill: "units" } }] },
        { pieces: [], calls: [{ name: "convertUnits", params: { km: 5 } }] },
        { pieces: ["5 km is 3.1 miles."] },
      ],
      (engine, observed) => Effect.gen(function* () {
        const base = Toolkit.make(Add)
        const unitsSkill = defineSkill({
          id: "units",
          summary: "Convert kilometres to miles.",
          instructions: "Call convertUnits with km.",
          tools: Toolkit.make(ConvertUnits),
        })
        const skillList = [unitsSkill] as const
        const loader = Toolkit.make(KitLoadSkill)
        const merged = Toolkit.merge(base, loader, unitsSkill.tools)
        const skillSource: AgentSkillSource<Toolkit.Tools<typeof merged>> = {
          catalogue: catalogue(skillList),
          offered: (records) => offeredBy(merged, rankOf(skillList, loadedOf(records))),
        }
        const handlers = Layer.mergeAll(
          base.toLayer({ add: ({ a, b }) => Effect.succeed(a + b) }),
          unitsSkill.tools.toLayer({ convertUnits: ({ km }) => Effect.succeed(Number((km * 0.621371).toFixed(1))) }),
          loader.toLayer({
            loadSkill: ({ skill }) => skill === unitsSkill.id
              ? Effect.succeed({ skill: unitsSkill.id, instructions: unitsSkill.instructions })
              : Effect.fail(noSkillNamed(skill, skillList)),
          }),
        )
        const agent = defineAgent({ instructions: "Use skills when needed.", skills: skillSource, maxSteps: 5 })
        const result = yield* engine.run(agent, { message: "Convert 5 km to miles." }).pipe(Effect.provide(handlers))
        const steps = yield* observed
        yield* expect(
          "progressive-skills",
          show(steps[0]?.offeredTools) === show(["add", LOAD_SKILL]) && show(steps[1]?.offeredTools) === show(["add", LOAD_SKILL, "convertUnits"]),
          `progressive skill tools were not unlocked after loadSkill: ${show(steps.map((s) => s.offeredTools))}`,
        )
        yield* expect("progressive-skills", result.outcome === "completed" && result.text === "5 km is 3.1 miles.", `unexpected result: ${show(result)}`)
      }),
    ),

    check(
      "step-cap",
      "stops at maxSteps with outcome step-cap and sends stepCapNote with tools disabled for a courtesy summary",
      [
        { pieces: [], calls: [{ name: "add", params: { a: 1, b: 1 } }] },
        { pieces: [], calls: [{ name: "add", params: { a: 2, b: 2 } }] },
        { pieces: ["Completed two additions; ask continue for the rest."] },
      ],
      (engine, observed) => Effect.gen(function* () {
        const tools = Toolkit.make(Add)
        const handlers = tools.toLayer({ add: ({ a, b }) => Effect.succeed(a + b) })
        const agent = defineAgent({
          instructions: "Keep adding.",
          tools,
          maxSteps: 2,
          stepCapNote: "Summarize what ran so far and stop.",
        })
        const result = yield* engine.run(agent, { message: "Add numbers." }).pipe(Effect.provide(handlers))
        const steps = yield* observed
        yield* expect(
          "step-cap",
          result.outcome === "step-cap" && result.toolCalls === 2 && result.text === "Completed two additions; ask continue for the rest.",
          `unexpected step-cap outcome: ${show(result)}`,
        )
        yield* expect(
          "step-cap",
          steps.length === 3 && steps[2]?.toolsCallable === false && (steps[2]?.promptText ?? "").includes("[Host note: Summarize what ran so far and stop.]"),
          `closing stepCapNote request was not sent with tools disabled: ${show(steps)}`,
        )
      }),
    ),

    ...(subject.statefulSessions === false ? [] : [
      check(
        "multi-turn",
        "retains earlier turn history when result.session is passed back on the next turn",
        [
          { pieces: ["Nice to meet you, Ana."] },
          { pieces: ["Your name is Ana."] },
        ],
        (engine, observed) => Effect.gen(function* () {
          const agent = defineAgent({ instructions: "Remember the conversation." })
          const first = yield* engine.run(agent, { message: "Hi, my name is Ana." })
          const sessionId = Option.getOrUndefined(first.session)
          yield* expect("multi-turn", sessionId !== undefined, `stateful engine returned no session id: ${show(first)}`)
          const second = yield* engine.run(agent, {
            message: "What is my name?",
            ...(sessionId === undefined ? {} : { session: sessionId }),
          })
          const steps = yield* observed
          yield* expect(
            "multi-turn",
            second.text === "Your name is Ana." && (steps[1]?.promptText ?? "").includes("Hi, my name is Ana."),
            `turn 2 prompt did not include turn 1 message: ${show(steps)}`,
          )
        }),
      ),
    ]),
  ]
}
