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
