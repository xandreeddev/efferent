// Lesson 21's engine.ts: how a turn of any AgentDefinition runs. It starts as
// the kernel's stock `kernelEngine`, and Step 5's experiment swaps it for an
// async loop over `bridgeAgent` and `promiseToolsOf` without changing
// definition.ts, skills.ts, tools.ts, memory.ts or agent.ts.

/** Read-only: what engine.ts imports (including what Step 5's async loop uses). */
export const ENGINE_IMPORTS = `import { Effect, Layer, Option, Predicate, Stream } from "effect"
import { LanguageModel, Prompt } from "effect/ai"
import { Sessions } from "@xandreed/core"
import {
  AgentEngine,
  AgentEngineError,
  bridgeAgent,
  kernelEngine,
  Memory,
  promiseToolsOf,
  stepCapNoteText,
} from "@xandreed/sdk"`

/** Everything before the editable part. */
export const ENGINE_HEADER = `${ENGINE_IMPORTS}\n\n`

/** What the learner edits: the layer providing AgentEngine. */
export const DEFAULT_ENGINE = `// How a turn runs: a layer for AgentEngine.
// Step 5 swaps this one line for an async loop over bridgeAgent without changing definition.ts.
export const engineLive = kernelEngine`

/** The whole file as the learner reads it. */
export const engineDocumentOf = (engine: string): string => `${ENGINE_HEADER}${engine}\n`

/** The same file as a module a test can compile: adds generic types when an engine is written by hand. */
export const engineModuleOf = (engine: string): string => `${ENGINE_HEADER}
import type { Tool } from "effect/ai"
import type { AgentDefinition, AgentRunInput, AgentServices, OwnAgentTools } from "@xandreed/sdk"

${engine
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
    '{ role: "user", content: extraNote }',
    '{ role: "user" as const, content: extraNote }',
  )}\n`

/** The editable part as the page runs it: statements, without `export`. */
export const engineBodyOf = (engine: string): string => engine.replace(/^export /gm, "")
