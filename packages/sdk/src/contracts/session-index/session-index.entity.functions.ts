import { Array as Arr, Option, Order } from "effect"
import type { Owner, SessionHeader, SessionId } from "@xandreed/core"
import { SESSION_PAGE, SESSION_PAGE_LIMIT } from "./session-index.entity.js"
import type { SessionCursor, SessionPage, SessionPageRequest } from "./session-index.entity.js"

/**
 * Texts in the order of their code points, which is the order of their UTF-8 bytes: the order a database compares
 * bytes in whatever its collation (`convert_to(text, 'UTF8')` in Postgres), so a store in memory and one in a database
 * page alike. It differs from code-unit order (`Order.String`) only where a character past U+FFFF meets one from
 * U+E000 to U+FFFF.
 *
 * @public
 */
export const codePointOrder: Order.Order<string> = (self, that) => {
  const a = Array.from(self)
  const b = Array.from(that)
  const shared = Math.min(a.length, b.length)
  for (let at = 0; at < shared; at++) {
    const left = a[at]?.codePointAt(0) ?? 0
    const right = b[at]?.codePointAt(0) ?? 0
    if (left !== right) return left < right ? -1 : 1
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1
}

/** The order an owner's sessions are paged in: by when each was created, then by id, by its code points. */
export const cursorOrder: Order.Order<SessionCursor> = Order.combine(
  Order.mapInput(Order.Number, (cursor: SessionCursor) => cursor.createdAt),
  Order.mapInput(codePointOrder, (cursor: SessionCursor) => cursor.id),
)

/** Where a session sits among an owner's, as a cursor. */
export const cursorOf = (header: SessionHeader): SessionCursor => ({ createdAt: header.createdAt, id: header.id })

/** A page's limit, `SESSION_PAGE` when none is asked; none for one that is no whole number of 1 to `SESSION_PAGE_LIMIT`. */
export const pageLimitOf = (request: SessionPageRequest): Option.Option<number> => {
  const limit = request.limit ?? SESSION_PAGE
  return Number.isInteger(limit) && limit >= 1 && limit <= SESSION_PAGE_LIMIT ? Option.some(limit) : Option.none()
}

const pageWhere = (headers: ReadonlyArray<SessionHeader>, keep: (header: SessionHeader) => boolean, request: SessionPageRequest, limit: number): SessionPage => {
  const after = request.after
  const matching = Arr.sort(
    headers.filter((header) => keep(header) && (after === undefined || cursorOrder(cursorOf(header), after) > 0)),
    Order.mapInput(cursorOrder, cursorOf),
  )
  const sessions = matching.slice(0, limit)
  const last = sessions.at(-1)
  return { sessions, next: matching.length > limit && last !== undefined ? Option.some(cursorOf(last)) : Option.none() }
}

/**
 * A page of `owner`'s sessions among `headers` (ADR 0049), for a store with no index of its own: those of the owner
 * after `request.after`, in `cursorOrder`, at most `limit`, and the cursor of the last when more follow. Pure.
 *
 * @public
 */
export const ownedPageOf = (headers: ReadonlyArray<SessionHeader>, owner: Owner, request: SessionPageRequest, limit: number): SessionPage =>
  pageWhere(headers, (header) => header.owner === owner, request, limit)

/**
 * A page of `parent`'s direct child sessions among `headers` (ADR 0051), for a store with no index of its own: those
 * whose `header.parent` is `parent` (whatever `owner` each bears, never a branch's `branch.of`) after `request.after`,
 * in `cursorOrder`, at most `limit`, and the cursor of the last when more follow. Pure.
 *
 * @public
 */
export const childrenPageOf = (headers: ReadonlyArray<SessionHeader>, parent: SessionId, request: SessionPageRequest, limit: number): SessionPage =>
  pageWhere(headers, (header) => header.parent === parent, request, limit)
