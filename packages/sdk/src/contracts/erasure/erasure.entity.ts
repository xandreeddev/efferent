import { Schema } from "effect"
import type { Seq, StoredDraft, StoredEvent } from "@xandreed/core"

/**
 * One change a redaction makes (ADR 0046): the event at `place` replaced by `draft` (its name, data, tags, skip flag
 * and message), at the same place, with the same turn and time, if the event there is still `was`, the event the
 * redaction was made from (its name, data and message; ADR 0048). A change made from an event another writer has
 * changed since would put back what that writer took out: the store refuses the whole redaction instead.
 *
 * @public
 */
export interface Redaction {
  readonly place: Seq
  readonly was: StoredEvent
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

/**
 * An erasure a store refuses to run, with nothing changed (ADR 0048): `isolation`, asked inside a host's transaction
 * that reads from a snapshot (REPEATABLE READ or SERIALIZABLE), where its delete could not see a row another connection
 * put since the snapshot, which would survive it. The host erases outside such a transaction, or in one at READ
 * COMMITTED.
 *
 * @public
 */
export class ErasureRefused extends Schema.TaggedError<ErasureRefused>()("ErasureRefused", {
  reason: Schema.Literals(["isolation"]),
  message: Schema.String,
}) {}

/**
 * The longest owner's id what is kept per owner takes, in UTF-16 code units.
 *
 * @public
 */
export const OWNER_LIMIT = 200

/**
 * An owner whose knowledge and passages are kept apart (ADRs 0046 and 0048), as a host names a person: trimmed, not
 * blank, at most `OWNER_LIMIT` code units, well-formed Unicode (no surrogate alone, which two drivers could each store
 * as U+FFFD), and no reserved owner (`plugin.`, `RESERVED_OWNER_PREFIX`), so a person can never be a plugin's
 * sessions' owner. Branded as core's `Owner` too (`OwnerId extends Owner`), so a validated `OwnerId` can be passed
 * directly to `Sessions.create`, `SessionIndex.owned` and `Feed.frames` while unvalidated `Owner` values cannot enter
 * `PassageStore` or owned knowledge without `ownerIdOf`. Every function and store that keeps something per owner takes
 * one; what it keeps is keyed by the SHA-256 of it (`ownerKeyOf`), whatever it holds.
 *
 * @public
 */
export const OwnerId = Schema.Trimmed.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(OWNER_LIMIT),
  Schema.isPattern(/^(?:[^\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])*$/),
  Schema.isPattern(/^(?!plugin\.)/),
).pipe(Schema.brand("Owner"), Schema.brand("OwnerId"))
export type OwnerId = typeof OwnerId.Type
