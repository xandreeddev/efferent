// Lesson 21, "Portable agents": what an agent has (`defineAgent`) lives apart
// from the configured loop module that runs its turns (`engine.ts`: `system`,
// progressive `promptParts`, `maxSteps`, `stepCapNote`). The learner defines
// one capability-only agent over Lesson 6's `calculator` and `show`
// (`CurrentTurn`) plus Lesson 10's `units` and `haiku` skills, runs it on
// `kernelEngine(loopOptions)`, runs the eight-check `agentEngineConformance`
// kit over `engine.ts`, and swaps `makeLoop` for an async Promise loop over
// `bridgeAgent` and `promiseToolsOf` without changing `definition.ts`.
import { Context, Effect, Layer, Match, Option, Predicate, Ref, Result, Schema, Stream } from "effect"
import { AiError, LanguageModel, Prompt, Tool, Toolkit } from "effect/ai"
import type { Response } from "effect/ai"
import { CONVERSATION_VOCABULARY, Core, kernel, messageOf, readJournal, Sessions, turnStartedEvent, vocabularyOf } from "@xandreed/core"
import {
  AgentEngine,
  AgentEngineError,
  agentEngineConformance,
  bridgeAgent,
  CurrentTurn,
  defineAgent,
  definePromptPart,
  defineSkill,
  flatMemory,
  inProcessJournal,
  kernelEngine,
  LoadPromptPart,
  LOAD_PROMPT_PART,
  Memory,
  paired,
  progressEvent,
  promiseToolsOf,
  promptMessage,
  promptParts,
  sessions,
  showView,
  skills,
  stepCapNoteText,
  ViewData,
  ViewId,
} from "@xandreed/sdk"
import type { AgentDefinition, EngineObservedStep, EngineScriptStep, LoopOptions } from "@xandreed/sdk"
import { named, programOf, run, runStatements } from "../../evaluate.ts"
import type { Lesson, LessonControl, LessonKit, PageParts, Sources } from "../../lesson.ts"
import { Chat } from "../../page-chat.ts"
import { CHAT } from "../tools/chat.source.ts"
import { DEFAULT_MEMORY, MEMORY_INTRO, memoryDocumentOf } from "../tools/memory.source.ts"
import { DEFAULT_TOOLS, TOOLS_HEADER, TOOLS_IMPORTS, toolsBodyOf, toolsDocumentOf } from "../render/tools.source.ts"
import { DEFAULT_SKILLS, SKILLS_HEADER, SKILLS_IMPORTS, skillsBodyOf, skillsDocumentOf } from "../skills/skills.source.ts"
import { DEFAULT_AGENT, documentOf, HEADER, IMPORTS } from "./agent.source.ts"
import { dropAround, oneStepCap, promiseEngine, readMaxSteps, readSystem, writeMaxSteps, writeSystem } from "./config-edit.ts"
import { DEFAULT_DEFINITION, DEFINITION_HEADER, DEFINITION_IMPORTS, definitionBodyOf, definitionDocumentOf } from "./definition.source.ts"
import { DEFAULT_ENGINE, ENGINE_HEADER, ENGINE_IMPORTS, engineBodyOf, engineDocumentOf } from "./engine.source.ts"

const memoryNames = { Effect, Layer, Option, CONVERSATION_VOCABULARY, messageOf, vocabularyOf, readJournal, Memory, paired, promptMessage }
const toolsNames = { Effect, Schema, Tool, Toolkit, CurrentTurn, progressEvent, showView, ViewData, ViewId }
const skillsNames = (tools: unknown) => ({ Effect, Schema, Tool, Toolkit, defineSkill, skills, tools })
const definitionNames = (skillSet: unknown) => ({ defineAgent, skillSet })
const engineNames = {
  Effect, Layer, Option, Predicate, Stream, LanguageModel, Prompt, Toolkit, Sessions,
  AgentEngine, AgentEngineError, bridgeAgent, definePromptPart, kernelEngine, LoadPromptPart, LOAD_PROMPT_PART,
  Memory, promiseToolsOf, promptParts, stepCapNoteText,
}

type EngineLayer = Layer.Layer<AgentEngine, never, Sessions | Memory | LanguageModel.LanguageModel>

const isSkillSet = (value: unknown): boolean =>
  Predicate.isObject(value)
  && typeof named(value, "catalogue") === "string"
  && typeof named(value, "offered") === "function"
  && Layer.isLayer(named(value, "handlers"))
  && Predicate.hasProperty(named(value, "toolkit"), "tools")

const isAgentDefinition = (value: unknown): value is AgentDefinition<Record<string, Tool.Any>> =>
  Predicate.isObject(value)
  && Option.isOption(named(value, "name"))
  && Option.isOption(named(value, "catalogue"))
  && typeof named(value, "offered") === "function"

