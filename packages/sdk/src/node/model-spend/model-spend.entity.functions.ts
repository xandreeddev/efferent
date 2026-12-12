import { Cause, Exit, Match, Option, Predicate, Result, Schema } from "effect"
import type { CallOutcome, CostBasis, TokenKind } from "../../contracts/turn/telemetry.entity.js"
import { AiError } from "effect/ai"
import { ModelSpendExceeded, SpendAmount } from "@xandreed/core"
import type { ModelSpendUnavailable } from "@xandreed/core"
import { CarriedRefusal, REFUSAL_KEY, Reported, SpendOptions, TokenCount } from "./model-spend.entity.js"
import type { Charge, ModelPrice, Reach } from "./model-spend.entity.js"

/** The price the host gave for `model`, if it gave one. */
export const priceOf = (options: SpendOptions, model: string): Option.Option<ModelPrice> =>
  Object.hasOwn(options.prices, model) ? Option.fromNullishOr(options.prices[model]) : Option.none()

/** The output a call is reserved for, and sent with as its cap: the provider's own option, else the price's `maxOutput`. */
export const outputBoundOf = (asked: Option.Option<number>, price: Option.Option<ModelPrice>): Option.Option<number> =>
  Option.orElse(asked, () => Option.flatMap(price, (found) => Option.fromNullishOr(found.maxOutput)))

/** The most input tokens a request body of `bytes` bytes can hold, at `bytesPerToken` bytes a token at least. */
export const inputTokenBound = (bytes: number, bytesPerToken: number): number => Math.ceil(bytes / bytesPerToken)

/**
 * The most a call can cost at `price`: every input token at the dearest of the input, cache-read and cache-write
 * prices, every output token at the output price (reasoning is output). No usage within those counts costs more.
 */
export const worstCaseOf = (price: ModelPrice, inputTokens: number, outputTokens: number): number =>
  (inputTokens * Math.max(price.input, price.cacheRead ?? price.input, price.cacheWrite ?? price.input) + outputTokens * price.output) / 1_000_000

/**
 * What a call that used `reported` cost at `price`: the uncached input at the input price, the cached shares at their
 * own (the input price when the host gave none), the output at the output price.
 */
export const costOf = (reported: Reported, price: ModelPrice): number => {
  const uncached = Math.max(0, reported.input - reported.cacheRead - reported.cacheWrite)
  return (uncached * price.input + reported.cacheRead * (price.cacheRead ?? price.input) + reported.cacheWrite * (price.cacheWrite ?? price.input) + reported.output * price.output) / 1_000_000
}

const validOptions = Schema.is(SpendOptions)
const validCount = Schema.is(TokenCount)
const validAmount = Schema.is(SpendAmount)
const validUsage = Schema.is(Reported)

/** A malformed report, including one whose total overflows, leaves the call at its hold and adds no token metrics. */
export const checkedReport = (charge: Charge, usage: Reported): Option.Option<Reported> =>
  validUsage(usage) && (usage.billed !== undefined || charge._tag === "Unheld" || validAmount(costOf(usage, charge.price))) ? Option.some(usage) : Option.none()

/** Why a call is refused before it is sent with nothing held. */
export type Unchargeable = "unpriced" | "unbounded" | "invalid"

/**
 * What a call to `model` holds before it is sent, from its request body's size and its output bound: its worst case
 * at the model's price; nothing, for a model the host marked uncapped; or a refusal, for a model with no price, or a
 * priced call with no output bound. A bound of 0 is one: an embedding's call holds its input alone (ADR 0032).
 */
