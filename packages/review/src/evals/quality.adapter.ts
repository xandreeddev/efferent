import { readFile } from "node:fs/promises"
import { Effect, Option, Schema } from "effect"
import { argValue, defineEvaluationApp, EvaluationError } from "@xandreed/evals"
import { Adjudication, QualityBatch } from "./quality.entity.js"
import { blindReviews, scoreReviews } from "./quality.entity.functions.js"

const splitFlags = (args: ReadonlyArray<string>): ReadonlyArray<string> =>
  args.flatMap((arg) => {
    if (!arg.startsWith("--")) return [arg]
    const eq = arg.indexOf("=")
    return eq < 0 ? [arg] : [arg.slice(0, eq), arg.slice(eq + 1)]
  })

/** Operator-provided evidence only. A decode error can contain private claims, so keep it in the cause. */
const readEvidence = Effect.fnUntraced(function* <A>(rawArgs: ReadonlyArray<string>, flag: string, schema: Schema.Codec<A, unknown>) {
  const args = splitFlags(rawArgs)
  const path = argValue(flag, args)
  if (Option.isNone(path) || path.value.length === 0 || path.value.startsWith("--") || args.filter((arg) => arg === flag).length !== 1)
    return yield* Effect.fail(new EvaluationError({ code: "invalid", message: `Provide ${flag} once with a JSON file` }))
  const file = path.value
  const text = yield* Effect.tryPromise({
    try: (signal) => readFile(file, { encoding: "utf8", signal }),
    catch: (cause) => new EvaluationError({ code: "unavailable", message: `Cannot read ${flag}`, cause }),
  })
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
    Effect.mapError((cause) => new EvaluationError({ code: "invalid", message: `Invalid ${flag} evidence`, cause })))
})

/** A separate efferent-eval configuration so neither command opens any tuning or held-out fixture. */
export default defineEvaluationApp({
  id: "review-quality",
  suites: [], calibrations: [], runnables: [], graders: [], projections: [], environmentFor: {}, fingerprints: {},
  commands: {
    blind: Effect.fn("review_eval.blind")(function* (args) {
      return yield* Effect.fromResult(blindReviews(yield* readEvidence(args, "--batch", QualityBatch)))
    }),
    score: Effect.fn("review_eval.score")(function* (args) {
      const batch = yield* readEvidence(args, "--batch", QualityBatch)
      const labels = yield* readEvidence(args, "--judgments", Adjudication)
      return yield* Effect.fromResult(scoreReviews(batch, labels))
    }),
  },
})
