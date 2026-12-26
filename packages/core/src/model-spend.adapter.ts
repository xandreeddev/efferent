import { Effect, Exit, Layer, Option, Ref, Result, Semaphore } from "effect"
import type { ModelSpendExceeded, ModelSpendUnavailable, SpendAmount, SpendCaps, SpendHold, SpendHoldId, SpendLedger } from "./model-spend.entity.js"
import { cappedSpendRequest, emptySpendLedger, releaseSpend, reserveSpend, settleSpend, spendTotalsOf } from "./model-spend.entity.functions.js"
import { ModelSpend } from "./model-spend.port.js"

/**
 * A `ModelSpend` ledger kept in memory, starting empty. A reservation is one `Ref.modify`, so reservations made at
 * once never pass a cap together. Invalid amounts fail before the ledger changes. It keeps only the holds still open.
 *
 * @public
 */
export const makeModelSpendMemory: Effect.Effect<ModelSpend["Service"]> = Effect.map(Ref.make<SpendLedger>(emptySpendLedger), (ledger) => ModelSpend.of({
  reserve: (request) => Effect.flatten(Ref.modify(ledger, (state): readonly [Effect.Effect<SpendHold, ModelSpendExceeded | ModelSpendUnavailable>, SpendLedger] => Result.match(reserveSpend(state, request), {
    // A caller can mutate its copy at runtime. The ledger keeps its own amount and id.
    onSuccess: ([hold, next]) => [Effect.succeed({ ...hold }), next],
    onFailure: (refused) => [Effect.fail(refused), state],
  }))),
  settle: (hold, cost) => Effect.flatten(Ref.modify(ledger, (state): readonly [Effect.Effect<void, ModelSpendUnavailable>, SpendLedger] => Result.match(settleSpend(state, hold.id, cost), {
    onSuccess: (next) => [Effect.void, next],
    onFailure: (failure) => [Effect.fail(failure), state],
  }))),
  release: (hold) => Ref.update(ledger, (state) => releaseSpend(state, hold.id)),
  totals: Effect.map(Ref.get(ledger), spendTotalsOf),
}))

/**
 * The in-memory `ModelSpend` ledger: a fresh one each time the layer is built. Build it once per run of spend and give
 * it to everything that shares the run's cap.
 *
 * @public
 */
export const modelSpendMemory: Layer.Layer<ModelSpend> = Layer.effect(ModelSpend, makeModelSpendMemory)

interface ScopedLedgerState {
  readonly ledger: SpendLedger
  readonly upstream: ReadonlyMap<SpendHoldId, SpendHold>
}

const emptyScopedState: ScopedLedgerState = { ledger: emptySpendLedger, upstream: new Map() }

/**
 * Create a child `ModelSpend` account over `parent` with an optional sub-budget `caps` (a per-turn, per-stage or
 * per-background-job allowance). Each reservation is checked atomically against the child account's own cap first and
 * then reserved in `parent` (rolling back the child hold if `parent` refuses), while `totals` reports what this child
 * account alone has settled and reserved.
 *
 * @public
 */
