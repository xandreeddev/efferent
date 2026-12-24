// Lesson 21, "Portable agents": Efferent's 3-Tier Free-Algebra Architecture
// (`ADR 0053`). Tier 1 (`definition.ts`) defines `assistant` over Lesson 6's
// `calculator` and `show` (`ctx.emitView`) plus Lesson 10's `units` and `haiku`
// skills, hybrid progressive `promptParts` (`table-layout` auto-matched on
// "table", `concise-bullets` pulled on demand via `loadPromptPart`), an
// `.aroundTool` Kleisli status interceptor, `reactLoop`, and `inspectAgent`.
// Tier 2 (`agent.ts`) folds `assistant` via `interpretAgent` over Tier 3
// (`engine.ts`: `nativeStepBackend`, swapped to `promiseForeignStepBackend` or
// `durableReplayStepBackend`, and verified by `stepBackendConformance`).
import { Context, Effect, Layer, Match, Option, Predicate, Ref, Result, Schema, Scope, Stream } from "effect"
import { AiError, LanguageModel, Prompt, Tool, Toolkit } from "effect/ai"
import type { Response } from "effect/ai"
import { CONVERSATION_VOCABULARY, Core, kernel, messageOf, readJournal, turnStartedEvent, vocabularyOf } from "@xandreed/core"
import {
  agent,
  definePromptPart,
  defineSkill,
  defineTool,
  durableReplayStepBackend,
  DurableRunId,
  flatMemory,
  freerToolkit,
  inMemoryStepCheckpoints,
  inProcessJournal,
  inspectAgent,
  interpretAgent,
  Memory,
  nativeStepBackend,
  paired,
  promiseForeignStepBackend,
  promptMessage,
  promptParts,
  reactLoop,
  sessions,
  skills,
  StepBackend,
  stepBackendConformance,
  StepCheckpointStore,
  ViewId,
} from "@xandreed/sdk"
import type { StepBackendObservedStep, StepBackendScriptStep } from "@xandreed/sdk"
import { named, programOf, run, runStatements } from "../../evaluate.ts"
import type { Lesson, LessonControl, LessonKit, PageParts, Sources } from "../../lesson.ts"
import { Chat } from "../../page-chat.ts"
import { CHAT } from "../tools/chat.source.ts"
import { DEFAULT_MEMORY, MEMORY_INTRO, memoryDocumentOf } from "../tools/memory.source.ts"
import { BAD_RENDER_TOOLS_LIST } from "../render/lesson.ts"
import { DEFAULT_TOOLS, isDefinedToolsList, TOOLS_HEADER, TOOLS_IMPORTS, toolsBodyOf, toolsDocumentOf } from "../render/tools.source.ts"
import { isSkillSet } from "../skills/lesson.ts"
import { DEFAULT_SKILLS, SKILLS_HEADER, SKILLS_IMPORTS, skillsBodyOf, skillsDocumentOf } from "../skills/skills.source.ts"
import { DEFAULT_AGENT, documentOf, HEADER, IMPORTS } from "./agent.source.ts"
import { brokenBackend, durableBackend, promiseBackend, readMaxSteps, readSystem, writeMaxSteps, writeSystem } from "./config-edit.ts"
import { DEFAULT_DEFINITION, DEFINITION_HEADER, DEFINITION_IMPORTS, definitionBodyOf, definitionDocumentOf } from "./definition.source.ts"
import { DEFAULT_ENGINE, ENGINE_HEADER, ENGINE_IMPORTS, engineBodyOf, engineDocumentOf } from "./engine.source.ts"

const memoryNames = { Effect, Layer, Option, CONVERSATION_VOCABULARY, messageOf, vocabularyOf, readJournal, Memory, paired, promptMessage }
const toolsNames = { Effect, Schema, defineTool, ViewId }
const skillsNames = (tools: unknown) => ({ Schema, Toolkit, defineSkill, defineTool, freerToolkit, skills, tools })
const definitionNames = (skillSet: unknown) => ({ agent, definePromptPart, inspectAgent, promptParts, reactLoop, Chat, skillSet })
const engineNames = {
  Context, Effect, Layer, Predicate, Ref, Stream,
  LanguageModel, Prompt, Tool, Toolkit,
  durableReplayStepBackend, DurableRunId, inMemoryStepCheckpoints,
  nativeStepBackend, promiseForeignStepBackend, StepBackend, StepCheckpointStore,
}

