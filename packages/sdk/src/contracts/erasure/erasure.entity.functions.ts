import { Option } from "effect"
import { JournalStorageError } from "@xandreed/core"
import type { Seq, SessionId, StoredDraft, StoredEvent } from "@xandreed/core"
import type { Redaction } from "./erasure.entity.js"

/** The draft each place of `changes` takes, the last change of a place kept. */
export const draftsByPlace = (changes: ReadonlyArray<Redaction>): ReadonlyMap<Seq, StoredDraft> => new Map(changes.map((change) => [change.place, change.draft]))

/**
 * An event as `JournalErasure.redact` leaves it: `stub`'s name, data, tags, skip flag and message, at the event's
 * place, with its turn and time.
 *
 * @public
 */
export const redactedEvent = (event: StoredEvent, stub: StoredDraft): StoredEvent => ({
  seq: event.seq,
  at: event.at,
  turn: event.turn,
  name: stub.name,
  data: stub.data,
  skippable: stub.skippable,
  tags: stub.tags,
  ...(stub.message === undefined ? {} : { message: stub.message }),
})

/**
 * Why a redaction of `changes` in the journal of `id`, whose last place is `last`, is refused, or none: a place the
 * journal does not hold. A store calls it before it changes anything, so a redaction is whole or nothing.
 */
export const refusedPlaces = (id: SessionId, last: number, changes: ReadonlyArray<Redaction>): Option.Option<JournalStorageError> => {
  const outside = changes.map((change) => change.place).find((place) => !Number.isInteger(place) || place < 1 || place > last)
  return outside === undefined
    ? Option.none()
    : Option.some(new JournalStorageError({ reason: "SeqConflict", message: `the journal of ${id} holds no event at place ${outside}: it is at ${last}` }))
}
