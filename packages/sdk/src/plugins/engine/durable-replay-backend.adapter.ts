import { Effect, Layer, Option, Ref } from "effect"
import { assistantMessage } from "@xandreed/core"
import { AgentEngineError } from "../../contracts/engine/engine.entity.js"
import { DurableRunId } from "../../contracts/engine/step-algebra.entity.js"
import { StepBackend } from "../../contracts/engine/step-backend.port.js"
import type {
  CommittedInferReceipt,
  CommittedToolsReceipt,
  DurableRunReceipts,
} from "../../contracts/engine/step-checkpoint.entity.js"
import { StepCheckpointStore } from "../../contracts/engine/step-checkpoint.port.js"

/**
 * Stock in-memory `StepCheckpointStore` (`Layer<StepCheckpointStore>`), passing `stepCheckpointStoreConformance`.
 *
 * @public
 */
export const inMemoryStepCheckpoints = (): Layer.Layer<StepCheckpointStore> =>
  Layer.effect(
    StepCheckpointStore,
    Effect.map(
      Ref.make<ReadonlyMap<string, DurableRunReceipts>>(new Map()),
      (storeRef) =>
        StepCheckpointStore.of({
          loadReceipts: Effect.fn("step_checkpoint.in_memory.load")(function* (runId) {
            const all = yield* Ref.get(storeRef)
            return all.get(runId) ?? { inferReceipts: [], toolReceipts: [] }
          }),

          putInferReceipt: Effect.fn("step_checkpoint.in_memory.put_infer")(function* (runId, receipt) {
            yield* Ref.update(storeRef, (current) => {
              const prev = current.get(runId) ?? { inferReceipts: [], toolReceipts: [] }
              const nextInfer = [
                ...prev.inferReceipts.filter((r) => r.stepSeq !== receipt.stepSeq),
                receipt,
              ].toSorted((a, b) => a.stepSeq - b.stepSeq)
              const nextMap = new Map(current)
              nextMap.set(runId, { ...prev, inferReceipts: nextInfer })
              return nextMap
            })
          }),

          putToolsReceipt: Effect.fn("step_checkpoint.in_memory.put_tools")(function* (runId, receipt) {
            yield* Ref.update(storeRef, (current) => {
              const prev = current.get(runId) ?? { inferReceipts: [], toolReceipts: [] }
              const nextTools = [
                ...prev.toolReceipts.filter((r) => r.stepSeq !== receipt.stepSeq),
                receipt,
              ].toSorted((a, b) => a.stepSeq - b.stepSeq)
              const nextMap = new Map(current)
              nextMap.set(runId, { ...prev, toolReceipts: nextTools })
              return nextMap
            })
          }),

          clearRun: Effect.fn("step_checkpoint.in_memory.clear")(function* (runId) {
            yield* Ref.update(storeRef, (current) => {
              if (!current.has(runId)) return current
              const nextMap = new Map(current)
              nextMap.delete(runId)
              return nextMap
            })
          }),
        }),
    ),
  )

const replayDivergedError = (kind: "Infer" | "ExecuteTools", stepSeq: number, expected: string, actual: string) =>
  new AgentEngineError({
    reason: "ReplayDiverged",
    message: `non-deterministic replay detected at ${kind}(step ${stepSeq}): expected fingerprint ${expected}, got ${actual}`,
  })

/**
 * Adapter B (`ADR 0053`, `Law D7`): higher-order durable crash-replay `StepBackend` decorator
 * (`Layer<StepBackend, never, StepCheckpointStore | StepBackend>`).
 *
 * Wraps any inner `StepBackend` (such as `nativeStepBackend` or `foreignStepBackend`) so an interrupted turn resumed
 * under the same `runId` fast-forwards committed `Infer` and `ExecuteTools` steps from `StepCheckpointStore` in memory
 * with zero duplicate LLM calls or tool side effects, verifying deterministic `opFingerprint` alignment at every step.
 *
 * @public
 */
