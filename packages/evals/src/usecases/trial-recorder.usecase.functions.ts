import { Clock, Effect, Option, Ref, Semaphore } from "effect"
import { EvalPath } from "../domain/identity.entity.js"
import type { TranscriptEvent } from "../domain/transcript.entity.js"
import type { EvaluationRunStore } from "../ports/evaluation-store.port.js"
import type { TrialRecorder } from "../ports/trial-recorder.port.js"

/**
 * The writer owns one append buffer until settlement drains the lock and detaches it.
 * The initial trial keeps its empty transcript and a late callback can never reach the settled array.
 */
export const trialRecorder = Effect.fnUntraced(function* (id: EvalPath, store: EvaluationRunStore["Service"]) {
  const writer = yield* Semaphore.make(1)
  const active = yield* Ref.make(Option.some<Array<TranscriptEvent>>([]))
  const recorder: TrialRecorder["Service"] = {
    record: (kind, data) => Effect.uninterruptible(writer.withPermits(1)(Effect.gen(function* () {
      const buffer = yield* Ref.get(active)
      if (Option.isNone(buffer)) return
      const sequence = buffer.value.length
      const at = yield* Clock.currentTimeMillis
      const event = { id: EvalPath.make(`${id}/event/${sequence}`), sequence, at, kind, data }
      yield* store.appendTranscript(id, event)
      buffer.value.push(event)
    })))
  }
  const finish = writer.withPermits(1)(Effect.map(Ref.getAndSet(active, Option.none()), (buffer) =>
    Option.getOrElse(buffer, (): ReadonlyArray<TranscriptEvent> => [])))
  return { recorder, finish }
})
