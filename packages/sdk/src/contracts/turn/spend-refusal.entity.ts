import { Schema } from "effect"
import { ModelSpendExceeded } from "@xandreed/core"

/**
 * The key, in an `AiError` reason's metadata, under which a spend refusal is carried: Effect AI sets an `AiError`'s
 * `cause` to its reason, so the ledger's `ModelSpendExceeded` rides, encoded, in the reason's metadata.
 *
 * @public
 */
export const REFUSAL_KEY = "ModelSpend"

/** The ledger's refusal, read back from a reason's metadata. */
export const CarriedRefusal = Schema.Struct({ [REFUSAL_KEY]: ModelSpendExceeded })
export type CarriedRefusal = typeof CarriedRefusal.Type
