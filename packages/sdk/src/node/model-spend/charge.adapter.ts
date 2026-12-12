import { Duration, Effect, Exit, Match, Metric, Option, Ref, Scope, Stream } from "effect"
import type { Tracer } from "effect"
import type { AiError } from "effect/ai"
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http"
import type { HttpClientRequest } from "effect/http"
import type { ModelSpend, ModelSpendExceeded, ModelSpendUnavailable } from "@xandreed/core"
import { CallReach } from "./call-reach.port.js"
import { DEFAULT_TIMEOUTS, modelCalls, modelCost, modelTokens } from "./model-spend.entity.js"
import type { Charge, Reach, Reported, SpendOptions, Timeouts } from "./model-spend.entity.js"
import { callOutcomeOf, checkedReport, heldBy, isRefusalStatus, ledgerUnavailable, metredCostOf, neverConnected, settlementOf, spendRefused, tokensOf } from "./model-spend.entity.functions.js"
import type { MetredCost } from "./model-spend.entity.functions.js"
import { COST_ATTRIBUTE, COST_BASIS_ATTRIBUTE, MODEL_ATTRIBUTE, OPERATION_ATTRIBUTE, OUTCOME_ATTRIBUTE, TOKEN_KIND_ATTRIBUTE } from "../../contracts/turn/telemetry.entity.js"
import type { CallOperation, CallOutcome } from "../../contracts/turn/telemetry.entity.js"

/** What charges a provider's calls: the ledger in its context, the host's spend options, and names for its failures. */
export interface Charging {
  readonly spend: ModelSpend["Service"]
  readonly options: SpendOptions
  readonly model: string
  /** What its calls do, which the metrics carry (`gen_ai.operation.name`): a model's `chat`, an embedder's `embeddings`. */
  readonly operation: CallOperation
  /** The `AiError` module its failures name: the provider's. */
  readonly module: string
}

/** One call's hold, taken: where the provider reports what the call used, and the cell its client marks the request's reach in. */
export interface Held {
  readonly report: (reported: Reported) => Effect.Effect<void>
  readonly reach: Ref.Ref<Reach>
}

const refusedBy = (charging: Charging, method: string) => (error: ModelSpendExceeded | ModelSpendUnavailable): AiError.AiError =>
  Match.valueTags(error, {
    ModelSpendExceeded: (refusal) => spendRefused(refusal, charging.module, method),
    ModelSpendUnavailable: (unavailable) => ledgerUnavailable(unavailable, charging.module, method),
  })

/**
 * Count one call the charge held: by the model asked, what it did and how it ended, and the tokens its provider
 * reported, by kind.
 */
const counted = (charging: Charging, outcome: CallOutcome, usage: Option.Option<Reported>): Effect.Effect<void> => Effect.andThen(
  Metric.update(Metric.withAttributes(modelCalls, { [MODEL_ATTRIBUTE]: charging.model, [OPERATION_ATTRIBUTE]: charging.operation, [OUTCOME_ATTRIBUTE]: outcome }), 1),
  Effect.forEach(Option.match(usage, { onNone: () => [], onSome: tokensOf }), ([kind, count]) =>
    Metric.update(Metric.withAttributes(modelTokens, { [MODEL_ATTRIBUTE]: charging.model, [OPERATION_ATTRIBUTE]: charging.operation, [TOKEN_KIND_ATTRIBUTE]: kind }), count), { concurrency: 1, discard: true }),
)

/** What a settled call writes onto its own span (`efferent.model.cost` and `efferent.cost.basis`, ADR 0051). */
export const annotateCost = (span: Tracer.Span) => (metred: MetredCost): Effect.Effect<void> => Effect.sync(() => {
  span.attribute(COST_ATTRIBUTE, metred.cost)
  span.attribute(COST_BASIS_ATTRIBUTE, metred.basis)
})

