import { Option, Predicate, Schema } from "effect"
import { AiError } from "effect/ai"
import { ModelSpendExceeded } from "@xandreed/core"
import { CarriedRefusal, REFUSAL_KEY } from "./spend-refusal.entity.js"

const decodeCarried = Schema.decodeUnknownOption(CarriedRefusal)
const decodeRefusal = Schema.decodeUnknownOption(ModelSpendExceeded)

/**
 * The ledger's refusal a model, embedder, or engine call failed with, when it was one: the `ModelSpendExceeded` the
 * ledger gave, read from the `AiError`'s reason, from the `cause` of an embedder's `EmbedFailed` (ADR 0032), or from
 * the `cause` of an engine's `AgentEngineError` (ADR 0053). None for any other failure.
 *
 * @public
 */
export const spendRefusalOf = (error: unknown): Option.Option<ModelSpendExceeded> => {
  if (AiError.isAiError(error)) {
    return error.reason._tag === "InvalidRequestError"
      ? Option.map(decodeCarried(error.reason.metadata), (carried) => carried[REFUSAL_KEY])
      : Option.none()
  }
  if (
    (Predicate.isTagged(error, "EmbedFailed") || Predicate.isTagged(error, "AgentEngineError")) &&
    Predicate.hasProperty(error, "cause")
  ) {
    return Option.orElse(decodeRefusal(error.cause), () => spendRefusalOf(error.cause))
  }
  return Option.none()
}

/**
 * Whether a model call, an embedder's call, or a direct ledger reservation failed because the spend ledger refused to
 * hold it: a budget refusal, told apart from every other failure in both browser and Node/Bun code.
 *
 * @public
 */
export const isSpendRefusal = (error: unknown): boolean => Option.isSome(spendRefusalOf(error))
