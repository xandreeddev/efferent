import { Schema } from "effect"
import type { Option } from "effect"
import { SessionId } from "@xandreed/core"
import type { SessionHeader } from "@xandreed/core"

/**
 * The most sessions one page of `SessionIndex.owned` holds (ADR 0049).
 *
 * @public
 */
export const SESSION_PAGE_LIMIT = 500

/**
 * How many sessions a page of `SessionIndex.owned` holds when the caller names no limit (ADR 0049).
 *
 * @public
 */
export const SESSION_PAGE = 100

/**
 * Where a page of an owner's sessions ended (ADR 0049): the last session it held, by when it was created and its id.
 * The next page starts after it, so a session created meanwhile is never listed twice nor skipped among those after it.
 *
 * @public
 */
export const SessionCursor = Schema.Struct({ createdAt: Schema.Number, id: SessionId })
export type SessionCursor = typeof SessionCursor.Type

/**
 * What a page of an owner's sessions is asked for: those after `after` (from the first when left out), at most `limit`
 * (`SESSION_PAGE` when left out; a whole number of 1 to `SESSION_PAGE_LIMIT`, any other a defect of the call).
 *
 * @public
 */
export interface SessionPageRequest {
  readonly after?: SessionCursor
  readonly limit?: number
}

/**
 * A page of an owner's sessions: their headers, by when each was created, then by id in the order of its UTF-8 bytes
 * (code points); and where the next page starts, none when no session of the owner comes after these.
 *
 * @public
 */
export interface SessionPage {
  readonly sessions: ReadonlyArray<SessionHeader>
  readonly next: Option.Option<SessionCursor>
}
