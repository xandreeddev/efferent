// Lesson 21's engine.ts: Tier 3 `StepBackend` module (`ADR 0053`). By default it
// exports `nativeStepBackend`; Step 5's experiments swap `makeBackend` to an
// async Promise driver (`promiseForeignStepBackend`), wrap it in durable
// checkpoint replay (`durableReplayStepBackend` + `inMemoryStepCheckpoints`),
// or break an invariant caught by `stepBackendConformance`, all without
// changing `definition.ts`, `skills.ts`, `tools.ts`, `memory.ts` or `agent.ts`.

/** Read-only: what engine.ts imports (including what Step 5's experiments use). */
export const ENGINE_IMPORTS = `import { Context, Effect, Layer, Predicate, Ref, Stream } from "effect"
import { LanguageModel, Prompt, Tool, Toolkit } from "effect/ai"
import {
  durableReplayStepBackend,
  DurableRunId,
  inMemoryStepCheckpoints,
  nativeStepBackend,
  promiseForeignStepBackend,
  StepBackend,
  StepCheckpointStore,
} from "@xandreed/sdk"`

/** Everything before the editable part. */
export const ENGINE_HEADER = `${ENGINE_IMPORTS}\n\n`

/** What the learner edits: the Tier 3 StepBackend factory and layer. */
export const DEFAULT_ENGINE = `// Tier 3: the step backend that runs AssemblePrompt, Infer, ExecuteTools and DrainSteers.
// Swap makeBackend in Step 5 without changing definition.ts, skills.ts, tools.ts or agent.ts.
export const makeBackend = () => nativeStepBackend

export const backendLive = makeBackend()`

/** The whole file as the learner reads it. */
export const engineDocumentOf = (engine: string): string => `${ENGINE_HEADER}${engine}\n`

/** The same file as a module a test can compile: types the Promise driver's locals when present. */
export const engineModuleOf = (engine: string): string => `${ENGINE_HEADER}
import type { ModelToolCall } from "@xandreed/sdk"

${engine
  .replace(
    "const services = yield* Effect.context()",
    "const services = yield* Effect.context<LanguageModel.LanguageModel>()",
  )
  .replace(
    "const toolCalls = []",
    "const toolCalls: Array<ModelToolCall> = []",
  )}\n`

/** The editable part as the page runs it: statements, without `export`. */
export const engineBodyOf = (engine: string): string => engine.replace(/^export /gm, "")