/**
 * Take one call's hold in the scope it runs in, before anything is sent, and close it when that scope closes,
 * whatever ended it (an answer, a failure, an interruption): settled at what the provider reported, else at the
 * amount held once the request left, else released (`settlementOf`). The reservation is the acquire of an
 * `acquireRelease`, so it runs uninterruptibly with the finalizer that closes it: a hold the ledger took is always
 * closed; as it closes, the call is counted (`efferent.model.calls`, `efferent.model.tokens`) and, once the ledger
 * settled it, its cost (`efferent.model.cost`, and `onSettled` for the call's span). A refused reservation sends
 * nothing and fails the call with the ledger's refusal, non-retryable
 * (`spendRefused`); a ledger that cannot be reached fails it too (closed, not sent). A close the ledger fails is
 * logged: a finalizer cannot fail.
 */
export const holdIn = Effect.fnUntraced(function* (
  charging: Charging,
  method: string,
  charge: Charge,
  onSettled?: (metred: MetredCost) => Effect.Effect<void>,
): Effect.fn.Return<Held, AiError.AiError, Scope.Scope> {
  const reach = yield* Ref.make<Reach>("Unsent")
  const reported = yield* Ref.make(Option.none<Reported>())
  yield* Effect.acquireRelease(
    charging.spend.reserve({ amount: heldBy(charge), caps: charging.options.caps ?? {} }).pipe(Effect.mapError(refusedBy(charging, method))),
    (hold, exit) => Effect.all([Ref.get(reported), Ref.get(reach)], { concurrency: 1 }).pipe(
      Effect.flatMap(([usage, at]) => Effect.andThen(
        // Counted whatever the ledger does with the hold: the call was sent, or held, and ended so.
        counted(charging, callOutcomeOf(exit, at), usage),
        Option.match(settlementOf(charge, usage, at), {
          // The cost counted once the ledger took it: the ledger is the one source of what a call cost.
          onSome: (cost) => Effect.andThen(charging.spend.settle(hold, cost), Option.match(metredCostOf(charge, usage, at), {
            onNone: () => Effect.void,
            onSome: (metred) => Effect.andThen(
              Metric.update(Metric.withAttributes(modelCost, { [MODEL_ATTRIBUTE]: charging.model, [OPERATION_ATTRIBUTE]: charging.operation, [COST_BASIS_ATTRIBUTE]: metred.basis }), metred.cost),
              onSettled === undefined ? Effect.void : onSettled(metred),
            ),
          })),
          onNone: () => charging.spend.release(hold),
        }),
      )),
      Effect.ignore({ log: "Warn", message: "a model call's spend hold could not be closed in the ledger" }),
    ),
  )
  return { report: (usage: Reported) => Ref.set(reported, checkedReport(charge, usage)), reach }
})

/**
 * A call's stream, charged: its hold taken before `open` runs and closed when the stream ends, fails or is
 * interrupted (`holdIn`, in the stream's own scope). `open` sends the call: it reports what the provider said the
 * call used through the function it is given, and its client marks how far the request got (`reaching`).
 */
export const chargedStream = <A, E, R>(
  charging: Charging,
  method: string,
  charge: Charge,
  open: (report: Held["report"]) => Stream.Stream<A, E, R>,
  onSettled?: (metred: MetredCost) => Effect.Effect<void>,
): Stream.Stream<A, E | AiError.AiError, Exclude<R, CallReach>> =>
  Stream.unwrap(Effect.map(holdIn(charging, method, charge, onSettled), (held) => open(held.report).pipe(Stream.provideService(CallReach, held.reach))))

/**
 * A call that returns its answer whole, charged: its hold taken before `send` runs and closed when it ends, whatever
 * ended it.
 */
export const chargedEffect = <A, E, R>(
  charging: Charging,
  method: string,
  charge: Charge,
  send: (report: Held["report"]) => Effect.Effect<A, E, R>,
  onSettled?: (metred: MetredCost) => Effect.Effect<void>,
): Effect.Effect<A, E | AiError.AiError, Exclude<R, CallReach>> =>
  Effect.scoped(Effect.flatMap(holdIn(charging, method, charge, onSettled), (held) => send(held.report).pipe(Effect.provideService(CallReach, held.reach))))

/**
 * A call that sends its request in an effect and reads its answer from the stream that effect gives (Effect AI's
 * Anthropic client), charged: its hold taken before `send`, in a scope of its own, which closes when the stream
 * ends, fails or is interrupted, when `send` fails, and, as a guard, when the scope this runs in closes (a provider's
 * stream runs it inside one, which ends with the answer), whichever comes first. That scope is a child of the one
 * this runs in (`Scope.fork`), which drops it once it closes, so a scope that outlives many calls keeps nothing.
 */
