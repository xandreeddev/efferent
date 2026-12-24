import { Effect, Option } from "effect"
import type { Context, Scope } from "effect"
import { toolResult } from "@xandreed/core"
import type { ConformanceCheck } from "@xandreed/core"
import { expect, show, unexpected } from "../conformance.entity.functions.js"
import { DurableRunId } from "./step-algebra.entity.js"
import type { StepCheckpointStore } from "./step-checkpoint.port.js"

type StepCheckpointShape = Context.Service.Shape<typeof StepCheckpointStore>

/**
 * Subject under test for `stepCheckpointStoreConformance`: opens a fresh `StepCheckpointStore` per check.
 *
 * @public
 */
export interface StepCheckpointStoreSubject {
  readonly open: Effect.Effect<
    StepCheckpointShape,
    { readonly _tag: string; readonly message: string },
    Scope.Scope
  >
}

/**
 * Runnable conformance checks for `StepCheckpointStore`:
 * - `empty-run`: an unknown `DurableRunId` returns empty `inferReceipts` and `toolReceipts`
 * - `roundtrip-receipts`: committed `Infer` and `ExecuteTools` receipts round-trip in `stepSeq` order and replace on retry
 * - `run-isolation`: receipts stored under one `DurableRunId` never leak into another `DurableRunId`
 * - `clear-run`: `clearRun(runId)` removes all receipts for `runId` while leaving sibling runs intact
 *
 * @public
 */
export const stepCheckpointStoreConformance = (
  subject: StepCheckpointStoreSubject,
): ReadonlyArray<ConformanceCheck> => {
  const check = (
    id: string,
    name: string,
    body: (store: StepCheckpointShape) => Effect.Effect<void, { readonly _tag: string; readonly message: string }, Scope.Scope>,
  ): ConformanceCheck => ({
    id,
    name,
    run: Effect.scoped(
      Effect.gen(function* () {
        const store = yield* subject.open
        yield* body(store)
      }),
    ).pipe(unexpected(id)),
  })

  return [
    check(
      "empty-run",
      "returns empty infer and tool receipt lists for a fresh DurableRunId",
      (store) =>
        Effect.gen(function* () {
          const loaded = yield* store.loadReceipts(DurableRunId.make("run-empty"))
          yield* expect(
            "empty-run",
            loaded.inferReceipts.length === 0 && loaded.toolReceipts.length === 0,
            `expected empty receipts, got: ${show(loaded)}`,
          )
        }),
    ),

    check(
      "roundtrip-receipts",
      "persists and replaces Infer and ExecuteTools receipts ordered by stepSeq",
      (store) =>
        Effect.gen(function* () {
          const runId = DurableRunId.make("run-roundtrip")
          yield* store.putInferReceipt(runId, {
            stepSeq: 2,
            opFingerprint: "fp_step2",
            text: "Done.",
            calls: [],
            usage: Option.some({ inputTokens: 20, outputTokens: 5 }),
          })
          yield* store.putInferReceipt(runId, {
            stepSeq: 1,
            opFingerprint: "fp_step1_v1",
            text: "Old",
            calls: [{ id: "c1", name: "ping", params: { n: 1 } }],
            usage: Option.none(),
          })
          // Overwrite stepSeq 1
          yield* store.putInferReceipt(runId, {
            stepSeq: 1,
            opFingerprint: "fp_step1_v2",
            text: "",
            calls: [{ id: "c1", name: "ping", params: { n: 2 } }],
            usage: Option.none(),
          })

          const draft = toolResult({ id: "c1", name: "ping" }, { ok: true }, false, { whole: false })
          yield* store.putToolsReceipt(runId, {
            stepSeq: 1,
            opFingerprint: "fp_tools1",
            outcomes: [{ _tag: "Executed", callId: "c1", name: "ping", output: { ok: true }, whole: false }],
            drafts: [draft],
          })

          const loaded = yield* store.loadReceipts(runId)
          yield* expect(
            "roundtrip-receipts",
            loaded.inferReceipts.length === 2 &&
              loaded.inferReceipts[0]?.stepSeq === 1 &&
              loaded.inferReceipts[0]?.opFingerprint === "fp_step1_v2" &&
              loaded.inferReceipts[1]?.stepSeq === 2,
            `unexpected inferReceipts: ${show(loaded.inferReceipts)}`,
          )
          yield* expect(
            "roundtrip-receipts",
            loaded.toolReceipts.length === 1 &&
              loaded.toolReceipts[0]?.stepSeq === 1 &&
              loaded.toolReceipts[0]?.outcomes[0]?._tag === "Executed",
            `unexpected toolReceipts: ${show(loaded.toolReceipts)}`,
          )
        }),
    ),

    check(
      "run-isolation",
      "isolates receipts strictly by DurableRunId",
      (store) =>
        Effect.gen(function* () {
          const runA = DurableRunId.make("run-alpha")
          const runB = DurableRunId.make("run-beta")
          yield* store.putInferReceipt(runA, {
            stepSeq: 1,
            opFingerprint: "fp_a",
            text: "Alpha",
            calls: [],
            usage: Option.none(),
          })
          const loadedB = yield* store.loadReceipts(runB)
          yield* expect(
            "run-isolation",
            loadedB.inferReceipts.length === 0 && loadedB.toolReceipts.length === 0,
            `receipts from run-alpha leaked into run-beta: ${show(loadedB)}`,
          )
        }),
    ),

    check(
      "clear-run",
      "clears all receipts for the target DurableRunId without disturbing other runs",
      (store) =>
        Effect.gen(function* () {
          const runA = DurableRunId.make("run-clear-a")
          const runB = DurableRunId.make("run-clear-b")
          yield* store.putInferReceipt(runA, {
            stepSeq: 1,
            opFingerprint: "fp_a",
            text: "Alpha",
            calls: [],
            usage: Option.none(),
          })
          yield* store.putInferReceipt(runB, {
            stepSeq: 1,
            opFingerprint: "fp_b",
            text: "Beta",
            calls: [],
            usage: Option.none(),
          })
          yield* store.clearRun(runA)

          const afterA = yield* store.loadReceipts(runA)
          const afterB = yield* store.loadReceipts(runB)
          yield* expect(
            "clear-run",
            afterA.inferReceipts.length === 0 && afterB.inferReceipts.length === 1 && afterB.inferReceipts[0]?.text === "Beta",
            `clearRun did not remove only runA: ${show({ afterA, afterB })}`,
          )
        }),
    ),
  ]
}
