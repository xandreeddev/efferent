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
import { runCheckedTool } from "../turn/tool-call.entity.functions.js"
import { defineAgent } from "./engine.entity.functions.js"
import type { AgentSkillSource, LoopOptions } from "./engine.entity.js"
import type { AgentEngine } from "./engine.port.js"
import { definePromptPart, noPromptPartNamed, promptPartCatalogue } from "./prompt-part.entity.functions.js"
import { LOAD_PROMPT_PART, LoadedPromptPart } from "./prompt-part.entity.js"
import type { PromptPart, PromptPartSource } from "./prompt-part.entity.js"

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
 * What an `AgentEngineSubject` records at each model request so `agentEngineConformance` can verify loop-configured
 * `system` prompts, progressive `promptParts` (auto-matching + on-demand `loadPromptPart`), progressive `skills`,
 * tool-result feedback, `stepCapNote` framing, and multi-turn memory regardless of which underlying model client the
 * loop module uses.
 *
 * @public
 */
export interface EngineObservedStep {
  readonly offeredTools: ReadonlyArray<string>
  readonly promptText: string
  readonly toolsCallable: boolean
}

/**
 * A loop module (`AgentEngine`) under test (`agentEngineConformance`): opens a fresh engine instance configured with
 * `loopOptions` (`system`, `promptParts`, `maxSteps`, `stepCapNote`) and driven by `script`, whether the engine is
 * `kernelEngine(loopOptions)`, a custom Effect loop, or a foreign Promise/JSON-Schema framework adapter.
 *
 * @public
 */
