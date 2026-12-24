import { Effect, Layer, Option, Schema } from "effect"
import type { Context, Scope } from "effect"
import type { ConformanceCheck } from "@xandreed/core"
import { expect, show, unexpected } from "../conformance.entity.functions.js"
import { ViewId } from "../render/render.entity.js"
import { SentWhole } from "../turn/sent-whole.port.js"
import { runCheckedTool } from "../turn/tool-call.entity.functions.js"
import { Tool, Toolkit } from "effect/ai"
import { defineTool } from "./freer.entity.functions.js"
import { interpretAgent } from "./interpret-agent.usecase.js"
import { definePromptPart, noPromptPartNamed, promptPartCatalogue } from "./prompt-part.entity.functions.js"
import { LOAD_PROMPT_PART, LoadedPromptPart } from "./prompt-part.entity.js"
import type { PromptPart, PromptPartSource } from "./prompt-part.entity.js"
import { agent, customLoop, reactLoop } from "./step-algebra.entity.functions.js"
import { StepBackend } from "./step-backend.port.js"

/**
 * One scripted model step supplied by `stepBackendConformance` to a `StepBackendSubject.open(script)` harness.
 *
 * @public
 */
export interface StepBackendScriptStep {
  readonly pieces?: ReadonlyArray<string>
  readonly calls?: ReadonlyArray<{ readonly name: string; readonly params: unknown }>
}

/**
 * One model call observed by a `StepBackendSubject` while running `stepBackendConformance`.
 *
 * @public
 */
export interface StepBackendObservedStep {
  readonly offeredTools: ReadonlyArray<string>
  readonly promptText: string
  readonly toolsCallable: boolean
}

type StepBackendShape = Context.Service.Shape<typeof StepBackend>

const KitLoadPromptPart = Tool.make(LOAD_PROMPT_PART, {
  description: "Load a prompt part.",
  parameters: Schema.Struct({ part: Schema.String }),
  success: LoadedPromptPart,
  failure: Schema.String,
  failureMode: "return",
}).annotate(SentWhole, true)

const kitPromptLoaderToolkit = Toolkit.make(KitLoadPromptPart)

const kitPromptParts = (list: ReadonlyArray<PromptPart>): PromptPartSource => {
  const handlers = kitPromptLoaderToolkit.toLayer({
    loadPromptPart: ({ part }) =>
      Option.match(Option.fromNullishOr(list.find((p) => p.id === part)), {
        onNone: () => Effect.fail(noPromptPartNamed(part, list)),
        onSome: (found) => Effect.succeed({ part: found.id, instructions: found.instructions }),
      }),
  })
  return {
    parts: list,
    catalogue: promptPartCatalogue(list),
    loaderTool: {
      name: KitLoadPromptPart.name,
      description: Tool.getDescription(KitLoadPromptPart) ?? "",
      parametersJsonSchema: Tool.getJsonSchema(KitLoadPromptPart),
      tool: KitLoadPromptPart,
      run: (call, turn) =>
        Effect.flatMap(kitPromptLoaderToolkit.pipe(Effect.provide(handlers)), (kit) =>
          runCheckedTool(kit, call, turn)),
    },
  }
}

/**
 * Subject under test for `stepBackendConformance`: opens a fresh Tier 3 `StepBackend` driven by `script` and records
 * each step request in `observed`.
 *
 * @public
 */
export interface StepBackendSubject {
  readonly statefulSessions?: boolean
  readonly open: (
    script: ReadonlyArray<StepBackendScriptStep>,
  ) => Effect.Effect<
    {
      readonly backend: StepBackendShape
      readonly observed: Effect.Effect<ReadonlyArray<StepBackendObservedStep>>
    },
    { readonly _tag: string; readonly message: string },
    Scope.Scope
  >
}

/**
 * Runnable conformance suite for `StepBackend` (`ADR 0053`): verifies that any Tier 3 backend adapter upholds Tier 1 &
 * Tier 2's algebraic invariants under `interpretAgent`:
 * - `direct-answer`: streams deltas, preserves base system prompt, fires `.on()` observers, completes in 1 step
 * - `kleisli-outside-in`: composes `.aroundTool` outside-in (`outer(inner(tool))`) and records `ctx.refuse(...)` values
 * - `parallel-pair-order`: commits concurrent tool executions (`concurrency: 3`) in exact `calls[]` index order (`Law D3`)
 * - `view-orthogonality`: folds `EmitView` / `ctx.emitView` into `result.views` with 0 tokens added to prompts (`Law D5`)
 * - `progressive-prompts`: auto-loads matched `promptParts` at the prompt tail without mutating `system` and unlocks `loadPromptPart` (`Law D1–D2`)
 * - `step-cap-courtesy`: sends `stepCapNote` with `toolChoice: "none"` (`toolsCallable === false`) at `maxSteps`
 * - `multi-turn`: preserves session conversation history across turns when `result.session` is passed back
 *
 * @public
 */
