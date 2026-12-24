import { Context } from "effect"
import type { Effect, Scope } from "effect"
import type { AgentEngineError } from "./engine.entity.js"
import type { StepBackendTurn, StepBackendTurnInit } from "./step-backend.entity.js"

/**
 * Pluggable Tier 3 execution backend for `interpretAgent` (`ADR 0053`): decouples Tier 1 `AgentSpec` definitions and
 * Tier 2's Effect 4.0.7 Middle Runtime (supervision, `.on()` observers, `.around*()` Kleisli interceptors, hierarchical
 * `ModelSpend` sub-budgets, and `Subturn` orchestration) from the underlying storage and inference machinery
 * (`nativeStepBackend`, `durableReplayStepBackend`, `foreignStepBackend`, `simulatorStepBackend`).
 *
 * Expected turn outcomes (`completed`, `step-cap`, tool failures, and `onRefusal: "return"` budget refusals) are
 * returned as values; unrecoverable session, memory, or model failures fail with `AgentEngineError`.
 * `stepBackendConformance` is the contract as runnable checks.
 *
 * @public
 */
export class StepBackend extends Context.Service<StepBackend, {
  /** Open a scoped turn session, append the user's message (and any attachments), and return primitive step operations. */
  readonly openTurn: (
    init: StepBackendTurnInit,
  ) => Effect.Effect<StepBackendTurn, AgentEngineError, Scope.Scope>
}>()("@xandreed/sdk/StepBackend") {}
