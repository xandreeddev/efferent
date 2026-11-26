import { Schema } from "effect"
import { Seq, SessionId } from "@xandreed/core"

/**
 * The name a frame carries on the wire, its SSE `event`: one line of text with no space at either end, never `ready`,
 * the feed's own frame. A name that could end the line it is written on (CR, LF or NUL) is refused, so no name a host
 * gives can add a field to a block.
 *
 * @public
 */
export const FeedEvent = Schema.Trimmed.check(
  Schema.isNonEmpty(),
  Schema.makeFilter((name) => !/[\r\n\0]/.test(name) || "a feed's event name holds no CR, LF or NUL"),
  Schema.makeFilter((name) => name !== "ready" || "ready is the feed's own frame"),
).pipe(Schema.brand("FeedEvent"))
export type FeedEvent = typeof FeedEvent.Type

/**
 * What a frame carries to the client: a JSON object, sent as one line of JSON.
 *
 * @public
 */
export const FeedData = Schema.JsonObject
export type FeedData = typeof FeedData.Type

/**
 * What a host makes of a stored record, or of something it says live: an event name and its data.
 *
 * @public
 */
export const FeedPayload = Schema.Struct({ event: FeedEvent, data: FeedData })
export type FeedPayload = typeof FeedPayload.Type

/**
 * A stored record as the client gets it: its place in the journal (`seq`), which is the SSE `id`, so a client that
 * reconnects says where it was (`Last-Event-ID`), and what the host's projection made of it.
 *
 * @public
 */
export const FeedRecord = Schema.TaggedStruct("FeedRecord", { seq: Seq, event: FeedEvent, data: FeedData })
export type FeedRecord = typeof FeedRecord.Type

/**
 * Something the journal never stores (a reply as it streams, a preview, a handshake), sent with no `id`: a client's
 * last event id stays the last record's, so a live frame never moves its cursor, and a client that reconnects gets
 * only what the journal kept.
 *
 * @public
 */
export const FeedLive = Schema.TaggedStruct("FeedLive", { event: FeedEvent, data: FeedData })
export type FeedLive = typeof FeedLive.Type

/**
 * Sent once, after the records the journal held when the feed read it first: the client has caught up.
 *
 * @public
 */
export const FeedReady = Schema.TaggedStruct("FeedReady", {})
export type FeedReady = typeof FeedReady.Type

/**
 * Sent when the feed has sent nothing for its heartbeat interval, so a proxy keeps the connection open.
 *
 * @public
 */
export const FeedHeartbeat = Schema.TaggedStruct("FeedHeartbeat", {})
export type FeedHeartbeat = typeof FeedHeartbeat.Type

/**
 * A frame of a feed: a stored record, a live frame, ready or a heartbeat.
 *
 * @public
 */
export const FeedFrame = Schema.Union([FeedRecord, FeedLive, FeedReady, FeedHeartbeat])
export type FeedFrame = typeof FeedFrame.Type

/**
 * Why a feed was refused: no session has the id (`Missing`), or the session is another owner's (`NotOwner`).
 *
 * @public
 */
export const FeedRefusedBecause = Schema.Literals(["Missing", "NotOwner"])
export type FeedRefusedBecause = typeof FeedRefusedBecause.Type

/**
 * A feed asked for a session that does not exist, or for another owner's. It comes before any frame: a refused feed
 * sends nothing.
 *
 * @public
 */
export class FeedRefused extends Schema.TaggedError<FeedRefused>()("FeedRefused", {
  reason: FeedRefusedBecause,
  session: SessionId,
  message: Schema.String,
}) {}

/**
 * A payload that is not one a feed can send: a value its schema does not encode, an encoded form that is no JSON
 * object, or an event name that is no `FeedEvent`. The failure it wraps is its `cause`.
 *
 * @public
 */
export class FeedPayloadInvalid extends Schema.TaggedError<FeedPayloadInvalid>()("FeedPayloadInvalid", {
  event: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * The first block of every SSE response: a client that loses the connection tries again after a second. It holds
 * no frame.
 *
 * @public
 */
export const ssePreamble = "retry: 1000\n\n"

/**
 * How many live frames a feed holds for its client: those that come before the ready frame, and those a slow client
 * has not taken. At the bound it takes no more from the host's stream until the client takes some.
 *
 * @public
 */
export const LIVE_HELD = 256

/**
 * How many records a feed projects and sends at a time: a read that finds more (a client catching up on a long
 * journal) is sent in pages of this many, the next page taken once the client has taken the last.
 *
 * @public
 */
export const FEED_PAGE = 500
