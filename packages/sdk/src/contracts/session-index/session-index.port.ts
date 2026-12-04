import { Context } from "effect"
import type { Effect } from "effect"
import type { JournalStorageError, Owner, SessionId } from "@xandreed/core"
import type { SessionPage, SessionPageRequest } from "./session-index.entity.js"

/**
 * What a store gives, beside `JournalStorage`, to list one owner's sessions or a session's direct children without
 * reading every header it holds (ADRs 0049 and 0051): a host that keeps many people's conversations in one store finds
 * one person's, and finds a conversation's sub-agent sessions whatever owner each bears.
 *
 * - `owned(owner, request?)`: a page of the sessions whose header names `owner`, by when each was created, then by id
 *   in the order of its UTF-8 bytes; those after `request.after`, at most `request.limit` (`SESSION_PAGE`, 100, when
 *   left out; a whole number of 1 to `SESSION_PAGE_LIMIT`, 500, any other a defect of the call), and the cursor the
 *   next page starts after, none when no session of the owner follows. A page is bounded: no call reads every session
 *   of the store into the process. An owner's is the header's own (`SessionHeader.owner`), never a root's: a helper's
 *   session made under another owner is that owner's, and a task's (`plugin.tasks`) no person's, so neither is listed
 *   with the person's conversations.
 * - `children(parent, request?)`: a page of the sessions whose header names `parent` (`SessionHeader.parent`, ADR 0006;
 *   never a branch's `branch.of`, ADR 0016, and never grandchildren), whatever `owner` each bears (its parent's, another
 *   owner's, or a reserved `plugin.*` owner), in the same order and under the same bounds as `owned`; a `parent` no
 *   session names lists none.
 *
 * A store that fails is `JournalStorageError`, as its reads are. `erasableInProcessJournal`, and on the Node entry
 * `erasableDirectoryJournal`, `erasableSqliteJournal`, `erasablePostgresJournal` and `postgresSessionIndex`, give it.
 * `sessionIndexConformance` is the contract as runnable checks.
 *
 * @public
 */
export class SessionIndex extends Context.Service<SessionIndex, {
  readonly owned: (owner: Owner, request?: SessionPageRequest) => Effect.Effect<SessionPage, JournalStorageError>
  readonly children: (parent: SessionId, request?: SessionPageRequest) => Effect.Effect<SessionPage, JournalStorageError>
}>()("@xandreed/sdk/SessionIndex") {}
