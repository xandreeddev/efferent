import { Effect, Match, Option, Predicate, Result, Schema } from "effect"
import { isReservedOwner, Seq } from "@xandreed/core"
import type { Journal, JournalStorageError, Owner, SessionId } from "@xandreed/core"
import { FeedPayload, FeedPayloadInvalid, FeedRefused } from "./feed.entity.js"
import type { FeedFrame } from "./feed.entity.js"

/**
 * A frame as one SSE block:
 * - a record: `id: <seq>`, `event: <event>`, `data: <json>`
 * - a live frame: `event: <event>`, `data: <json>`, and no `id`, so a client's last event id stays where it was
 * - ready: `event: ready`, `data: {}`
 * - a heartbeat: `: heartbeat`, a comment
 *
 * The data is one line of JSON (a line break in a string is written `\n`), and an event name holds none
 * (`FeedEvent`), so a frame is always one block. Pure, and loaded by a browser too.
 *
 * @public
 */
export const encodeSse = (frame: FeedFrame): string => Match.valueTags(frame, {
  FeedRecord: (record) => `id: ${record.seq}\nevent: ${record.event}\ndata: ${JSON.stringify(record.data)}\n\n`,
  FeedLive: (live) => `event: ${live.event}\ndata: ${JSON.stringify(live.data)}\n\n`,
  FeedReady: () => "event: ready\ndata: {}\n\n",
  FeedHeartbeat: () => ": heartbeat\n\n",
})

/** A value as JSON keeps it: a key whose value is `undefined` left out, as the wire leaves it out. */
const asJson = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(asJson)
    : Predicate.isObject(value) && Object.getPrototypeOf(value) === Object.prototype
      ? Object.fromEntries(Object.entries(value).flatMap(([key, field]) => (field === undefined ? [] : [[key, asJson(field)]])))
      : value

const decodePayload = Schema.decodeUnknownEffect(FeedPayload)

/**
 * A payload from the host's own schema, for a projection or a live frame: `value` is encoded with `schema`, carried
 * as JSON (a field that is `undefined` left out) and checked as a `FeedPayload`, so a host's encoded object needs no
 * cast. A value that does not encode, an encoded form that is no JSON object, or an event name that is no
 * `FeedEvent` fails with `FeedPayloadInvalid`, named after the event.
 *
 * @public
 */
export const payloadOf = <A, I extends Readonly<Record<string, unknown>>, RD, RE>(schema: Schema.Codec<A, I, RD, RE>) => {
  const encode = Schema.encodeEffect(schema)
  return (event: string, value: A): Effect.Effect<FeedPayload, FeedPayloadInvalid, RE> => encode(value).pipe(
    Effect.flatMap((encoded) => decodePayload({ event, data: asJson(encoded) })),
    Effect.mapError((error) => new FeedPayloadInvalid({ event, message: `the payload of ${JSON.stringify(event)} cannot be sent: ${error.message}`, cause: error })),
  )
}

/** Digits alone, as `encodeSse` writes a record's `seq`. */
const CURSOR = /^\d{1,15}$/

/**
 * The cursor a reconnecting client names in its `Last-Event-ID` header: the `seq` of the last record it got, or
 * none when it names none or names something that is no record's place. A host passes it to `Feed.frames` as
 * `after`, with its own fallback (0, the whole journal, or a cursor of its own).
 *
 * @public
 */
export const afterOf = (lastEventId: string | ReadonlyArray<string> | undefined): Option.Option<Seq> =>
  Option.fromNullishOr(Array.isArray(lastEventId) ? lastEventId[0] : lastEventId).pipe(
    Option.map((id) => id.trim()),
    Option.filter((id) => CURSOR.test(id)),
    Option.flatMap((id) => Result.getSuccess(Schema.decodeUnknownResult(Seq)(Number(id)))),
  )

/**
 * A journal read for a feed, held to its owner: the journal when its header names `owner`, else `NotOwner`. A
 * plugin's owner (`plugin.`, `isReservedOwner`) is no person's, so a session a plugin keeps (an owner's knowledge, ADR
 * 0046) is never fed, whatever the host names. Pure: the check the feed makes on every read, before any frame.
 */
export const ownedBy = (journal: Journal, owner: Owner): Result.Result<Journal, FeedRefused> =>
  journal.header.owner === owner && !isReservedOwner(owner)
    ? Result.succeed(journal)
    : Result.fail(new FeedRefused({ reason: "NotOwner", session: journal.header.id, message: `session ${journal.header.id} is not this owner's` }))

/**
 * A store's refusal as a feed's: a session the store never created is `Missing`; any other storage failure stays
 * the store's.
 */
export const refusalOf = (session: SessionId) => (error: JournalStorageError): FeedRefused | JournalStorageError =>
  error.reason === "SessionMissing"
    ? new FeedRefused({ reason: "Missing", session, message: `no session has the id ${session}` })
    : error

/**
 * The next wait between two reads of a feed: the poll interval once records came, else twice the last wait, at least
 * the poll interval and at most its cap.
 */
export const nextPollMs = (lastMs: number, options: { readonly pollMs: number; readonly maxPollMs: number }, received: boolean): number =>
  received ? options.pollMs : Math.min(options.maxPollMs, Math.max(options.pollMs, lastMs * 2))

/**
 * How long a caught-up feed waits before it reads again, from `now`: its poll's wait, cut short when a heartbeat
 * comes due (`heartbeatDue`, the last frame of any kind and the heartbeat interval) or the feed's time ends; never
 * below 0.
 */
export const nextWaitMs = (now: number, at: { readonly delayMs: number; readonly heartbeatDue: number; readonly endsAt: number }): number =>
  Math.max(0, Math.min(at.delayMs, at.heartbeatDue - now, at.endsAt - now))

/**
 * The status a response gets for a feed that failed before it wrote anything: 403 for a refusal (another owner's
 * session and one that does not exist alike, so a refusal says nothing of which), 503 for a store that cannot be
 * reached now, 500 for anything else (a store that cannot be read, a projection or a live stream that failed, a
 * defect).
 *
 * @public
 */
export const statusOf = (failure: Option.Option<unknown>): number => Option.match(failure, {
  onNone: () => 500,
  onSome: (error) => Predicate.isTagged(error, "FeedRefused")
    ? 403
    : Predicate.isTagged(error, "JournalStorageError") && Predicate.hasProperty(error, "reason") && error.reason === "Unavailable" ? 503 : 500,
})
