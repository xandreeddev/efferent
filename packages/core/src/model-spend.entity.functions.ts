import { Result, Schema } from "effect"
import { ModelSpendExceeded, ModelSpendUnavailable, SpendAmount, SpendCaps, SpendHoldId, SpendRequest } from "./model-spend.entity.js"
import type { SpendHold, SpendLedger, SpendTotals } from "./model-spend.entity.js"

const validRequest = Schema.is(SpendRequest)
const validCaps = Schema.is(SpendCaps)
const validAmount = Schema.is(SpendAmount)
const invalid = () => Result.fail(new ModelSpendUnavailable({ message: "the ledger requires finite nonnegative amounts, caps and totals" }))

/** A ledger that holds and has settled nothing. */
export const emptySpendLedger: SpendLedger = { holds: [], settled: 0, minted: 0 }

const sum = (amounts: ReadonlyArray<number>): number => amounts.reduce((total, amount) => total + amount, 0)

/** What `ledger` has settled, and what its open holds still reserve. */
export const spendTotalsOf = (ledger: SpendLedger): SpendTotals => ({ settled: ledger.settled, reserved: sum(ledger.holds.map((hold) => hold.amount)) })

const refusal = (cap: SpendAmount, committed: number, requested: SpendAmount): ModelSpendExceeded => new ModelSpendExceeded({
  reason: "total", cap, committed, requested,
  message: `the total model spend cap of ${cap} would be passed: ${committed} is settled or held, ${requested} more was asked for`,
})

/**
 * Hold `request.amount` when it keeps the ledger's settled and held spend within `caps.total`, under the next id the
 * ledger mints. A refusal holds nothing and mints nothing.
 */
export const reserveSpend = (ledger: SpendLedger, request: SpendRequest): Result.Result<readonly [SpendHold, SpendLedger], ModelSpendExceeded | ModelSpendUnavailable> => {
  if (!validRequest(request)) return invalid()
  const totals = spendTotalsOf(ledger)
  const committed = totals.settled + totals.reserved
  const cap = request.caps.total
  if (!validAmount(committed)) return invalid()
  if (cap !== undefined && committed + request.amount > cap) return Result.fail(refusal(cap, committed, request.amount))
  if (!validAmount(committed + request.amount)) return invalid()
  const hold: SpendHold = { id: SpendHoldId.make(`h${ledger.minted + 1}`), amount: request.amount }
  return Result.succeed([hold, { holds: [...ledger.holds, hold], settled: ledger.settled, minted: ledger.minted + 1 }] as const)
}

/**
 * Close the hold `id` at `cost`, which counts as settled whether below or above the amount held. A hold the ledger no
 * longer has (settled or released already) leaves it as it is. An invalid cost keeps the hold open for a corrected bill.
 */
export const settleSpend = (ledger: SpendLedger, id: SpendHoldId, cost: SpendAmount): Result.Result<SpendLedger, ModelSpendUnavailable> => {
  if (!ledger.holds.some((hold) => hold.id === id)) return Result.succeed(ledger)
  if (!validAmount(cost) || !validAmount(ledger.settled + cost)) return invalid()
  return Result.succeed({ ...ledger, holds: ledger.holds.filter((open) => open.id !== id), settled: ledger.settled + cost })
}

/** Drop the hold `id` with nothing settled; a hold the ledger no longer has leaves it as it is. */
export const releaseSpend = (ledger: SpendLedger, id: SpendHoldId): SpendLedger =>
  ledger.holds.some((hold) => hold.id === id) ? { ...ledger, holds: ledger.holds.filter((hold) => hold.id !== id) } : ledger

/**
 * Narrow `request` by an outer scope's `caps` (a single turn's, stage's or background job's sub-budget): the effective
 * total cap is the tighter of `request.caps.total` and `caps.total`. Invalid amounts or caps fail with
 * `ModelSpendUnavailable`.
 */
export const cappedSpendRequest = (
  request: SpendRequest,
  caps: SpendCaps,
): Result.Result<SpendRequest, ModelSpendUnavailable> => {
  if (!validRequest(request) || !validCaps(caps)) return invalid()
  const total = caps.total === undefined
    ? request.caps.total
    : request.caps.total === undefined
      ? caps.total
      : Math.min(request.caps.total, caps.total)
  return Result.succeed({ amount: request.amount, caps: total === undefined ? {} : { total } })
}