const isAgentSpec = (value: unknown): boolean =>
  Predicate.isTagged(value, "AgentSpec") && typeof named(value, "instantiate") === "function"

export const evaluateEngine = (
  sources: Sources,
): Result.Result<{ readonly backendLive: unknown; readonly makeBackend: unknown }, string> =>
  Result.flatMap(
    runStatements("engine.ts did not run: ", engineBodyOf(sources.engine ?? ""), "{ backendLive, makeBackend }", engineNames),
    (evaluated) => {
      const backendLive = named(evaluated, "backendLive")
      const makeBackend = named(evaluated, "makeBackend")
      if (!Layer.isLayer(backendLive)) {
        return Result.fail("engine.ts did not run: backendLive is not a layer. It should be makeBackend(), or nativeStepBackend.")
      }
      if (typeof makeBackend !== "function") {
        return Result.fail("engine.ts did not run: makeBackend is not a function. It should be () => nativeStepBackend.")
      }
      return Result.succeed({ backendLive, makeBackend })
    },
  )

export const evaluateLesson = (sources: Sources, parts: PageParts): Result.Result<Effect.Effect<unknown, unknown>, string> =>
  Result.flatMap(run("memory.ts did not run: ", sources.memory ?? "", memoryNames), (memory) => {
    if (!Layer.isLayer(memory)) return Result.fail("memory.ts did not run: flatMemory is not a layer. It should be Layer.succeed(Memory, …).")
    return Result.flatMap(runStatements("tools.ts did not run: ", toolsBodyOf(sources.tools ?? ""), "tools", toolsNames), (tools) => {
      if (!isDefinedToolsList(tools)) return Result.fail(BAD_RENDER_TOOLS_LIST)
      return Result.flatMap(runStatements("skills.ts did not run: ", skillsBodyOf(sources.skills ?? ""), "{ baseLive, skillSet, unitsLive }", skillsNames(tools)), (madeSkills) => {
        const baseLive = named(madeSkills, "baseLive")
        const skillSet = named(madeSkills, "skillSet")
        const unitsLive = named(madeSkills, "unitsLive")
        if (!isSkillSet(skillSet)) return Result.fail("skills.ts did not run: skillSet is not a skill set. It should be skills(base.toolkit, units, haiku).")
        if (!Layer.isLayer(baseLive)) return Result.fail("skills.ts did not run: baseLive is not a layer. It should be base.handlers, from freerToolkit(...tools).")
        if (!Layer.isLayer(unitsLive)) return Result.fail("skills.ts did not run: unitsLive is not a layer. It should be unitTools.handlers, from freerToolkit(convert).")
        return Result.flatMap(runStatements("definition.ts did not run: ", definitionBodyOf(sources.definition ?? ""), "assistant", definitionNames(skillSet)), (assistant) => {
          if (!isAgentSpec(assistant)) {
            return Result.fail('definition.ts did not run: assistant is not an agent specification. It should be agent("assistant").init(…).loop(…).')
          }
          return Result.flatMap(evaluateEngine(sources), ({ backendLive }) => {
            const agentNames = {
              Effect, Stream,
              Core, turnStartedEvent,
              interpretAgent,
              Chat,
              kernel: parts.kernel, inProcessJournal: parts.inProcessJournal, sessions: parts.sessions, chatOn: parts.chatOn,
              flatMemory: parts.watchMemory(memory),
              assistant, backendLive, baseLive, skillSet, unitsLive,
              pane: parts.pane, model: parts.model,
            }
            return Result.flatMap(runStatements("agent.ts did not run: ", sources.agent ?? "", "main", agentNames), programOf)
          })
        })
      })
    })
  })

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

