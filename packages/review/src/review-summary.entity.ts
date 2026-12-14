import { Schema } from "effect"
import { PullNumber, RepoName } from "./pull-request.entity.js"
import { ReviewReport } from "./review-report.entity.js"

/** What one review can show about each file. A focused turn may receive only part of its diff. */
export const ReviewCoverage = Schema.Struct({ path: Schema.String, status: Schema.String })
export type ReviewCoverage = typeof ReviewCoverage.Type

const fields = ReviewReport.fields

/**
 * A JSON view for a host to keep, without the journals or the provider's raw errors. A local diff has no pull
 * request (empty repo and head, number zero) and no model spend. Complete means the last stage ran, even if a
 * turn failed or a group was skipped. Notes and coverage give the limits of that run.
 */
export const ReviewSummary = Schema.Struct({
  mode: Schema.Literals(["review", "demo", "diff"]),
  run: fields.run,
  repo: Schema.String,
  number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  head: Schema.String,
  model: fields.model,
  focus: fields.focus,
  complete: fields.complete,
  verify: fields.verify,
  changedFiles: fields.changedFiles,
  packedFiles: fields.packedFiles,
  wallMs: fields.wallMs,
  usage: fields.usage,
  notes: fields.notes,
  // Only the prefix added by summarizeReview is known to be generated when importing review.json.
  generatedNoteCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  reported: fields.reported,
  unsettled: fields.unsettled,
  turns: fields.turnsAsked,
  turnsAsked: fields.turnsAsked,
  checks: fields.turnsAsked,
  coverage: Schema.Array(ReviewCoverage),
  coverageComplete: Schema.Boolean,
})
export type ReviewSummary = typeof ReviewSummary.Type

/** The reason and message may be shown to a caller. The cause belongs to the host alone. */
export class ReviewSummaryError extends Schema.TaggedError<ReviewSummaryError>()("ReviewSummaryError", {
  reason: Schema.Literals(["report", "diff", "config", "run"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A read-only review of the current GitHub head. Only the operator supplies the output root, environment and budget. */
export const SafeReviewConfig = Schema.Struct({
  repo: RepoName,
  number: PullNumber,
  outputDir: Schema.Trimmed.check(Schema.isNonEmpty()),
  model: Schema.optionalKey(Schema.Literals(["deepseek", "claude"])),
  maxCost: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(10))),
})
export type SafeReviewOptions = typeof SafeReviewConfig.Encoded & {
  readonly env: Readonly<Record<string, string | undefined>>
}
