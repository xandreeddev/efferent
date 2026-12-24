import type { Option } from "effect"
import type { StoredDraft, Usage } from "@xandreed/core"
import type { ModelToolCall } from "../turn/tool-call.entity.functions.js"
import type { StepToolOutcome } from "./step-algebra.entity.js"

/**
 * Memoized receipt of one committed `Infer` step stored in `StepCheckpointStore` (`durableReplayStepBackend`, `Law D7`).
 *
 * @public
 */
export interface CommittedInferReceipt {
  readonly stepSeq: number
  readonly opFingerprint: string
  readonly text: string
  readonly calls: ReadonlyArray<ModelToolCall>
  readonly usage: Option.Option<Usage>
}

/**
 * Memoized receipt of one committed `ExecuteTools` step stored in `StepCheckpointStore` (`durableReplayStepBackend`).
 *
 * @public
 */
export interface CommittedToolsReceipt {
  readonly stepSeq: number
  readonly opFingerprint: string
  readonly outcomes: ReadonlyArray<StepToolOutcome>
  readonly drafts: ReadonlyArray<StoredDraft>
}

/**
 * Snapshot of all committed step receipts for a `DurableRunId`.
 *
 * @public
 */
export interface DurableRunReceipts {
  readonly inferReceipts: ReadonlyArray<CommittedInferReceipt>
  readonly toolReceipts: ReadonlyArray<CommittedToolsReceipt>
}