export const chargedSend = <S, A, E1, E2, R1>(
  charging: Charging,
  method: string,
  charge: Charge,
  send: (report: Held["report"]) => Effect.Effect<[S, Stream.Stream<A, E2>], E1, R1>,
  onSettled?: (metred: MetredCost) => Effect.Effect<void>,
): Effect.Effect<[S, Stream.Stream<A, E2>], E1 | AiError.AiError, Exclude<R1, CallReach>> =>
  Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
    // A child of the scope it runs in, when there is one: the child closes with it, and leaves it when the child
    // closes first, so a scope that outlives many calls (a host's) keeps nothing of each.
    const own = yield* Option.match(yield* Effect.serviceOption(Scope.Scope), { onNone: () => Scope.make(), onSome: (scope) => Scope.fork(scope) })
    const held = yield* holdIn(charging, method, charge, onSettled).pipe(Scope.provide(own), Effect.onError((cause) => Scope.close(own, Exit.failCause(cause))))
    const [sent, stream] = yield* restore(send(held.report).pipe(Effect.provideService(CallReach, held.reach))).pipe(
      Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(own, exit) : Effect.void)),
    )
    const charged: [S, Stream.Stream<A, E2>] = [sent, stream.pipe(Stream.onExit((exit) => Scope.close(own, exit)))]
    return charged
  }))

const timedOut = (request: HttpClientRequest.HttpClientRequest, wait: Duration.Duration) =>
  new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, description: `no response came within ${Duration.format(wait)}` }) })

/**
 * An error body is optional diagnostic information. Limit the whole read, even when a server trickles bytes, and
 * close the stream as soon as it exceeds 16 KiB. Preserve the status and headers for each client's error mapping.
 */
const boundedError = Effect.fnUntraced(function* (response: HttpClientResponse.HttpClientResponse, wait: Duration.Duration) {
  const buffer = new Uint8Array(16 * 1024)
  let length = 0
  const complete = yield* response.stream.pipe(
    Stream.runForEachWhile((chunk) => {
      length += chunk.byteLength
      if (length > buffer.byteLength) return Effect.succeed(false)
      buffer.set(chunk, length - chunk.byteLength)
      return Effect.succeed(true)
    }),
    Effect.timeoutOption(wait),
    Effect.match({ onFailure: () => false, onSuccess: Option.isSome }),
  )
  const body = complete && length <= buffer.byteLength ? buffer.subarray(0, length) : null
  return HttpClientResponse.fromWeb(response.request, new Response(body, { status: response.status, headers: response.headers }))
})

/**
 * A provider's HTTP client that marks, for the call being charged (`CallReach`), how far each request got: `Sent` as
 * it is handed to the transport, `Refused` when the provider answers with a refusal status (`isRefusalStatus`), and
 * `Unsent` again when the connection never opened (`neverConnected`). It gives up on a response whose headers do not
 * come within `response`, as a transport failure (the request left: the call settles at its hold).
 */
export const reaching = (timeouts: Timeouts) => (client: HttpClient.HttpClient): HttpClient.HttpClient => {
  const wait = Duration.fromInputUnsafe(timeouts.response ?? DEFAULT_TIMEOUTS.response)
  const idle = Duration.fromInputUnsafe(timeouts.idle ?? DEFAULT_TIMEOUTS.idle)
  const mark = (reach: Reach) => Effect.flatMap(Effect.serviceOption(CallReach), Option.match({ onNone: () => Effect.void, onSome: (cell) => Ref.set(cell, reach) }))
  return client.pipe(HttpClient.transform((effect, request) => mark("Sent").pipe(
    Effect.andThen(effect),
    Effect.timeoutOrElse({ duration: wait, orElse: () => Effect.fail(timedOut(request, wait)) }),
    Effect.tap((response) => (isRefusalStatus(response.status) ? mark("Refused") : Effect.void)),
    Effect.flatMap((response) => response.status >= 400 ? boundedError(response, idle) : Effect.succeed(response)),
    Effect.tapError((error) => (error.reason._tag === "TransportError" && neverConnected(error.reason.cause) ? mark("Unsent") : Effect.void)),
  )))
}