export const durableReplayStepBackend = (options: {
  readonly runId: DurableRunId
}): Layer.Layer<StepBackend, never, StepCheckpointStore | StepBackend> =>
  Layer.effect(
    StepBackend,
    Effect.gen(function* () {
      const checkpoints = yield* StepCheckpointStore
      const innerBackend = yield* StepBackend
      const openStackRef = yield* Ref.make<
        ReadonlyArray<{ readonly runId: DurableRunId; readonly childSeq: Ref.Ref<number> }>
      >([])

      return StepBackend.of({
        openTurn: Effect.fn("step_backend.durable.open")(function* (init) {
          const activeStack = yield* Ref.get(openStackRef)
          const parentFrame = activeStack.at(-1)
          const activeRunId: DurableRunId =
            parentFrame === undefined
              ? options.runId
              : DurableRunId.make(
                `${parentFrame.runId}/sub-${yield* Ref.updateAndGet(parentFrame.childSeq, (n) => n + 1)}`,
              )
          const childSeq = yield* Ref.make(0)
          const thisFrame = { runId: activeRunId, childSeq }
          yield* Ref.update(openStackRef, (stack) => [...stack, thisFrame])
          yield* Effect.addFinalizer(() =>
            Ref.update(openStackRef, (stack) => stack.filter((frame) => frame !== thisFrame)),
          )

          const prior = yield* checkpoints.loadReceipts(activeRunId)
          const inferBySeq = new Map<number, CommittedInferReceipt>(
            prior.inferReceipts.map((r) => [r.stepSeq, r]),
          )
          const toolsBySeq = new Map<number, CommittedToolsReceipt>(
            prior.toolReceipts.map((r) => [r.stepSeq, r]),
          )
          const inner = yield* innerBackend.openTurn(init)

          return {
            ...inner,

            inferStep: Effect.fn("step_backend.durable.infer")(function* (input) {
              const hit = inferBySeq.get(input.stepSeq)
              if (hit !== undefined) {
                if (hit.opFingerprint !== input.opFingerprint) {
                  return yield* Effect.fail(
                    replayDivergedError("Infer", input.stepSeq, hit.opFingerprint, input.opFingerprint),
                  )
                }
                yield* inner.append(
                  assistantMessage(hit.text, {
                    toolCalls: hit.calls,
                    ...(Option.isSome(hit.usage) ? { usage: hit.usage.value } : {}),
                  }),
                )
                if (hit.text.length > 0) {
                  yield* input.onText(hit.text)
                }
                return {
                  text: hit.text,
                  calls: hit.calls,
                  usage: hit.usage,
                }
              }

              const liveReply = yield* inner.inferStep(input)
              const receipt: CommittedInferReceipt = {
                stepSeq: input.stepSeq,
                opFingerprint: input.opFingerprint,
                text: liveReply.text,
                calls: liveReply.calls,
                usage: liveReply.usage,
              }
              yield* checkpoints.putInferReceipt(activeRunId, receipt)
              inferBySeq.set(input.stepSeq, receipt)
              return liveReply
            }),

            executeToolsStep: Effect.fn("step_backend.durable.execute_tools")(function* (input) {
              const hit = toolsBySeq.get(input.stepSeq)
              if (hit !== undefined) {
                if (hit.opFingerprint !== input.opFingerprint) {
                  return yield* Effect.fail(
                    replayDivergedError("ExecuteTools", input.stepSeq, hit.opFingerprint, input.opFingerprint),
                  )
                }
                yield* Effect.forEach(hit.drafts, (draft) => inner.append(draft), {
                  concurrency: 1,
                  discard: true,
                })
                return hit.outcomes
              }

              const executed = yield* Effect.forEach(input.calls, input.executeOne, {
                concurrency: input.concurrency,
              })
              const drafts = executed.map((item) => item.draft)
              const outcomes = executed.map((item) => item.outcome)
              yield* Effect.forEach(drafts, (draft) => inner.append(draft), {
                concurrency: 1,
                discard: true,
              })
              const receipt: CommittedToolsReceipt = {
                stepSeq: input.stepSeq,
                opFingerprint: input.opFingerprint,
                outcomes,
                drafts,
              }
              yield* checkpoints.putToolsReceipt(activeRunId, receipt)
              toolsBySeq.set(input.stepSeq, receipt)
              return outcomes
            }),
          }
        }),
      })
    }),
  )