export const chargeOf = (options: SpendOptions, model: string, bodyBytes: number, output: Option.Option<number>): Result.Result<Charge, Unchargeable> => {
  if (!validOptions(options) || !validCount(bodyBytes) || Option.exists(output, (bound) => !validCount(bound))) return Result.fail("invalid")
  return Option.match(priceOf(options, model), {
    onNone: () => (options.uncapped ?? []).includes(model) ? Result.succeed<Charge>({ _tag: "Unheld" }) : Result.fail<Unchargeable>("unpriced"),
    onSome: (price) => Option.match(output, {
      onNone: () => Result.fail<Unchargeable>("unbounded"),
      onSome: (bound) => {
        const amount = worstCaseOf(price, inputTokenBound(bodyBytes, options.bytesPerToken ?? 1), bound)
        return validAmount(amount) ? Result.succeed<Charge>({ _tag: "Held", price, amount }) : Result.fail<Unchargeable>("invalid")
      },
    }),
  })
}

/** The amount a charge holds: its worst case, or 0 for an uncapped model. */
export const heldBy = (charge: Charge): number => (charge._tag === "Held" ? charge.amount : 0)

/**
 * What a call's hold is closed at, or none to release it. What the provider reported settles it, whatever came of the
 * call: what it billed when it says, else its usage at the price (an uncapped model's, unpriced, at 0). With nothing
 * reported, how far the request got decides: one that left (`Sent`) may have been billed, so it settles at the amount
 * held; one that never left, or that the provider refused before generating anything, releases.
 */
export const settlementOf = (charge: Charge, reported: Option.Option<Reported>, reach: Reach): Option.Option<number> =>
  Option.match(reported, {
    onSome: (usage) => Option.some(usage.billed ?? (charge._tag === "Held" ? costOf(usage, charge.price) : 0)),
    onNone: () => (reach === "Sent" ? Option.some(heldBy(charge)) : Option.none()),
  })

/** A cost point: what the ledger settled a call at, and what that amount came from. */
export interface MetredCost {
  readonly cost: number
  readonly basis: CostBasis
}

/**
 * What a settled call cost, as the cost metric counts it, with its basis: a held call at what the ledger settled it
 * at (its bill, else its usage at the price, else, sent with nothing reported, its hold), an uncapped model's call at
 * its bill; none for a call that is released, or an uncapped model's call with no bill, which the ledger settles at 0
 * for want of a price, not because it was free.
 */
export const metredCostOf = (charge: Charge, reported: Option.Option<Reported>, reach: Reach): Option.Option<MetredCost> => {
  const basis: CostBasis = Option.match(reported, { onNone: () => "held", onSome: (usage) => (usage.billed === undefined ? "usage" : "billed") })
  return charge._tag === "Held"
    ? Option.map(settlementOf(charge, reported, reach), (cost) => ({ cost, basis }))
    : Option.map(Option.flatMap(reported, (usage) => Option.fromNullishOr(usage.billed)), (cost) => ({ cost, basis: "billed" }))
}

/** A reported usage's tokens by kind, apart as `costOf` prices them; a cache's share only when it has one. */
export const tokensOf = (reported: Reported): ReadonlyArray<readonly [TokenKind, number]> => [
  ["input", Math.max(0, reported.input - reported.cacheRead - reported.cacheWrite)],
  ...(reported.cacheRead > 0 ? [["cache_read", reported.cacheRead] as const] : []),
  ...(reported.cacheWrite > 0 ? [["cache_write", reported.cacheWrite] as const] : []),
  ["output", reported.output],
]

/**
 * How a call the charge held ended, from the exit its scope closed with and how far its request got: whole, stopped,
 * or failed, a failure told apart by whether the provider refused it (`refused`) or it never left (`unsent`).
 */
export const callOutcomeOf = (exit: Exit.Exit<unknown, unknown>, reach: Reach): CallOutcome => Exit.match(exit, {
  onSuccess: (): CallOutcome => "answered",
  onFailure: (cause): CallOutcome => Cause.hasInterruptsOnly(cause) ? "interrupted" : Match.value(reach).pipe(
    Match.when("Refused", (): CallOutcome => "refused"),
    Match.when("Unsent", (): CallOutcome => "unsent"),
    Match.orElse((): CallOutcome => "failed"),
  ),
})

/** The statuses a refusal before any generation is answered with: a 4xx, but 408, a request that outlived its wait. */
export const isRefusalStatus = (status: number): boolean => status >= 400 && status < 500 && status !== 408

