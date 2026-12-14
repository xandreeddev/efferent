import { isAbsolute, join } from "node:path"
import { Config, ConfigProvider, Effect, Layer, Schema } from "effect"
import { DEFAULT_FOCUS } from "./file-group.entity.js"
import { DIGEST_LIMITS } from "./log-digest.entity.js"
import { DEFAULT_BUDGET_TOKENS } from "./prepare-review.entity.js"
import { gatewayTurns, reviewLayers } from "./review-host.adapter.js"
import { DEFAULT_BUDGET, DEFAULT_MAX_COST, DEFAULT_REVIEW_MODEL, HAIKU_REVIEW_MODEL } from "./review-model.entity.js"
import type { ReviewModel } from "./review-model.entity.js"
import { ReviewSummaryError, SafeReviewConfig } from "./review-summary.entity.js"
import type { SafeReviewOptions } from "./review-summary.entity.js"
import { summarizeReview } from "./review-summary.entity.functions.js"
import { DEFAULT_MAX_STEPS } from "./review-turn.entity.js"
import { DEFAULT_CLOSING_RESERVE, DEFAULT_GROUP_OPTIONS, DEFAULT_TURNS, DEFAULT_VERIFY_CONCURRENCY, DEFAULT_VERIFY_STEPS } from "./review.entity.js"
import type { ReviewOptions } from "./review.entity.js"
import { reviewPullRequest } from "./review.usecase.js"
import { VALIDATION_TIMES } from "./validations.entity.js"

/** One current head, stock prompts and groups, no commands or repository skills. Keep room for verification. */
export const readOnlyOptions = (model: ReviewModel, total: number): ReviewOptions => ({
  prepare: {
    at: { _tag: "Head" }, skills: { _tag: "Off" }, run: [], validate: false, workflows: [],
    budgetTokens: DEFAULT_BUDGET_TOKENS, limits: DIGEST_LIMITS,
    timeoutMs: VALIDATION_TIMES.commandTimeoutMs, budgetMs: VALIDATION_TIMES.budgetMs,
  },
  focus: DEFAULT_FOCUS, turns: DEFAULT_TURNS,
  turn: { maxSteps: DEFAULT_MAX_STEPS, reserve: DEFAULT_CLOSING_RESERVE },
  groups: DEFAULT_GROUP_OPTIONS, effort: { find: "default", check: "default" }, finder: "candidates", vote: false,
  verify: true, verifyConcurrency: DEFAULT_VERIFY_CONCURRENCY, verifySteps: DEFAULT_VERIFY_STEPS,
  budget: { total, find: total * DEFAULT_BUDGET.find / DEFAULT_BUDGET.total, verify: total * DEFAULT_BUDGET.verify / DEFAULT_BUDGET.total },
  model: model.model,
  price: { input: model.price.input, output: model.price.output, maxOutputTokens: model.maxOutputTokens, bytesPerToken: model.bytesPerToken },
})

/** Give gh and git their login and executable paths only. The gateway key stays with the model. */
export const forgeEnvironment = (env: SafeReviewOptions["env"]): Readonly<Record<string, string>> => {
  const names = ["PATH", "HOME", "XDG_CONFIG_HOME", "GH_CONFIG_DIR", "GH_TOKEN", "GITHUB_TOKEN"]
  return Object.fromEntries(names.flatMap((name) => {
    const value = env[name]
    return value === undefined ? [] : [[name, value]]
  }))
}

/**
 * Run a live review only when an operator supplies the provider key, host environment and an absolute output root.
 * The model choice names a stock configuration. User-supplied commands, URLs and provider parameters never enter it.
 */
export const runSafeReview = Effect.fn("review.run_safe")(function* ({ env, ...raw }: SafeReviewOptions) {
  const config = yield* Schema.decodeUnknownEffect(SafeReviewConfig)(raw, { onExcessProperty: "error" }).pipe(
    Effect.mapError((cause) => new ReviewSummaryError({ reason: "config", message: "Expected owner/repository, a positive pull number, a supported model and a budget above $0 and at most $10.", cause })),
  )
  if (!isAbsolute(config.outputDir)) return yield* Effect.fail(new ReviewSummaryError({ reason: "config", message: "The review output directory must be absolute." }))
  const model = config.model === "claude" ? HAIKU_REVIEW_MODEL : DEFAULT_REVIEW_MODEL
  const key = env[model.keyVariable]?.trim()
  const provider = ConfigProvider.fromEnv({ env: key ? { [model.keyVariable]: key } : {} })
  const apiKey = yield* Config.Redacted(model.keyVariable).parse(provider).pipe(
    Effect.mapError((cause) => new ReviewSummaryError({ reason: "config", message: `A live review needs ${model.keyVariable}.`, cause })),
  )
  const options = readOnlyOptions(model, config.maxCost ?? DEFAULT_MAX_COST)
  const roots = { cache: join(config.outputDir, "cache"), records: join(config.outputDir, "records") }
  const sources = reviewLayers(config.repo, roots, { cwd: "/", env: forgeEnvironment(env) })
  const layers = gatewayTurns(model, apiKey, options).pipe(Layer.provideMerge(sources))
  const report = yield* reviewPullRequest(config.repo, config.number, options).pipe(
    Effect.provide(layers),
    Effect.mapError((cause) => new ReviewSummaryError({ reason: "run", message: "The review could not run. Check access to the pull request, git and gh, and the output directory outside any repository.", cause })),
  )
  return summarizeReview(report)
})
