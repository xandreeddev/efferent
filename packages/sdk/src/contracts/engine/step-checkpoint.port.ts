import { Context } from "effect"
import type { Effect } from "effect"
import type { AgentEngineError } from "./engine.entity.js"
import type { DurableRunId } from "./step-algebra.entity.js"
import type {
  CommittedInferReceipt,
  CommittedToolsReceipt,
  DurableRunReceipts,
} from "./step-checkpoint.entity.js"

/**
 * Durable step-receipt store for `durableReplayStepBackend` (`ADR 0053`, `Law D7`): persists committed `Infer` and
 * `ExecuteTools` receipts keyed by `(runId, stepSeq)` so an interrupted turn resumes by replaying prior steps in memory
 * with zero duplicate LLM calls or tool side effects.
 *
 * `loadReceipts` returns empty arrays when `runId` has no prior checkpoints; `AgentEngineError` represents store IO
 * failures. `stepCheckpointStoreConformance` is the contract as runnable checks.
 *
 * @public
 */
export class StepCheckpointStore extends Context.Service<StepCheckpointStore, {
  /** Load all previously committed `Infer` and `ExecuteTools` receipts for `runId`. */
  readonly loadReceipts: (runId: DurableRunId) => Effect.Effect<DurableRunReceipts, AgentEngineError>
  /** Persist or replace the `Infer` receipt at `receipt.stepSeq` for `runId`. */
  readonly putInferReceipt: (
    runId: DurableRunId,
    receipt: CommittedInferReceipt,
  ) => Effect.Effect<void, AgentEngineError>
  /** Persist or replace the `ExecuteTools` receipt at `receipt.stepSeq` for `runId`. */
  readonly putToolsReceipt: (
    runId: DurableRunId,
    receipt: CommittedToolsReceipt,
  ) => Effect.Effect<void, AgentEngineError>
  /** Delete all stored receipts for `runId`. */
  readonly clearRun: (runId: DurableRunId) => Effect.Effect<void, AgentEngineError>
}>()("@xandreed/sdk/StepCheckpointStore") {}