/** The codes Node (on the error's `cause`) and Bun (on the error) give a fetch whose connection never opened. */
const NEVER_CONNECTED: ReadonlyArray<string> = [
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT",
  "ConnectionRefused", "FailedToOpenSocket",
]

const codeOf = (error: unknown): Option.Option<string> =>
  Predicate.isObject(error) ? Option.filter(Option.some(error["code"]), Predicate.isString) : Option.none()

/**
 * Whether a fetch's failure shows that its connection never opened, so nothing was sent: its code, or its cause's,
 * is one a connection that failed to open gives. Any other transport failure may have come after the request left.
 */
export const neverConnected = (error: unknown): boolean =>
  [error, Predicate.isObject(error) ? error["cause"] : undefined].some((value) => Option.exists(codeOf(value), (code) => NEVER_CONNECTED.includes(code)))

/**
 * The failure of a call the ledger refused: a non-retryable `AiError`, in the ledger's words, whose reason carries the
 * refusal itself in its metadata (`spendRefusalOf` reads it back).
 */
export const spendRefused = (refusal: ModelSpendExceeded, module: string, method: string): AiError.AiError =>
  AiError.make({
    module, method,
    reason: new AiError.InvalidRequestError({
      description: refusal.message,
      metadata: { [REFUSAL_KEY]: { _tag: refusal._tag, reason: refusal.reason, cap: refusal.cap, committed: refusal.committed, requested: refusal.requested, message: refusal.message } },
    }),
  })

/** The words for a call refused before it is sent because it cannot be charged. */
const unchargeableWords = (why: Unchargeable, model: string): string => Match.value(why).pipe(
  Match.when("invalid", () => `the spend options or calculated hold for ${model} are invalid`),
  Match.when("unpriced", () => `the model ${model} has no price, so what a call to it costs cannot be held; give it a price, or mark it uncapped`),
  Match.when("unbounded", () => `a call to ${model} names no output bound, so its worst case cannot be held; give the provider maxOutputTokens, or the price a maxOutput`),
  Match.exhaustive,
)

/** The failure of a call refused before it is sent because it cannot be charged: non-retryable, nothing held. */
export const unchargeable = (why: Unchargeable, model: string, module: string, method: string): AiError.AiError =>
  AiError.make({ module, method, reason: new AiError.InvalidRequestError({ description: unchargeableWords(why, model) }) })

/** The failure of a call whose hold could not be taken because the ledger could not be reached: non-retryable, nothing sent. */
export const ledgerUnavailable = (error: ModelSpendUnavailable, module: string, method: string): AiError.AiError =>
  AiError.make({ module, method, reason: new AiError.UnknownError({ description: `the spend ledger could not be reached, so nothing was sent: ${error.message}` }) })

const decodeCarried = Schema.decodeUnknownOption(CarriedRefusal)
const decodeRefusal = Schema.decodeUnknownOption(ModelSpendExceeded)

/**
 * The ledger's refusal a model call failed with, when it was one: the `ModelSpendExceeded` the ledger gave, read from
 * the `AiError`'s reason, or from the `cause` of an embedder's `EmbedFailed` (ADR 0032). None for any other failure.
 *
 * @public
 */
export const spendRefusalOf = (error: unknown): Option.Option<ModelSpendExceeded> => {
  if (AiError.isAiError(error)) {
    return error.reason._tag === "InvalidRequestError" ? Option.map(decodeCarried(error.reason.metadata), (carried) => carried[REFUSAL_KEY]) : Option.none()
  }
  return Predicate.isTagged(error, "EmbedFailed") && Predicate.hasProperty(error, "cause") ? decodeRefusal(error.cause) : Option.none()
}

/**
 * Whether a model call, or an embedder's call, failed because the spend ledger refused to hold it: a budget refusal,
 * told apart from every other failure.
 *
 * @public
 */
export const isSpendRefusal = (error: unknown): boolean => Option.isSome(spendRefusalOf(error))
