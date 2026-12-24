// Lesson 21's engine.ts: the configured loop module. It owns the fixed base
// system prompt, hybrid progressive `promptParts` (auto-loaded from history +
// request at the prompt tail, or pulled mid-turn via `loadPromptPart`),
// `maxSteps`, and `stepCapNote`. Step 5's experiment swaps `makeLoop` for an
// async Promise loop over `bridgeAgent` and `promiseToolsOf` without changing
// `definition.ts`, `skills.ts`, `tools.ts`, `memory.ts` or `agent.ts`.

/** Read-only: what engine.ts imports (including what Step 5's async loop uses). */
export const ENGINE_IMPORTS = `import { Effect, Layer, Option, Predicate, Stream } from "effect"
import { LanguageModel, Prompt } from "effect/ai"
import { Sessions } from "@xandreed/core"
import {
  AgentEngine,
  AgentEngineError,
  bridgeAgent,
  definePromptPart,
  kernelEngine,
  LoadPromptPart,
  LOAD_PROMPT_PART,
  Memory,
  promiseToolsOf,
  promptParts,
  stepCapNoteText,
} from "@xandreed/sdk"`

/** Everything before the editable part. */
export const ENGINE_HEADER = `${ENGINE_IMPORTS}\n\n`

/** What the learner edits: the configured loop module providing AgentEngine. */
export const DEFAULT_ENGINE = `// Progressive prompt sections: matching parts auto-load at the tail from (history, request),
// while unloaded parts show a 1-line index and can be pulled mid-turn via loadPromptPart.
const styleParts = promptParts(
  definePromptPart({
    id: "math-steps",
    summary: "Concise formatting rules for arithmetic and unit conversions.",
    instructions: "State numeric and unit results clearly in one short sentence.",
    match: ({ request }) => /\\b(what is|how far|km|miles)\\b/i.test(request),
  }),
  definePromptPart({
    id: "table-layout",
    summary: "Column guidelines when displaying tables with show.",
    instructions: "Use clear, short headers when presenting a table.",
  }),
)

export const loopOptions = {
  system:
    "You are a helpful assistant. Use a tool when it helps, then answer in one short sentence.",
  promptParts: styleParts,
  maxSteps: 5,
  stepCapNote: "Summarize what ran so far in one short sentence.",
}

// The loop module: swap makeLoop in Step 5 without changing definition.ts.
export const makeLoop = (options = loopOptions) => kernelEngine(options)
export const engineLive = makeLoop()`

/** The whole file as the learner reads it. */
export const engineDocumentOf = (engine: string): string => `${ENGINE_HEADER}${engine}\n`

/** The same file as a module a test can compile: adds generic types when an engine is written by hand. */
export const engineModuleOf = (engine: string): string => `${ENGINE_HEADER}
import type { Tool } from "effect/ai"
import type { AgentDefinition, AgentRunInput, AgentServices, LoopOptions, OwnAgentTools } from "@xandreed/sdk"

${engine
  .replace(
    "export const loopOptions = {",
    "export const loopOptions: LoopOptions = {",
  )
  .replace(
    "export const makeLoop = (options = loopOptions) =>",
    "export const makeLoop = (options: LoopOptions = loopOptions) =>",
  )
  .replace(
    "run: (agent, input) =>",
    "run: <Tools extends Record<string, Tool.Any>>(agent: AgentDefinition<Tools> & OwnAgentTools<Tools>, input: AgentRunInput<Tools>) =>",
  )
  .replace(
    "const services = yield* Effect.context()",
    "const services = yield* Effect.context<AgentServices<Tools>>()",
  )
  .replace(
    "const askModel = async (toolsCallable, extraNote) =>",
    "const askModel = async (toolsCallable: boolean, extraNote?: string) =>",
  )
  .replace(
    '{ role: "system", content: foreign.systemPrompt }',
    '{ role: "system" as const, content: foreign.systemPrompt }',
  )
  .replace(
    '{ role: "user", content: tailText }',
    '{ role: "user" as const, content: tailText }',
  )}\n`

/** The editable part as the page runs it: statements, without `export`. */
export const engineBodyOf = (engine: string): string => engine.replace(/^export /gm, "")
