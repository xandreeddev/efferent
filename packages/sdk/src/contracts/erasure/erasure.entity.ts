import { Schema } from "effect"
import type { Seq, StoredDraft } from "@xandreed/core"

/**
 * One change a redaction makes (ADR 0046): the event at `place` replaced by `draft` (its name, data, tags, skip flag
 * and message), at the same place, with the same turn and time.
 *
 * @public
 */
export interface Redaction {
  readonly place: Seq
  readonly draft: StoredDraft
}

/**
 * How many times what a store keeps for a name (a space of vectors, an owner's passages) was erased (ADR 0046): 0
 * until the first erasure, one more for each. A writer reads it before it reads what it writes from, and its write
 * carries it: a write whose generation is no longer the store's is refused, so nothing erased while it worked is put
 * back.
 *
 * @public
 */
export const Generation = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(Schema.brand("Generation"))
export type Generation = typeof Generation.Type
