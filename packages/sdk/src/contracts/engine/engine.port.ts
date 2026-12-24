import { Context } from "effect"
import type { Effect } from "effect"
import type { Tool } from "effect/ai"
import type {
  AgentDefinition,
  AgentEngineError,
  AgentRunInput,
  AgentRunResult,
  AgentServices,
  OwnAgentTools,
} from "./engine.entity.js"

/**
 * Swappable turn-execution loop module for an `AgentDefinition` (`ADR 0053`).
 *
 * Separating `AgentDefinition` (typed `Toolkit` / progressive `SkillSet` capabilities) from the configured loop module
 * (`kernelEngine({ system, promptParts, maxSteps, stepCapNote })`, a custom domain loop, or an adapter around another
 * agent framework via `bridgeAgent` and `promiseToolsOf`) lets a host or `@xandreed/evals` suite swap loops, base
 * prompts, or progressive `promptParts` without changing a single tool, skill, approval, UI view (`showView`),
 * workspace guard, or `aroundTools` wrapper. `agentEngineConformance` is the contract as runnable checks.
 *
 * @public
 */
export class AgentEngine extends Context.Service<AgentEngine, {
  /** Execute one turn of `agent` for `input.message` and return its text, steps, tool-call count, views and records. */
  readonly run: <Tools extends Record<string, Tool.Any>>(
    agent: AgentDefinition<Tools> & OwnAgentTools<Tools>,
    input: AgentRunInput<Tools>,
  ) => Effect.Effect<AgentRunResult, AgentEngineError, AgentServices<Tools>>
}>()("@xandreed/sdk/AgentEngine") {}
