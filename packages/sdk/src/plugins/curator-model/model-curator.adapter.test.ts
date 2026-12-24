import { describe, expect, test } from "bun:test"
import { Context, Effect, Layer, Result } from "effect"
import { Curator, curatorConformance, modelCurator, scriptedModel } from "../../index.js"
import { SourceId } from "../../contracts/knowledge/knowledge.entity.js"

describe("modelCurator", () => {
  test("passes curatorConformance over a scripted model", async () => {
    const checks = curatorConformance({
      open: Effect.gen(function* () {
        const { model } = yield* scriptedModel([
          { _tag: "Answers", pieces: ['{"entities":[],"aliases":[],"memories":[],"restates":[],"forget":[]}'] },
          { _tag: "Answers", pieces: ['  {"entities":[],"aliases":[],"memories":[],"restates":[],"forget":[]}  '] },
        ])
        const built = yield* Layer.build(modelCurator().pipe(Layer.provide(model)))
        return Context.get(built, Curator)
      }),
    })
    for (const check of checks) {
      await Effect.runPromise(check.run)
    }
  })

  test("refuses blank model replies and maps model failures to CurationFailed", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { model } = yield* scriptedModel([
        { _tag: "Answers", pieces: ["   \n  "] },
        { _tag: "Fails", retryable: false },
      ])
      const curator = Context.get(yield* Layer.build(modelCurator().pipe(Layer.provide(model))), Curator)
      const job = { source: SourceId.make("s1"), attempt: 1, purpose: "extract" as const }

      const blank = yield* Effect.result(curator.curate({ prompt: "extract", job }))
      expect(Result.isFailure(blank) && blank.failure._tag === "CurationFailed").toBe(true)

      const failed = yield* Effect.result(curator.curate({ prompt: "extract", job }))
      expect(Result.isFailure(failed) && failed.failure._tag === "CurationFailed" && failed.failure.message.length > 0).toBe(true)
    })))
  })
})
