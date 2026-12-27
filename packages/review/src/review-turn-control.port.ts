import { Context } from "effect"
import type { Effect, Option } from "effect"
import type { TurnJournalFailed } from "./review-turn.entity.js"

/** Why a review turn entered its harvest or closing stage, kept for final `TurnEnded` assembly. */
export type ReviewClosingState =
  | { readonly _tag: "Harvest"; readonly summary: string }
  | { readonly _tag: "StepCap"; readonly steps: number }
  | { readonly _tag: "SpendRefused"; readonly refusalMessage: string }
  | { readonly _tag: "VerifyWords"; readonly summary: string }

/** Metadata of the turn's most recent model step (`step` index and whether generation ended at `length`). */
export interface ReviewStepMeta {
  readonly step: number
  readonly cut: boolean
}

/**
 * Per-turn coordination port linking `reviewStepBackend` with `reviewSdk`'s `defineOp` stage transitions and
 * `reviewTurnGuards`: reads whether an answer hit the output length cap, releases the closing spend reserve and appends
 * the host's closing or harvest note directly to the turn's journal, and records opened file paths.
 */
export class ReviewTurnControl extends Context.Service<ReviewTurnControl, {
  readonly stepMeta: Effect.Effect<ReviewStepMeta>
  readonly beginClosing: (next: ReviewClosingState, note: string) => Effect.Effect<boolean, TurnJournalFailed>
  readonly closingSummary: Effect.Effect<string>
  readonly setClosingSummary: (summary: string) => Effect.Effect<void>
  readonly closingState: Effect.Effect<Option.Option<ReviewClosingState>>
  readonly recordOpened: (path: string) => Effect.Effect<void>
}>()("@xandreed/review/ReviewTurnControl") {}
