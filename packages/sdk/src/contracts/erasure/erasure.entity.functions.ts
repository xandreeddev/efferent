import { Option, Predicate, Result, Schema } from "effect"
import { JournalStorageError } from "@xandreed/core"
import type { Seq, SessionId, StoredDraft, StoredEvent } from "@xandreed/core"
import { mediaHashOf } from "../media/media.entity.functions.js"
import { OwnerId } from "./erasure.entity.js"
import type { Redaction } from "./erasure.entity.js"

/**
 * An owner as what is kept per owner takes it (`OwnerId`), or why it is none, in words.
 *
 * @public
 */
export const ownerIdOf = (owner: string): Result.Result<OwnerId, string> => Result.mapError(
  Schema.decodeUnknownResult(OwnerId)(owner),
  () => `an owner's knowledge is kept for an owner that is trimmed and not blank, of at most 200 code units of well-formed Unicode, and not a plugin's (plugin.): ${JSON.stringify(owner.slice(0, 80))} is none`,
)

/**
 * What a store keys an owner's things by (ADR 0048): the SHA-256 of the owner's UTF-8 bytes in hexadecimal, 64
 * characters, so a store keeps no owner's name in a key and two owners never share one.
 *
 * @public
 */
export const ownerKeyOf = (owner: OwnerId): string => mediaHashOf(new TextEncoder().encode(owner))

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

/** A JSON value as text with every object's defined keys in code-unit order: two values that are equal read the same. */
const canonical = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : Predicate.isObject(value)
    ? `{${Object.keys(value).filter((key) => Reflect.get(value, key) !== undefined).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((key) => `${JSON.stringify(key)}:${canonical(Reflect.get(value, key))}`).join(",")}}`
    : JSON.stringify(value) ?? "null"

/** Whether two events are the same record: their name, data and message. */
export const sameRecord = (a: StoredEvent, b: StoredEvent): boolean =>
  a.name === b.name && canonical(a.message) === canonical(b.message) && canonical(a.data) === canonical(b.data)

/**
 * Why a redaction is refused because an event it changes is no longer the one it was made from (ADR 0048), or none:
 * `SeqConflict`, naming the place. `now` gives the event the journal holds at a place. A store calls it, with the
 * events held for the redaction, before it changes anything.
 */
export const refusedChanged = (id: SessionId, now: (place: Seq) => Option.Option<StoredEvent>, changes: ReadonlyArray<Redaction>): Option.Option<JournalStorageError> => {
  const moved = changes.find((change) => !Option.exists(now(change.place), (event) => sameRecord(event, change.was)))
  return moved === undefined
    ? Option.none()
    : Option.some(new JournalStorageError({ reason: "SeqConflict", message: `the event at place ${moved.place} of ${id} is no longer the one the redaction was made from: nothing was redacted` }))
}
