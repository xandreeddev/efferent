import { Context } from "effect"
import type { Effect } from "effect"
import type { ReviewSummary, ReviewSummaryError } from "@xandreed/review"
import type { ReviewAction, ReviewSettings } from "./desk.entity.js"

/** Supplies a report for one requested source. Credentials and checkout paths belong to the host. */
export class Reviewer extends Context.Service<Reviewer, {
  readonly settings: ReviewSettings
  readonly review: (action: ReviewAction) => Effect.Effect<ReviewSummary, ReviewSummaryError>
}>()("@xandreed/agents/Reviewer") {}
