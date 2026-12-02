import { Context } from "effect"
import type { Effect, Option, Stream } from "effect"
import type { EventName, JournalStorageError, Owner, Seq, SessionId, StoredEvent } from "@xandreed/core"
import type { FeedFrame, FeedLive, FeedPayload, FeedPayloadInvalid, FeedRefused } from "./feed.entity.js"

/**
 * What a host makes of one stored record for its client: a payload, or none to send nothing for it (the cursor
 * passes it all the same). It is given the record whole, its envelope's message included, and it is an Effect, so
 * a host can render HTML or read a store of its own; what it needs (`R`) is what the feed's stream needs, provided
 * where the connection runs it, and its failure (`E`, the host's own) ends the feed.
 *
 * @public
 */
export type FeedProjection<E = never, R = never> = (record: StoredEvent) => Effect.Effect<Option.Option<FeedPayload>, E, R>

/**
 * How one client's frames are made, beside the session, its owner, the cursor and the projection.
 *
 * @public
 */
export interface FeedFramesOptions<EL = never, RL = never> {
  /**
   * The record names the projection is given (left out or empty: every record). A record of another name is never
   * projected; the cursor passes it all the same.
   */
  readonly names?: ReadonlyArray<EventName>
  /**
   * Frames the journal never stores, the host's own: a reply as it streams, a preview. A host whose writes and feed
   * run in different processes brings its own here. The feed follows this stream before it reads the journal, holds
   * what it gives (at most `LIVE_HELD` frames, then it takes no more until the client takes some) and sends each
   * after the ready frame, in order. A live stream that ends stops only the live frames; one that fails fails the
   * feed; the feed ends when its journal side does.
   */
  readonly live?: Stream.Stream<FeedLive, EL, RL>
}

/**
 * What can end a feed: a refusal before any frame, a store that fails, or a payload no feed can send. A projection's
 * failure and a live stream's are the host's own, beside these.
 *
 * @public
 */
export type FeedFailure = FeedRefused | FeedPayloadInvalid | JournalStorageError

/**
 * A session's stored records for a browser, as frames, from a cursor on (ADR 0039).
 *
 * - The session's journal header must name `owner`: the first read checks it, and a session that is another
 *   owner's (`NotOwner`) or that does not exist (`Missing`) is `FeedRefused`, the stream's failure before any frame.
 * - Every record after `after` (a `Seq`, 0 for the whole journal) comes in journal order, once, with no gap, each
 *   through `project` (of the `names` asked for, when given) as a `FeedRecord` whose `seq` is the record's; then one
 *   `FeedReady`; then each record stored after, as it is stored; a `FeedHeartbeat` when the feed has sent nothing
 *   for a while. The cursor passes a record the projection sent nothing for.
 * - Live frames (`live`) come after the ready frame, in order, with no `seq`: they never move a client's cursor.
 * - The stream ends after the plugin's longest duration, and the client reconnects from its cursor; a store that
 *   fails, a payload no feed can send (`FeedPayloadInvalid`), or the host's projection or live stream failing,
 *   fails it.
 *
 * The feed reads the journal and nothing else; it writes nothing and runs no turn. `feedConformance` is the
 * contract as runnable checks.
 *
 * @public
 */
export class Feed extends Context.Service<Feed, {
  /** The frames of `session`'s journal after `after`, for `owner`; the stream needs what the projection and the live stream need. */
  readonly frames: <E = never, R = never, EL = never, RL = never>(
    session: SessionId,
    owner: Owner,
    after: Seq,
    project: FeedProjection<E, R>,
    options?: FeedFramesOptions<EL, RL>,
  ) => Stream.Stream<FeedFrame, FeedFailure | E | EL, R | RL>
}>()("@xandreed/sdk/Feed") {}

/**
 * One client of a feed over SSE, whatever the server: `write` sends a chunk of text, `closed` completes when the
 * client leaves, `end` ends the response after the last frame, and `refuse` answers a response nothing was written to
 * with a status of its own. The Node entry's `sseNodePeer` is one over a `node:http` response; a host on another
 * server writes its own.
 *
 * @public
 */
export interface SsePeer {
  /** Send a chunk of text: the preamble, or a frame's block. */
  readonly write: (chunk: string) => Effect.Effect<void>
  /** Completes when the client has left. */
  readonly closed: Effect.Effect<void>
  /** End the response once the last frame was written; never run for a client that left. */
  readonly end: Effect.Effect<void>
  /** End a response nothing was written to with `status` and no body (a peer that already wrote ends it as `end` does). */
  readonly refuse: (status: number) => Effect.Effect<void>
}
