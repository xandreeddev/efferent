import { Effect, Option, Ref } from "effect"
import { SessionRefused, turnStarted } from "@xandreed/core"
import type { Admit, JournalStorage, JournalStorageError, Owner, Seq, SessionId, StoredEvent, TurnNumber } from "@xandreed/core"

/**
 * A turn's start stored at `place`, inside the host's admission (ADR 0045) when it gave one, or none when another
 * writer took the place. The admission is around the store's own append, before a conflict is read as none: a start
 * that lost its place fails inside it, so a host's transaction around it rolls back, and the next try is admitted
 * again. An admission that refuses or breaks after the store kept the start leaves a start no turn holds: on a store
 * outside the host's transaction it is still in the journal, and is closed (`unadmitted`); a start the host's
 * transaction rolled back is not, and nothing is done. Under a claim (ADR 0044) the start records the hold. The
 * admission is told the session's owner as its header names it, and a host's `NotAdmitted` refuses the turn as
 * `SessionRefused` `NotAdmitted` in the host's words (ADR 0049).
 */
export const startWithAdmission = (
  storage: typeof JournalStorage.Service,
  holdFor: Option.Option<number>,
  admit: Admit | undefined,
  unadmitted: (id: SessionId, started: StoredEvent) => Effect.Effect<void>,
) => (id: SessionId, owner: Owner, place: Seq, turn: TurnNumber): Effect.Effect<Option.Option<StoredEvent>, JournalStorageError | SessionRefused> => {
  const draft = turnStarted(turn, Option.getOrUndefined(holdFor))
  const conflict = (stored: Effect.Effect<StoredEvent, JournalStorageError | SessionRefused>) => stored.pipe(
    Effect.map(Option.some),
    Effect.catchTag("JournalStorageError", (error) => error.reason === "SeqConflict" ? Effect.succeed(Option.none<StoredEvent>()) : Effect.fail(error)),
  )
  if (admit === undefined) return conflict(storage.append(id, place, turn, draft))
  return Effect.flatMap(Ref.make(Option.none<StoredEvent>()), (kept) => conflict(
    admit(Effect.tap(storage.append(id, place, turn, draft), (started) => Ref.set(kept, Option.some(started))), { id, turn, owner }).pipe(
      Effect.onError(() => Effect.flatMap(Ref.get(kept), Option.match({ onNone: () => Effect.void, onSome: (started) => unadmitted(id, started) }))),
      Effect.catchTag("NotAdmitted", (refused) => Effect.fail(new SessionRefused({ reason: "NotAdmitted", message: refused.message }))),
    )))
}