/** Run all seven checks of `stepBackendConformance` over the `makeBackend` factory `engine.ts` defines. */
const backendKit: LessonKit["checks"] = (sources) =>
  Result.map(evaluateEngine(sources), () =>
    stepBackendConformance({
      open: (script) => Effect.gen(function* () {
        const { model, observed } = yield* observedModel(script)
        const kitStack = Layer.mergeAll(flatMemory, model).pipe(
          Layer.provideMerge(sessions()),
          Layer.provideMerge(inProcessJournal()),
          Layer.provideMerge(kernel()),
        )
        const buildEffect = Result.flatMap(
          runStatements(
            "engine.ts did not run: ",
            engineBodyOf(sources.engine ?? ""),
            "Layer.build(Layer.provide(makeBackend(), __kitStack))",
            { ...engineNames, __kitStack: kitStack },
          ),
          programOf,
        )
        if (Result.isFailure(buildEffect)) {
          return yield* Effect.fail({ _tag: "KitBuildFailed", message: buildEffect.failure })
        }
        const scope = yield* Effect.scope
        const built = yield* Effect.orDie(Effect.provideService(buildEffect.success, Scope.Scope, scope))
        if (!Context.isContext(built)) {
          return yield* Effect.fail({ _tag: "KitBuildFailed", message: "makeBackend() did not build an Effect Context" })
        }
        const backendOpt = Context.getOption(built, StepBackend)
        if (Option.isNone(backendOpt)) {
          return yield* Effect.fail({ _tag: "KitBuildFailed", message: "makeBackend() did not provide StepBackend" })
        }
        return { backend: backendOpt.value, observed }
      }),
    }))

const control = (file: string, read: LessonControl["read"], write: LessonControl["write"]): LessonControl => ({ file, read, write })

export const portableAgents: Lesson = {
  slug: "portable-agents",
  files: [
    {
      id: "definition", label: "definition.ts", defaultText: DEFAULT_DEFINITION, documentOf: definitionDocumentOf,
      editableFrom: DEFINITION_HEADER.length, formatPrefix: "",
      sections: [{ id: "imports", label: "imports", range: () => ({ from: 0, to: DEFINITION_IMPORTS.length }) }], folded: [], readOnly: false,
    },
    {
      id: "engine", label: "engine.ts", defaultText: DEFAULT_ENGINE, documentOf: engineDocumentOf,
      editableFrom: ENGINE_HEADER.length, formatPrefix: "",
      sections: [{ id: "imports", label: "imports", range: () => ({ from: 0, to: ENGINE_IMPORTS.length }) }], folded: ["imports"], readOnly: false,
    },
    {
      id: "agent", label: "agent.ts", defaultText: DEFAULT_AGENT, documentOf,
      editableFrom: HEADER.length, formatPrefix: "",
      sections: [{ id: "imports", label: "imports", range: () => ({ from: 0, to: IMPORTS.length }) }], folded: ["imports"], readOnly: false,
    },
    {
      id: "skills", label: "skills.ts", defaultText: DEFAULT_SKILLS, documentOf: skillsDocumentOf,
      editableFrom: SKILLS_HEADER.length, formatPrefix: "",
      sections: [{ id: "imports", label: "imports", range: () => ({ from: 0, to: SKILLS_IMPORTS.length }) }], folded: ["imports"], readOnly: false,
    },
    {
      id: "tools", label: "tools.ts", defaultText: DEFAULT_TOOLS, documentOf: toolsDocumentOf,
      editableFrom: TOOLS_HEADER.length, formatPrefix: "",
      sections: [{ id: "imports", label: "imports", range: () => ({ from: 0, to: TOOLS_IMPORTS.length }) }], folded: ["imports"], readOnly: false,
    },
    {
      id: "memory", label: "memory.ts", defaultText: DEFAULT_MEMORY, documentOf: memoryDocumentOf,
      editableFrom: MEMORY_INTRO.length, formatPrefix: "const flatMemory = ",
      sections: [], folded: [], readOnly: false,
    },
    {
      id: "chat", label: "chat.ts", defaultText: "", documentOf: () => CHAT,
      editableFrom: 0, formatPrefix: "", sections: [], folded: [], readOnly: true,
    },
  ],
  mainFile: "definition",
  chips: [
    "What is 144 / 12?",
    "Show a table of squares to 4.",
    "How far is 5 km in miles?",
    "Load prompt part concise-bullets.",
  ],
  three: [
    "What is 144 / 12?",
    "Show a table of squares to 4.",
    "How far is 5 km in miles?",
  ],
  fill: [
    "What is 6 * 7?",
    "Show a table of cubes to 3.",
    "How far is 10 miles in km?",
    "What did I say earlier?",
  ],
  controls: {
    maxSteps: control("definition", readMaxSteps, (source, value) => writeMaxSteps(source, Number(value))),
    system: control("definition", readSystem, (source, value) => writeSystem(source, String(value))),
  },
  experiments: {
    "promise-backend": { file: "engine", apply: promiseBackend },
    "durable-backend": { file: "engine", apply: durableBackend },
    "broken-backend": { file: "engine", apply: brokenBackend },
  },
  evaluate: evaluateLesson,
  kits: { backend: { checks: backendKit } },
}
