import { Effect, Exit, Layer, Option } from "effect"
import { makeModelSpendMemory, makeScopedModelSpend, ModelSpend, SpendAmount } from "@xandreed/core"
import { estimateContext, estimateTokens } from "../../contracts/memory/memory.entity.functions.js"
import { AgentEngineError } from "../../contracts/engine/engine.entity.js"
import type { EnforcedBackendPolicy } from "../../contracts/engine/sdk-builder.entity.js"
import type { BackendInferInput, BackendInferOutput, StepBackendTurn, StepBackendTurnInit } from "../../contracts/engine/step-backend.entity.js"
import { StepBackend } from "../../contracts/engine/step-backend.port.js"

const FNV_OFFSET = 2166136261
const FNV_PRIME = 16777619
const EST_USD_PER_1K_TOKENS = 0.003

const hashTenantOwner = (owner: string): string => {
  let h = FNV_OFFSET
  for (let i = 0; i < owner.length; i += 1) {
    h ^= owner.charCodeAt(i)
    h = Math.imul(h, FNV_PRIME)
  }
  return `tenant_${(h >>> 0).toString(16).padStart(8, "0")}`
}

const estimateStepReserve = (input: BackendInferInput): number => {
  const sysTokens = Option.match(input.prompt.system, { onNone: () => 0, onSome: estimateTokens })
  const msgTokens = estimateContext(input.prompt.messages)
  const tailTokens = input.prompt.tailNotes.reduce((acc, n) => acc + estimateTokens(n), 0)
  return Math.max(0.0001, ((sysTokens + msgTokens + tailTokens + 512) / 1000) * EST_USD_PER_1K_TOKENS)
}

/**
 * Higher-order `StepBackend` wrapper (`withEnforcedStepBackend(policy)(innerBackend)`) enforcing organization-wide
 * Tier-3 runtime floors (`ADR 0020`, `ADR 0030`, `ADR 0054`):
 *
 * 1. **Hierarchical Per-Turn Spend Ceiling (`maxTurnSpendUsd`):** Allocates a turn-scoped `ModelSpend` gate
 *    (`makeScopedModelSpend(parent, { total })` when a parent ledger is in context and the inner backend does not
 *    already charge `parent`, or an isolated per-turn `makeModelSpendMemory({ total })` ceiling when wire providers
 *    already charge `parent`), guaranteeing the per-turn dollar ceiling holds across native, durable, foreign, and
 *    simulator backends without double-charging `parent`.
 * 2. **Non-PII OTLP Tenant Attribution (`tenantSpanAttribute`):** Annotates turn and step spans with a hashed tenant
 *    key (`tenant_<fnv32>`) and `efferent.sdk.policy` attribute, never leaking raw owner emails or names onto traces.
 *
 * @public
 */
export const withEnforcedStepBackend = (policy: EnforcedBackendPolicy) =>
  <E, R>(inner: Layer.Layer<StepBackend, E, R>): Layer.Layer<StepBackend, E, R> =>
    Layer.effect(
      StepBackend,
      Effect.gen(function* () {
        const base = yield* StepBackend
        const tenantAttr = policy.tenantSpanAttribute ?? "efferent.tenant.key"

        return StepBackend.of({
          openTurn: Effect.fn("step_backend.enforced.open_turn")(function* (init: StepBackendTurnInit) {
            const tenantKey = hashTenantOwner(init.owner)
            const spanAttrs: Record<string, string> = {
              [tenantAttr]: tenantKey,
              "efferent.sdk.namespace": policy.sdkNamespace,
              "efferent.sdk.policy": policy.policyId,
            }
            yield* Effect.annotateCurrentSpan(spanAttrs)

            const rawTurn = yield* base.openTurn(init)
            const parentSpendOpt = yield* Effect.serviceOption(ModelSpend)

            const turnGateOpt = yield* policy.maxTurnSpendUsd === undefined
              ? Effect.succeed(Option.none())
              : (() => {
                const capAmount = SpendAmount.make(policy.maxTurnSpendUsd)
                if (!rawTurn.providerChargesSpend && Option.isSome(parentSpendOpt)) {
                  return Effect.map(
                    makeScopedModelSpend(parentSpendOpt.value, { total: capAmount }),
                    (ledger) => Option.some({ ledger, capAmount }),
                  )
                }
                return Effect.map(makeModelSpendMemory, (ledger) => Option.some({ ledger, capAmount }))
              })()

            const capExceededMsg =
              policy.maxTurnSpendUsd === undefined
                ? "Enforced turn spend cap exceeded"
                : `Enforced turn spend cap ($${policy.maxTurnSpendUsd}) exceeded`

            const governedTurn: StepBackendTurn = {
              ...rawTurn,
              providerChargesSpend: Option.isSome(turnGateOpt) ? true : rawTurn.providerChargesSpend,
              inferStep: Effect.fn("step_backend.enforced.infer")(function* (
                inferInput: BackendInferInput,
              ): Effect.fn.Return<BackendInferOutput, AgentEngineError> {
                yield* Effect.annotateCurrentSpan(spanAttrs)
                if (Option.isNone(turnGateOpt)) {
                  return yield* rawTurn.inferStep(inferInput)
                }
                const { ledger: gate, capAmount } = turnGateOpt.value
                const reserveUsd = SpendAmount.make(estimateStepReserve(inferInput))
                return yield* Effect.acquireUseRelease(
                  Effect.mapError(
                    gate.reserve({ amount: reserveUsd, caps: { total: capAmount } }),
                    (cause) =>
                      new AgentEngineError({
                        reason: "ModelFailed",
                        message: capExceededMsg,
                        cause,
                      }),
                  ),
                  () => rawTurn.inferStep(inferInput),
                  (hold, exit) =>
                    Exit.isFailure(exit)
                      ? gate.release(hold).pipe(
                        Effect.ignore({ log: "Warn", message: "enforced turn spend hold release failed" }),
                      )
                      : gate.settle(hold, reserveUsd).pipe(
                        Effect.ignore({ log: "Warn", message: "enforced turn spend hold settle failed" }),
                      ),
                )
              }),
            }
            return governedTurn
          }),
        })
      }),
    ).pipe(Layer.provide(inner))
