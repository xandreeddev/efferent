import { Effect, Option, Result } from "effect"
import { currentFormat, readJournal, Sessions } from "@xandreed/core"
import type { JournalStorageError, SessionHeader, SessionId, StoredEvent, UnknownRecord } from "@xandreed/core"
import { FACTS_OWNER } from "./facts.entity.js"
import { FACTS_VOCABULARY } from "./facts.entity.functions.js"

const decodeFacts = readJournal(FACTS_VOCABULARY)

/**
 * The memory session among a store's headers: the first by creation that the plugin owns, that continues no
 * other, and that this kernel reads. One written in another journal format is passed over, as a host passes over
 * such a conversation: old journals are not migrated, and the facts start again in a new session.
 */
export const memoryAmong = (headers: ReadonlyArray<SessionHeader>): Option.Option<SessionId> =>
  Option.map(
    Option.fromNullishOr(headers.find((header) => header.owner === FACTS_OWNER && header.parent === undefined && Result.isSuccess(currentFormat(header)))),
    (header) => header.id,
  )

/**
 * The memory session's journal (ADR 0014), or none when there is no memory session: reading stores nothing, and no
 * session is created. What a reader of facts folds (`factsOf`), whichever plugin reads them.
 */
export const memoryJournal: Effect.Effect<ReadonlyArray<StoredEvent>, JournalStorageError | UnknownRecord, Sessions> = Effect.gen(function* () {
  const sessions = yield* Sessions
  return yield* Option.match(memoryAmong(yield* sessions.list), {
    onNone: () => Effect.succeed<ReadonlyArray<StoredEvent>>([]),
    onSome: (id) => Effect.flatMap(sessions.read(id), (journal) => Effect.fromResult(decodeFacts(journal.events))),
  })
})