export const stepBackendConformance = (
  subject: StepBackendSubject,
): ReadonlyArray<ConformanceCheck> => {
  const check = (
    id: string,
    name: string,
    script: ReadonlyArray<StepBackendScriptStep>,
    body: (
      backendLayer: Layer.Layer<StepBackend>,
      observed: Effect.Effect<ReadonlyArray<StepBackendObservedStep>>,
    ) => Effect.Effect<void, { readonly _tag: string; readonly message: string }, Scope.Scope>,
  ): ConformanceCheck => ({
    id,
    name,
    run: Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* subject.open(script)
        yield* body(Layer.succeed(StepBackend, opened.backend), opened.observed)
      }),
    ).pipe(unexpected(id)),
  })

  const proofsPart = definePromptPart({
    id: "proofs",
    summary: "Step-by-step proof verification rules.",
    instructions: "PROOF_RUBRIC_BODY: cite definitions on each deduction.",
    match: ({ request }) => /\bprove\b/i.test(request),
  })

  const hintsPart = definePromptPart({
    id: "socratic-hints",
    summary: "Socratic counterexample hints.",
    instructions: "SOCRATIC_HINTS_BODY: ask one small-number question.",
  })

  return [
    check(
      "direct-answer",
      "streams text deltas, sends system prompt, isolates .on() observers, and finishes in one step",
      [{ pieces: ["Pure ", "algebra!"] }],
      (backendLayer, observed) =>
        Effect.gen(function* () {
          const seenEvents: Array<string> = []
          const deltas: Array<string> = []
          const spec = agent("direct-greeter")
            .init({ prompts: { system: "Greet concisely." } })
            .on("TurnStarted", () => {
              seenEvents.push("started")
            })
            .on("TextDelta", ({ delta }) => {
              deltas.push(delta)
            })
            .on("TurnEnded", ({ outcome }) => {
              seenEvents.push(`ended:${outcome}`)
            })
            .loop(reactLoop({ maxSteps: 3 }))

          const res = yield* interpretAgent(spec, { message: "Hello!" }).pipe(Effect.provide(backendLayer))
          const steps = yield* observed
          yield* expect(
            "direct-answer",
            res.outcome === "completed" && res.text === "Pure algebra!" && res.steps === 1 && res.toolCalls === 0,
            `unexpected direct-answer result: ${show(res)}`,
          )
          yield* expect(
            "direct-answer",
            show(deltas) === show(["Pure ", "algebra!"]) && show(seenEvents) === show(["started", "ended:completed"]),
            `observers did not fire in order: ${show({ deltas, seenEvents })}`,
          )
          yield* expect(
            "direct-answer",
            (steps[0]?.promptText ?? "").includes("Greet concisely."),
            `system prompt missing from step 0: ${show(steps)}`,
          )
        }),
    ),

    check(
      "kleisli-outside-in",
      "composes .aroundTool outside-in and records ctx.refuse(...) as a failed tool result without throwing",
      [
        { pieces: [], calls: [{ name: "giveHint", params: { tier: 2, hint: "Try factoring." } }] },
        { pieces: [], calls: [{ name: "giveHint", params: { tier: 1, hint: "What divides both terms?" } }] },
        { pieces: ["Guided with tier 1."] },
      ],
      (backendLayer, observed) =>
        Effect.gen(function* () {
          const order: Array<string> = []
          const giveHint = defineTool("giveHint", {
            description: "Give a Socratic hint.",
            parameters: Schema.Struct({ tier: Schema.Number, hint: Schema.String }),
            success: Schema.String,
            execute: function* ({ tier, hint }) {
              order.push("handler")
              return `[T${tier}] ${hint}`
            },
          })

          const tutor = agent("kleisli-tutor")
            .init({
              tools: [giveHint],
              prompts: { system: "Escalate hints." },
              setup: function* () {
                return { allowedTier: 1 }
              },
            })
            // Inner wrapper
            .aroundTool("giveHint", function* (_call, next) {
              order.push("inner:in")
              const out = yield* next()
              order.push("inner:out")
              return out
            }, { label: "inner" })
            // Outer wrapper: enforces allowedTier via pure ctx.refuse(...) value
            .aroundTool("giveHint", function* (call, next, ctx) {
              order.push("outer:in")
              const st = yield* ctx.state.get
              if (call.params.tier > st.allowedTier) {
                order.push("outer:refused")
                return ctx.refuse(`Tier ${st.allowedTier} required first.`)
              }
              const out = yield* next()
              if (out._tag === "Executed") {
                yield* ctx.state.update((s) => ({ allowedTier: s.allowedTier + 1 }))
              }
              order.push("outer:out")
              return out
            }, { label: "outer" })
            .loop(reactLoop({ maxSteps: 5 }))

          const res = yield* interpretAgent(tutor, { message: "Help me factor." }).pipe(Effect.provide(backendLayer))
          const steps = yield* observed
          yield* expect(
            "kleisli-outside-in",
            show(order) ===
              show([
                "outer:in",
                "outer:refused",
                "outer:in",
                "inner:in",
                "handler",
                "inner:out",
                "outer:out",
              ]),
            `Kleisli outside-in order violated: ${show(order)}`,
          )
          yield* expect(
            "kleisli-outside-in",
            res.state.allowedTier === 2 && (steps[1]?.promptText ?? "").includes("Tier 1 required first."),
            `refusal or immutable state update did not propagate: ${show({ state: res.state, steps })}`,
          )
        }),
    ),

    check(
      "parallel-pair-order",
      "executes concurrent tool calls (concurrency: 3) and commits ToolResult records in exact calls[] order (Law D3)",
      [
        {
          pieces: [],
          calls: [
            { name: "inspectNode", params: { id: "slow-first", delayTicks: 3 } },
            { name: "inspectNode", params: { id: "mid-second", delayTicks: 1 } },
            { name: "inspectNode", params: { id: "fast-third", delayTicks: 0 } },
          ],
        },
        { pieces: ["Inspected all three in order."] },
      ],
      (backendLayer) =>
        Effect.gen(function* () {
          const inspectNode = defineTool("inspectNode", {
            description: "Inspect a canvas node.",
            parameters: Schema.Struct({ id: Schema.String, delayTicks: Schema.Number }),
            success: Schema.String,
            execute: function* ({ id, delayTicks }, ctx) {
              for (let t = 0; t < delayTicks; t += 1) {
                yield* ctx.effect(Effect.yieldNow)
              }
              return `node:${id}`
            },
          })

          const studio = agent("parallel-studio")
            .init({ tools: [inspectNode], prompts: { system: "Inspect nodes." } })
            .loop(
              customLoop({ maxSteps: 4 }, function* (step) {
                const reply = yield* step.infer(yield* step.assemblePrompt())
                if (reply.calls.length > 0) {
                  yield* step.executeTools(reply.calls, { concurrency: 3 })
                }
                const nextReply = yield* step.infer(yield* step.assemblePrompt())
                return yield* step.finish("completed", nextReply.text)
              }),
            )

          const res = yield* interpretAgent(studio, { message: "Inspect three nodes." }).pipe(
            Effect.provide(backendLayer),
          )
          const toolResults = res.records.flatMap((ev) =>
            ev.message !== undefined && ev.message._tag === "ToolResult" ? [String(ev.message.result)] : [])
          yield* expect(
            "parallel-pair-order",
            show(toolResults) === show(["node:slow-first", "node:mid-second", "node:fast-third"]),
            `concurrent tool results committed out of calls[] order: ${show(toolResults)}`,
          )
        }),
    ),

    check(
      "view-orthogonality",
      "folds EmitView and ctx.emitView into result.views (last-write-wins) without leaking view text into prompts (Law D5)",
      [
        { pieces: [], calls: [{ name: "patchLayer", params: { label: "v1" } }, { name: "patchLayer", params: { label: "v2" } }] },
        { pieces: ["Canvas updated."] },
      ],
      (backendLayer, observed) =>
        Effect.gen(function* () {
          const patchLayer = defineTool("patchLayer", {
            description: "Patch layer.",
            parameters: Schema.Struct({ label: Schema.String }),
            success: Schema.String,
            execute: function* ({ label }, ctx) {
              yield* ctx.emitView(ViewId.make("canvas-card"), {
                _tag: "Card",
                title: `Card:${label}`,
                body: `SECRET_UI_ONLY_MARKER_${label}`,
              })
              return `ok:${label}`
            },
          })

          const spec = agent("view-agent")
            .init({ tools: [patchLayer], prompts: { system: "Patch canvas." } })
            .loop(reactLoop({ maxSteps: 4 }))

          const res = yield* interpretAgent(spec, { message: "Patch v1 and v2." }).pipe(Effect.provide(backendLayer))
          const steps = yield* observed
          yield* expect(
            "view-orthogonality",
            res.views.length === 1 &&
              res.views[0]?.view._tag === "Card" &&
              res.views[0].view.title === "Card:v2",
            `viewsOf did not fold last-write-wins Card:v2: ${show(res.views)}`,
          )
          yield* expect(
            "view-orthogonality",
            !(steps[1]?.promptText ?? "").includes("SECRET_UI_ONLY_MARKER_"),
            `UI view leaked into LLM prompt context: ${show(steps[1]?.promptText)}`,
          )
        }),
    ),

    check(
      "progressive-prompts",
      "auto-loads matched promptParts at tail without mutating system and unlocks additional parts via loadPromptPart",
      [
        { pieces: [], calls: [{ name: LOAD_PROMPT_PART, params: { part: "socratic-hints" } }] },
        { pieces: ["Assume sqrt(2) = p/q."] },
      ],
      (backendLayer, observed) =>
        Effect.gen(function* () {
          const spec = agent("progressive-tutor")
            .init({
              prompts: {
                system: "You are a Socratic math tutor.",
                parts: kitPromptParts([proofsPart, hintsPart]),
              },
            })
            .loop(reactLoop({ maxSteps: 4 }))

          const res = yield* interpretAgent(spec, { message: "Help me prove sqrt(2) is irrational." }).pipe(
            Effect.provide(backendLayer),
          )
          const steps = yield* observed
          const p0 = steps[0]?.promptText ?? ""
          const p1 = steps[1]?.promptText ?? ""
          yield* expect(
            "progressive-prompts",
            (steps[0]?.offeredTools ?? []).includes(LOAD_PROMPT_PART) &&
              p0.includes("PROOF_RUBRIC_BODY") &&
              !p0.includes("SOCRATIC_HINTS_BODY"),
            `step 1 did not auto-load proofs while withholding socratic-hints: ${show(steps[0])}`,
          )
          yield* expect(
            "progressive-prompts",
            p1.includes("PROOF_RUBRIC_BODY") && p1.includes("SOCRATIC_HINTS_BODY") && res.outcome === "completed",
            `step 2 did not include loaded socratic-hints alongside proofs: ${show({ p1, res })}`,
          )
        }),
    ),

    check(
      "step-cap-courtesy",
      "sends stepCapNote with toolChoice none when maxSteps is reached and returns step-cap",
      [
        { pieces: [], calls: [{ name: "tick", params: {} }] },
        { pieces: [], calls: [{ name: "tick", params: {} }] },
        { pieces: ["Stopped cleanly after 2 ticks."] },
      ],
      (backendLayer, observed) =>
        Effect.gen(function* () {
          const tick = defineTool("tick", {
            description: "Advance one tick.",
            parameters: Schema.Struct({}),
            success: Schema.String,
            execute: function* () {
              return "ticked"
            },
          })

          const spec = agent("capped-ticker")
            .init({ tools: [tick], prompts: { system: "Tick." } })
            .loop(reactLoop({ maxSteps: 2, stepCapNote: "Summarize ticks so far." }))

          const res = yield* interpretAgent(spec, { message: "Run ticks." }).pipe(Effect.provide(backendLayer))
          const steps = yield* observed
          yield* expect(
            "step-cap-courtesy",
            res.outcome === "step-cap" &&
              res.toolCalls === 2 &&
              res.text === "Stopped cleanly after 2 ticks." &&
              steps.length === 3 &&
              steps[2]?.toolsCallable === false &&
              (steps[2]?.promptText ?? "").includes("[Host note: Summarize ticks so far.]"),
            `stepCapNote courtesy summary failed: ${show({ res, steps })}`,
          )
        }),
    ),

    ...(subject.statefulSessions === false
      ? []
      : [
        check(
          "multi-turn",
          "preserves earlier conversation history when result.session is supplied to the next turn",
          [{ pieces: ["Hello, Ada!"] }, { pieces: ["Your name is Ada."] }],
          (backendLayer, observed) =>
            Effect.gen(function* () {
              const spec = agent("memory-chat")
                .init({ prompts: { system: "Remember names." } })
                .loop(reactLoop({ maxSteps: 3 }))

              const first = yield* interpretAgent(spec, { message: "My name is Ada." }).pipe(
                Effect.provide(backendLayer),
              )
              const sessionId = Option.getOrUndefined(first.session)
              yield* expect("multi-turn", sessionId !== undefined, `missing session id: ${show(first)}`)

              const second = yield* interpretAgent(spec, {
                message: "What is my name?",
                ...(sessionId === undefined ? {} : { session: sessionId }),
              }).pipe(Effect.provide(backendLayer))
              const steps = yield* observed
              yield* expect(
                "multi-turn",
                second.text === "Your name is Ada." && (steps[1]?.promptText ?? "").includes("My name is Ada."),
                `second turn missed first turn context: ${show({ second, steps })}`,
              )
            }),
        ),
      ]),
  ]
}
