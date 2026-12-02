import { Context } from "effect"
import type { Effect } from "effect"
import type { JournalStorageError, Owner } from "@xandreed/core"
import type { SessionPage, SessionPageRequest } from "./session-index.entity.js"

/**
 * What a store gives, beside `JournalStorage`, to list one owner's sessions without reading every header it holds
 * (ADR 0049): a host that keeps many people's conversations in one store finds one person's.
 *
 * - `owned(owner, request?)`: a page of the sessions whose header names `owner`, by when each was created, then by id
 *   in the order of its UTF-8 bytes; those after `request.after`, at most `request.limit` (`SESSION_PAGE`, 100, when
 *   left out; a whole number of 1 to `SESSION_PAGE_LIMIT`, 500, any other a defect of the call), and the cursor the
 *   next page starts after, none when no session of the owner follows. A page is bounded: no call reads every session
 *   of the store into the process. An owner's is the header's own (`SessionHeader.owner`), never a root's: a helper's
 *   session made under another owner is that owner's, and a task's (`plugin.tasks`) no person's, so neither is listed
 *   with the person's conversations. A host finds those from the parents' journals, which name each one (a
 *   `startTask` result's `session`, a report's `from`, ADR 0049).
 *
 * A store that fails is `JournalStorageError`, as its reads are. `erasableInProcessJournal`, and on the Node entry
 * `erasableDirectoryJournal`, `erasableSqliteJournal`, `erasablePostgresJournal` and `postgresSessionIndex`, give it.
 * `sessionIndexConformance` is the contract as runnable checks.
 *
 * @public
 */
export class SessionIndex extends Context.Service<SessionIndex, {
  readonly owned: (owner: Owner, request?: SessionPageRequest) => Effect.Effect<SessionPage, JournalStorageError>
}>()("@xandreed/sdk/SessionIndex") {}