export const makeScopedModelSpend = Effect.fnUntraced(function* (
  parent: ModelSpend["Service"],
  caps: SpendCaps = {},
): Effect.fn.Return<ModelSpend["Service"]> {
  const stateRef = yield* Ref.make<ScopedLedgerState>(emptyScopedState)
  const closing = yield* Semaphore.make(1)

  return ModelSpend.of({
      reserve: (request) => Effect.uninterruptible(Effect.gen(function* () {
        const childRequest = yield* Effect.fromResult(cappedSpendRequest(request, caps))
        const childHold = yield* Effect.flatten(Ref.modify(stateRef, (state): readonly [Effect.Effect<SpendHold, ModelSpendExceeded | ModelSpendUnavailable>, ScopedLedgerState] =>
          Result.match(reserveSpend(state.ledger, childRequest), {
            onSuccess: ([hold, ledger]) => [Effect.succeed(hold), { ...state, ledger }],
            onFailure: (refused) => [Effect.fail(refused), state],
          })))
        const parentExit = yield* Effect.exit(parent.reserve(request))
        if (Exit.isFailure(parentExit)) {
          yield* Ref.update(stateRef, (state) => ({ ...state, ledger: releaseSpend(state.ledger, childHold.id) }))
          return yield* Effect.failCause(parentExit.cause)
        }
        yield* Ref.update(stateRef, (state) => {
          const upstream = new Map(state.upstream)
          upstream.set(childHold.id, parentExit.value)
          return { ...state, upstream }
        })
        return { ...childHold }
      })),
      settle: (hold, cost) => closing.withPermits(1)(Effect.uninterruptible(Effect.gen(function* () {
        const claimed = yield* Ref.modify(stateRef, (state): readonly [
          Result.Result<Option.Option<{ readonly parentHold: SpendHold; readonly previousHold: SpendHold }>, ModelSpendUnavailable>,
          ScopedLedgerState,
        ] => {
          const existing = state.ledger.holds.find((open) => open.id === hold.id)
          const parentHold = state.upstream.get(hold.id)
          if (existing === undefined || parentHold === undefined) {
            return [Result.succeed(Option.none()), state]
          }
          return Result.match(settleSpend(state.ledger, hold.id, cost), {
            onFailure: (failure) => [Result.fail(failure), state],
            onSuccess: (ledger) => {
              const upstream = new Map(state.upstream)
              upstream.delete(hold.id)
              return [Result.succeed(Option.some({ parentHold, previousHold: existing })), { ledger, upstream }]
            },
          })
        })
        const active = yield* Effect.fromResult(claimed)
        if (Option.isNone(active)) return
        const settledParent = yield* Effect.exit(parent.settle(active.value.parentHold, cost))
        if (Exit.isFailure(settledParent)) {
          yield* Ref.update(stateRef, (state) => {
            const upstream = new Map(state.upstream)
            upstream.set(hold.id, active.value.parentHold)
            return {
              ledger: {
                ...state.ledger,
                holds: [...state.ledger.holds, active.value.previousHold],
                settled: Math.max(0, state.ledger.settled - cost),
              },
              upstream,
            }
          })
          return yield* Effect.failCause(settledParent.cause)
        }
      }))),
      release: (hold) => closing.withPermits(1)(Effect.uninterruptible(Effect.gen(function* () {
        const claimed = yield* Ref.modify(stateRef, (state): readonly [
          Option.Option<{ readonly parentHold: SpendHold; readonly previousHold: SpendHold }>,
          ScopedLedgerState,
        ] => {
          const existing = state.ledger.holds.find((open) => open.id === hold.id)
          const parentHold = state.upstream.get(hold.id)
          if (existing === undefined || parentHold === undefined) {
            return [Option.none(), state]
          }
          const upstream = new Map(state.upstream)
          upstream.delete(hold.id)
          return [Option.some({ parentHold, previousHold: existing }), { ledger: releaseSpend(state.ledger, hold.id), upstream }]
        })
        if (Option.isNone(claimed)) return
        const releasedParent = yield* Effect.exit(parent.release(claimed.value.parentHold))
        if (Exit.isFailure(releasedParent)) {
          yield* Ref.update(stateRef, (state) => {
            const upstream = new Map(state.upstream)
            upstream.set(hold.id, claimed.value.parentHold)
            return {
              ledger: { ...state.ledger, holds: [...state.ledger.holds, claimed.value.previousHold] },
              upstream,
            }
          })
          return yield* Effect.failCause(releasedParent.cause)
        }
      }))),
      totals: Effect.map(Ref.get(stateRef), (state) => spendTotalsOf(state.ledger)),
    })
  })

/**
 * A `Layer` that opens a fresh child `ModelSpend` account over the enclosing `ModelSpend`, optionally bounded by
 * `caps` (for one turn, one stage or one background job), while settling every call into the parent ledger.
 *
 * @public
 */
export const scopedModelSpend = (caps: SpendCaps = {}): Layer.Layer<ModelSpend, never, ModelSpend> =>
  Layer.effect(ModelSpend, Effect.flatMap(ModelSpend, (parent) => makeScopedModelSpend(parent, caps)))

/**
 * Higher-order `ModelSpend` wrapper that bounds the wrapped ledger to a total sub-budget of `total` while forwarding
 * holds, settlements and releases to `inner`.
 *
 * @public
 */
export const withSpendCap = (total: SpendAmount) =>
  <E, R>(inner: Layer.Layer<ModelSpend, E, R>): Layer.Layer<ModelSpend, E, R> =>
    scopedModelSpend({ total }).pipe(Layer.provide(inner))
