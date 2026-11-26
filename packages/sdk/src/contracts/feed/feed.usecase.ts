import { Cause, Effect, Exit, Ref, Stream } from "effect"
import { JournalStorage } from "@xandreed/core"
import type { Journal, JournalStorageError, Owner, Seq, SessionId } from "@xandreed/core"
import { ssePreamble } from "./feed.entity.js"
import type { FeedFrame, FeedRefused } from "./feed.entity.js"
import { encodeSse, ownedBy, refusalOf, statusOf } from "./feed.entity.functions.js"
import type { SsePeer } from "./feed.port.js"

/**
 * A session's journal for its owner, the check a feed makes before its first frame: the header and the records from
 * `from` on (all of them without it), when the header names `owner`; else `FeedRefused` (`Missing`, `NotOwner`). A
 * host reads with it what its client starts from (a snapshot it folds itself, a page of history), or checks a feed
 * before it answers with a stream, so a refused one gets a status of its own.
 *
 * @public
 */
export const ownedJournal = Effect.fn("feed.owned_journal")(function* (session: SessionId, owner: Owner, from?: Seq) {
  const storage = yield* JournalStorage
  const journal: Journal = yield* storage.read(session, from).pipe(Effect.mapError(refusalOf(session)))
  return yield* Effect.fromResult(ownedBy(journal, owner))
}) satisfies (session: SessionId, owner: Owner, from?: Seq) => Effect.Effect<Journal, FeedRefused | JournalStorageError, JournalStorage>

/**
 * Serve a feed's frames to one SSE client: the preamble, then a block for each frame (`encodeSse`), until the frames
 * end or the client leaves (`peer.closed`); then the response is ended (`peer.end`), never for a client that left.
 * Nothing is written before the first frame, so a feed that fails before it is answered with a status of its own
 * (`peer.refuse(statusOf(failure))`: 403 for a refusal, 503 for a store that cannot be reached, 500 otherwise) and no
 * stream a browser would reconnect to. A feed that fails after its first frame ends the response. Either way the
 * response is ended, and the failure is the call's, for the host to log.
 *
 * @public
 */
export const serveSse = <E, R>(frames: Stream.Stream<FeedFrame, E, R>, peer: SsePeer): Effect.Effect<void, E, R> =>
  Effect.flatMap(Ref.make(false), (started) => {
    const first = Ref.getAndSet(started, true)
    const send = (frame: FeedFrame) => Effect.flatMap(first, (sent) =>
      sent ? peer.write(encodeSse(frame)) : Effect.andThen(peer.write(ssePreamble), peer.write(encodeSse(frame))))
    return Stream.runForEach(frames, send).pipe(
      Effect.exit,
      Effect.flatMap((exit) => Effect.flatMap(Ref.get(started), (wrote) => Exit.match(exit, {
        // Frames that ended with none still make a response, its preamble alone.
        onSuccess: () => Effect.andThen(wrote ? Effect.void : peer.write(ssePreamble), peer.end),
        onFailure: (cause) => Effect.andThen(wrote ? peer.end : peer.refuse(statusOf(Cause.findErrorOption(cause))), exit),
      }))),
    )
  }).pipe(Effect.raceFirst(peer.closed), Effect.withSpan("feed.serve_sse"))