export interface AgentEngineSubject {
  readonly statefulSessions?: boolean
  readonly open: (
    script: ReadonlyArray<EngineScriptStep>,
    loopOptions?: LoopOptions,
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

const KitLoadPromptPart = Tool.make(LOAD_PROMPT_PART, {
  description: "Load a prompt part by name.",
  parameters: Schema.Struct({ part: Schema.String }),
  success: LoadedPromptPart,
  failure: Schema.String,
  failureMode: "return",
}).annotate(SentWhole, true)

const kitPromptSource = (parts: ReadonlyArray<PromptPart>): PromptPartSource => {
  const kit = Toolkit.make(KitLoadPromptPart)
  const layer = kit.toLayer({
    loadPromptPart: ({ part }) =>
      Option.match(Option.fromNullishOr(parts.find((one) => one.id === part)), {
        onNone: () => Effect.fail(noPromptPartNamed(part, parts)),
        onSome: (found) => Effect.succeed({ part: found.id, instructions: found.instructions }),
      }),
  })
  return {
    parts,
    catalogue: promptPartCatalogue(parts),
    loaderTool: {
      name: KitLoadPromptPart.name,
      description: Tool.getDescription(KitLoadPromptPart) ?? "",
      parametersJsonSchema: Tool.getJsonSchema(KitLoadPromptPart),
      run: (call, turn) =>
        Effect.flatMap(kit.pipe(Effect.provide(layer)), (withHandler) => runCheckedTool(withHandler, call, turn)),
    },
  }
}

/**
 * The `AgentEngine` loop-module contract (`ADR 0053`) as eight runnable behavioral checks:
 * - `direct-answer`: sends the loop module's base `system` prompt, streams `onText` pieces in order, and finishes in 1 step
 * - `tool-loop`: runs tool calls across steps, feeds results back to the model, and preserves `aroundTools`
 * - `tool-failure-recovers`: captures tool handler failures as failed tool results so the model recovers on the next step
 * - `current-turn`: supplies `CurrentTurn` so `showView` populates `result.views` and `approve` persists `"Always"` grants
 * - `progressive-skills`: offers only base tools and `loadSkill` initially, unlocking a skill's tools once loaded
 * - `progressive-prompts`: auto-loads partial prompts matching `(history, request)` at the tail while keeping base `system` fixed, and lets the model load additional parts mid-turn via `loadPromptPart`
 * - `step-cap`: stops at the loop module's `maxSteps` (`outcome: "step-cap"`) and runs one tool-free closing summary when `stepCapNote` is set
 * - `multi-turn`: preserves prior turn context when `result.session` is passed back to a stateful engine
 *
 * @public
 */
export const agentEngineConformance = (subject: AgentEngineSubject): ReadonlyArray<ConformanceCheck> => {
  const check = (
    id: string,
    name: string,
    script: ReadonlyArray<EngineScriptStep>,
    loopOptions: LoopOptions,
    body: (
      engine: AgentEngineShape,
      observed: Effect.Effect<ReadonlyArray<EngineObservedStep>>,
    ) => Effect.Effect<void, { readonly _tag: string; readonly message: string }>,
  ): ConformanceCheck => ({
    id,
    name,
    run: Effect.scoped(Effect.gen(function* () {
      const opened = yield* subject.open(script, loopOptions)
      yield* body(opened.engine, opened.observed)
    })).pipe(unexpected(id)),
  })

  const proofsPart = definePromptPart({
    id: "proofs",
    summary: "Rigorous step-by-step proof rubric.",
    instructions: "PROOF_RUBRIC: cite the definition used at every deduction step.",
    match: ({ request }) => /\bprove\b/i.test(request),
  })
  const hintsPart = definePromptPart({
    id: "socratic-hints",
    summary: "Nudging Socratic hints when a learner asks for help.",
    instructions: "HINT_PLAYBOOK: ask one guiding question without giving away the final answer.",
  })

  return [
    check(
      "direct-answer",
      "sends the loop module's base system prompt, streams text pieces in order, and completes in one step",
      [{ pieces: ["Hello, ", "world!"] }],
      { system: "Reply warmly in two words." },
      (engine, observed) => Effect.gen(function* () {
        const streamed: Array<string> = []
        const agent = defineAgent()
        const result = yield* engine.run(agent, {
          message: "Say hi.",
          onText: (piece) => Effect.sync(() => { streamed.push(piece) }),
        })
        const steps = yield* observed
        yield* expect(
          "direct-answer",
          result.outcome === "completed" && result.text === "Hello, world!" && result.steps === 1 && result.toolCalls === 0,
          `unexpected direct-answer result: ${show(result)}`,
        )
        yield* expect("direct-answer", show(streamed) === show(["Hello, ", "world!"]), `streamed pieces out of order: ${show(streamed)}`)
        yield* expect(
          "direct-answer",
          (steps[0]?.promptText ?? "").includes("Reply warmly in two words."),
          `loop module system prompt was not sent to the model: ${show(steps)}`,
        )
      }),
    ),

    check(
      "tool-loop",
      "executes tool calls across steps, sends results to the next request, and applies aroundTools wrappers",
      [
        { pieces: [], calls: [{ name: "add", params: { a: 19, b: 23 } }] },
        { pieces: ["The sum is 42."] },
      ],
      { system: "Use add.", maxSteps: 4 },
      (engine, observed) => Effect.gen(function* () {
        const wrappedCalls: Array<string> = []
        const tools = Toolkit.make(Add)
        const handlers = tools.toLayer({ add: ({ a, b }) => Effect.succeed(a + b) })
        const agent = defineAgent({ tools })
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
      { system: "Divide safely.", maxSteps: 5 },
      (engine, observed) => Effect.gen(function* () {
        const tools = Toolkit.make(Divide)
        const handlers = tools.toLayer({
          divide: ({ a, b }) => b === 0 ? Effect.fail("Cannot divide by zero; pass a non-zero divisor.") : Effect.succeed(a / b),
        })
        const agent = defineAgent({ tools })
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
      { system: "Publish cards." },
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
        const agent = defineAgent({ tools })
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
      "combines the loop's base system prompt with the skill catalogue and unlocks a skill's tools after loadSkill",
      [
        { pieces: [], calls: [{ name: LOAD_SKILL, params: { skill: "units" } }] },
        { pieces: [], calls: [{ name: "convertUnits", params: { km: 5 } }] },
        { pieces: ["5 km is 3.1 miles."] },
      ],
      { system: "Use skills when needed.", maxSteps: 5 },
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
        const agent = defineAgent({ skills: skillSource })
        const result = yield* engine.run(agent, { message: "Convert 5 km to miles." }).pipe(Effect.provide(handlers))
        const steps = yield* observed
        yield* expect(
          "progressive-skills",
          show(steps[0]?.offeredTools) === show(["add", LOAD_SKILL]) && show(steps[1]?.offeredTools) === show(["add", LOAD_SKILL, "convertUnits"]),
          `progressive skill tools were not unlocked after loadSkill: ${show(steps.map((s) => s.offeredTools))}`,
        )
        yield* expect(
          "progressive-skills",
          (steps[0]?.promptText ?? "").includes("Use skills when needed.") && (steps[0]?.promptText ?? "").includes("Convert kilometres to miles."),
          `step 1 prompt did not combine loop system text with skill catalogue: ${show(steps[0])}`,
        )
        yield* expect("progressive-skills", result.outcome === "completed" && result.text === "5 km is 3.1 miles.", `unexpected result: ${show(result)}`)
      }),
    ),

    check(
      "progressive-prompts",
      "auto-loads partial prompts matching (history, request) at the tail without mutating base system, and loads additional parts mid-turn via loadPromptPart",
      [
        { pieces: [], calls: [{ name: LOAD_PROMPT_PART, params: { part: "socratic-hints" } }] },
        { pieces: ["Start by assuming sqrt(2) = p/q in lowest terms."] },
      ],
      {
        system: "You are a concise math tutor.",
        promptParts: kitPromptSource([proofsPart, hintsPart]),
        maxSteps: 4,
      },
      (engine, observed) => Effect.gen(function* () {
        const agent = defineAgent({ name: "tutor" })
        const result = yield* engine.run(agent, { message: "Help me prove sqrt(2) is irrational." })
        const steps = yield* observed
        const step1 = steps[0]?.promptText ?? ""
        const step2 = steps[1]?.promptText ?? ""
        yield* expect(
          "progressive-prompts",
          (steps[0]?.offeredTools ?? []).includes(LOAD_PROMPT_PART),
          `loadPromptPart was not offered by the loop module: ${show(steps[0]?.offeredTools)}`,
        )
        // Step 1: `proofs` auto-loaded via `match({ history, request })`, while `socratic-hints` only showed its 1-line summary!
        yield* expect(
          "progressive-prompts",
          step1.includes("PROOF_RUBRIC") && !step1.includes("HINT_PLAYBOOK") && step1.includes("- socratic-hints:"),
          `step 1 did not auto-load matching proofs part while withholding unloaded socratic-hints body: ${show(step1)}`,
        )
        // Step 2: after `loadPromptPart({ part: "socratic-hints" })`, BOTH `PROOF_RUBRIC` and `HINT_PLAYBOOK` are active!
        yield* expect(
          "progressive-prompts",
          step2.includes("PROOF_RUBRIC") && step2.includes("HINT_PLAYBOOK") && result.outcome === "completed",
          `step 2 did not retain auto-loaded proofs alongside on-demand loaded socratic-hints: ${show({ step2, result })}`,
        )
      }),
    ),

    check(
      "step-cap",
      "stops at the loop module's maxSteps with outcome step-cap and sends stepCapNote with tools disabled",
      [
        { pieces: [], calls: [{ name: "add", params: { a: 1, b: 1 } }] },
        { pieces: [], calls: [{ name: "add", params: { a: 2, b: 2 } }] },
        { pieces: ["Completed two additions; ask continue for the rest."] },
      ],
      {
        system: "Keep adding.",
        maxSteps: 2,
        stepCapNote: "Summarize what ran so far and stop.",
      },
      (engine, observed) => Effect.gen(function* () {
        const tools = Toolkit.make(Add)
        const handlers = tools.toLayer({ add: ({ a, b }) => Effect.succeed(a + b) })
        const agent = defineAgent({ tools })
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
        { system: "Remember the conversation." },
        (engine, observed) => Effect.gen(function* () {
          const agent = defineAgent()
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
