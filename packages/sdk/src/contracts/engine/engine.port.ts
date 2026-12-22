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
 * Swappable turn-execution engine for an `AgentDefinition` (`ADR 0053`).
 *
 * Separating `AgentDefinition` (instructions, typed `Toolkit` / `SkillSet`, step policy) from `AgentEngine` (how a turn
 * executes) lets a host or an `@xandreed/evals` suite swap `kernelEngine`, a custom domain loop, or an adapter around
 * another agent framework without changing a single tool, skill, approval, UI view (`showView`), workspace guard, or
 * `aroundTools` wrapper. `agentEngineConformance` is the contract as runnable checks.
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
