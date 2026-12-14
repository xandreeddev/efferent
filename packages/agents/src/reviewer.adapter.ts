import { Effect, Layer, Match } from "effect"
import { decodeReviewSummary, inspectDiff, ReviewSummaryError, runReviewDemo, runSafeReview } from "@xandreed/review"
import { Reviewer } from "./reviewer.port.js"
import type { ReviewSettings } from "./desk.entity.js"

export const localReviews = (settings: ReviewSettings, outputDir: string, env: Readonly<Record<string, string | undefined>>) =>
  Layer.succeed(Reviewer, Reviewer.of({
    settings,
    review: Effect.fn("review.source")((action) => Match.valueTags(action, {
      Example: () => runReviewDemo(),
      Inspect: ({ report }) => decodeReviewSummary(report),
      Diff: ({ diff }) => inspectDiff(diff),
      Run: ({ repo, number }) => settings.enabled
        ? runSafeReview({ repo, number, outputDir, env, model: settings.model, maxCost: settings.maxCost })
        : Effect.fail(new ReviewSummaryError({ reason: "config", message: "Live review is disabled." })),
    })),
  }))