export const engineModulePartsOf = (
  sources: Sources,
): Result.Result<{ readonly engineLive: EngineLayer; readonly makeLoop: (options?: LoopOptions) => EngineLayer }, string> =>
  Result.flatMap(runStatements("engine.ts did not run: ", engineBodyOf(sources.engine ?? ""), "{ engineLive, makeLoop }", engineNames), (evaluated) => {
    const engineLive = named(evaluated, "engineLive")
    const makeLoop = named(evaluated, "makeLoop")
    if (!Layer.isLayer(engineLive)) {
      return Result.fail("engine.ts did not run: engineLive is not a layer. It should be makeLoop(), or kernelEngine(loopOptions).")
    }
    if (typeof makeLoop !== "function") {
      return Result.fail("engine.ts did not run: makeLoop is not a function. It should be (options = loopOptions) => kernelEngine(options).")
    }
    const checkFactory = (options?: LoopOptions): EngineLayer => {
      const built = (makeLoop as (opts?: LoopOptions) => unknown)(options)
      if (!Layer.isLayer(built)) {
        throw new Error("makeLoop(options) did not return a Layer<AgentEngine>")
      }
      return built as EngineLayer
    }
    return Result.succeed({
      engineLive: engineLive as EngineLayer,
      makeLoop: checkFactory,
    })
  })

export const evaluateLesson = (sources: Sources, parts: PageParts): Result.Result<Effect.Effect<unknown, unknown>, string> =>
  Result.flatMap(run("memory.ts did not run: ", sources.memory ?? "", memoryNames), (memory) => {
    if (!Layer.isLayer(memory)) return Result.fail("memory.ts did not run: flatMemory is not a layer. It should be Layer.succeed(Memory, …).")
    return Result.flatMap(runStatements("tools.ts did not run: ", toolsBodyOf(sources.tools ?? ""), "{ tools, toolsLive }", toolsNames), (madeTools) => {
      const tools = named(madeTools, "tools")
      const toolsLive = named(madeTools, "toolsLive")
      if (!Predicate.hasProperty(tools, "tools") || !Predicate.isObject(tools.tools)) {
        return Result.fail("tools.ts did not run: tools is not a toolkit. It should be Toolkit.make(calculator, show).")
      }
      if (!Layer.isLayer(toolsLive)) return Result.fail("tools.ts did not run: toolsLive is not a layer. It should be tools.toLayer({ … }).")
      return Result.flatMap(runStatements("skills.ts did not run: ", skillsBodyOf(sources.skills ?? ""), "{ skillSet, unitsLive }", skillsNames(tools)), (madeSkills) => {
        const skillSet = named(madeSkills, "skillSet")
        const unitsLive = named(madeSkills, "unitsLive")
        if (!isSkillSet(skillSet)) return Result.fail("skills.ts did not run: skillSet is not a skill set. It should be skills(tools, units, haiku).")
        if (!Layer.isLayer(unitsLive)) return Result.fail("skills.ts did not run: unitsLive is not a layer. It should be units.tools.toLayer({ … }).")
        return Result.flatMap(runStatements("definition.ts did not run: ", definitionBodyOf(sources.definition ?? ""), "assistant", definitionNames(skillSet)), (assistant) => {
          if (!isAgentDefinition(assistant)) {
            return Result.fail("definition.ts did not run: assistant is not an agent definition. It should be defineAgent({ name: \"assistant\", skills: skillSet }).")
          }
          return Result.flatMap(engineModulePartsOf(sources), ({ engineLive }) => {
            const agentNames = {
              Effect, Stream, Core, turnStartedEvent, AgentEngine, Chat,
              kernel: parts.kernel, inProcessJournal: parts.inProcessJournal, sessions: parts.sessions, chatOn: parts.chatOn,
              flatMemory: parts.watchMemory(memory),
              toolsLive, unitsLive, skillSet, assistant, engineLive,
              pane: parts.pane, model: parts.model,
            }
            return Result.flatMap(runStatements("agent.ts did not run: ", sources.agent ?? "", "main", agentNames), (main) => programOf(main))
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

/** Run all eight checks of `agentEngineConformance` over the `makeLoop` factory `engine.ts` defines. */
const engineKit: LessonKit["checks"] = (sources) =>
  Result.map(engineModulePartsOf(sources), ({ makeLoop }) =>
    agentEngineConformance({
      open: (script, kitLoopOptions) => Effect.gen(function* () {
        const { model, observed } = yield* observedModel(script)
        const stack = makeLoop(kitLoopOptions).pipe(
          Layer.provide(Layer.mergeAll(flatMemory, model)),
          Layer.provide(sessions()),
          Layer.provide(inProcessJournal()),
          Layer.provide(kernel()),
        )
        const built = yield* Effect.orDie(Layer.build(stack))
        return { engine: Context.get(built, AgentEngine), observed }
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
  mainFile: "engine",
  chips: [
    "What is 144 / 12?",
    "Show a table of squares to 4.",
    "How far is 5 km in miles?",
    "Load prompt part table-layout.",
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
    maxSteps: control("engine", readMaxSteps, (source, value) => writeMaxSteps(source, value)),
    system: control("engine", readSystem, (source, value) => writeSystem(source, String(value))),
  },
  experiments: {
    "promise-engine": { file: "engine", apply: promiseEngine },
    "drop-around": { file: "engine", apply: dropAround },
    "one-step-cap": { file: "engine", apply: oneStepCap },
  },
  evaluate: evaluateLesson,
  kits: { engine: { checks: engineKit } },
}
