import { Clock, Effect, Layer, Random, Schema } from "effect"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { WorkspaceError } from "../domain/Errors.js"
import { FactoryRun } from "../domain/FactoryRun.js"
import { RunSink } from "../ports/RunSink.js"

/** Persists each run atomically as Schema-encoded JSON under `dir` — the artifact is
 *  self-describing (decode it back with the same schema). */
export const makeFileRunSink = (dir: string): Layer.Layer<RunSink> =>
  Layer.succeed(RunSink, {
    persist: Effect.fn("foundry.persist_run")(function* (run) {
      const encoded = yield* Schema.encodeEffect(FactoryRun)(run).pipe(
        Effect.mapError(
          (parseError) => new WorkspaceError({ message: `artifact encode failed: ${parseError.message}` }),
        ),
      )
      const stamp = yield* Clock.currentTimeMillis
      const nonce = (yield* Random.nextIntBetween(0, 0xffffff)).toString(16).padStart(6, "0")
      const file = path.join(dir, `${run.id}.json`)
      const temp = path.join(dir, `.${run.id}.${stamp}-${nonce}.tmp`)
      return yield* Effect.tryPromise({
        try: async () => {
          await fs.mkdir(dir, { recursive: true })
          await fs.writeFile(temp, `${JSON.stringify(encoded, null, 2)}\n`, { flag: "wx" })
          await fs.rename(temp, file)
          return file
        },
        catch: (cause) => new WorkspaceError({ message: "artifact write failed", cause }),
      }).pipe(
        Effect.onError(() =>
          Effect.tryPromise({
            try: () => fs.rm(temp, { force: true }),
            catch: (cause) => new WorkspaceError({ message: "temporary artifact cleanup failed", cause }),
          }).pipe(Effect.ignore({ log: "Debug", message: "temporary run artifact was not there to remove" })),
        ),
      )
    }),
  })
