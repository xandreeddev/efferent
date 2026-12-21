import { Schema } from "effect"

/**
 * A count of tokens: an estimate or a budget.
 *
 * @public
 */
export const Tokens = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(Schema.brand("Tokens"))
export type Tokens = typeof Tokens.Type

/**
 * A memory was given a budget or retention setting that is invalid: a budget that is not a finite number of at
 * least one token, or a `keepTurns` count that is not a whole number of zero or more.
 *
 * @public
 */
export class InvalidBudget extends Schema.TaggedError<InvalidBudget>()("InvalidBudget", {
  message: Schema.String,
}) {}

/**
 * The context cannot fit within the memory's token budget: either the open turn alone exceeds the budget with
 * nothing more to fold, or the summary returned for one compaction is still too long to fit beside the kept turns.
 *
 * @public
 */
export class OverBudget extends Schema.TaggedError<OverBudget>()("OverBudget", {
  estimatedTokens: Tokens,
  budgetTokens: Tokens,
  message: Schema.String,
}) {}
