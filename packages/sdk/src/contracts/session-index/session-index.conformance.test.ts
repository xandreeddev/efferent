import { describe, expect, test } from "bun:test"
import { Array as Arr, Context, Effect, Layer, Order } from "effect"
import { byCreation, JournalStorage } from "@xandreed/core"
import type { ConformanceCheck } from "@xandreed/core"
import { erasableInProcessJournal } from "../../plugins/journal-in-process/journal.adapter.js"
import { sessionIndexConformance } from "./session-index.conformance.js"
import { SESSION_PAGE, SESSION_PAGE_LIMIT } from "./session-index.entity.js"
import { ownedPageOf } from "./session-index.entity.functions.js"
import type { SessionIndexSubject } from "./session-index.conformance.js"
import { SessionIndex } from "./session-index.port.js"

/*
 * The session index kit (ADR 0049): its checks, the in-process journals passing them, and a careless index for each
 * check that fails it and no other.
 */

type IndexShape = Context.Service.Shape<typeof SessionIndex>
type StorageShape = Context.Service.Shape<typeof JournalStorage>

const failedChecks = (checks: ReadonlyArray<ConformanceCheck>) =>
  Effect.runPromise(Effect.forEach(checks, (check) => Effect.result(check.run).pipe(
    Effect.map((result) => result._tag === "Failure" ? [result.failure.check === check.id ? check.id : `${check.id} reported as ${result.failure.check}`] : [])), { concurrency: 1 }))
    .then((failed) => Arr.sort(failed.flat(), Order.String))

/** The erasable in-process journal's index, changed by `change`, given the stock one and its storage. */
const careless = (change: (stock: IndexShape, storage: StorageShape) => Partial<IndexShape>): SessionIndexSubject => ({
  open: Effect.map(Layer.build(erasableInProcessJournal()), (built) => {
    const storage = Context.get(built, JournalStorage)
    const stock = Context.get(built, SessionIndex)
    return { storage, index: SessionIndex.of({ ...stock, ...change(stock, storage) }) }
  }),
})

describe("the session index kit", () => {
  test("has the checks its doc comment lists, and passes on the in-process journal that can erase", async () => {
    const stock = careless(() => ({}))
    expect(sessionIndexConformance(stock).map((check) => check.id)).toEqual(["alone", "order", "paged", "ties", "limit", "default", "children", "children-paged"])
    expect(await failedChecks(sessionIndexConformance(stock))).toEqual([])
  })

  test("each careless index fails the check of what it is careless about, and between them every check", async () => {
    const failed = {
      // Lists every owner's sessions as the owner's asked for: another's session is in the first list and among the pages.
      everyone: await failedChecks(sessionIndexConformance(careless((stock, storage) => ({
        owned: (owner, request = {}) => Effect.andThen(stock.owned(owner, request), Effect.map(storage.list, (all) =>
          ownedPageOf(all.map((header) => ({ ...header, owner })), owner, request, request.limit ?? SESSION_PAGE))),
      })))),
      // Orders a tie by code units, as `Order.String` does.
      byUnits: await failedChecks(sessionIndexConformance(careless((stock) => ({
        owned: (owner, request) => Effect.map(stock.owned(owner, request), (page) => ({ ...page, sessions: Arr.sort(page.sessions, byCreation) })),
      })))),
      // Starts the next page at the cursor itself: the last session of a page is listed again.
      repeating: await failedChecks(sessionIndexConformance(careless((stock) => ({
        owned: (owner, request) => request?.after === undefined ? stock.owned(owner, request) : stock.owned(owner, { ...request, after: { ...request.after, createdAt: request.after.createdAt - 1 } }),
      })))),
      // Takes any limit, as many sessions as asked.
      unbounded: await failedChecks(sessionIndexConformance(careless((stock) => ({
        owned: (owner, request) => stock.owned(owner, { ...request, limit: Math.min(500, Math.max(1, Math.floor(request?.limit ?? 100))) }),
      })))),
      // Starts the next page after the cursor's time alone: the sessions made at that time after its id are skipped.
      timeOnly: await failedChecks(sessionIndexConformance(careless((stock, storage) => ({
        owned: (owner, request = {}) => request.after === undefined
          ? stock.owned(owner, request)
          : Effect.flatMap(stock.owned(owner, { limit: SESSION_PAGE_LIMIT }), (all) => Effect.succeed(ownedPageOf(all.sessions.filter((header) => header.createdAt > (request.after?.createdAt ?? 0)), owner, {}, request.limit ?? SESSION_PAGE))),
      })))),
      // Gives a page asked for with no limit as many sessions as the largest page holds.
      generous: await failedChecks(sessionIndexConformance(careless((stock) => ({
        owned: (owner, request = {}) => stock.owned(owner, { ...request, limit: request.limit ?? SESSION_PAGE_LIMIT }),
      })))),
      // Lists only children that share the parent's own owner: misses plugin.* or other-owner sub-agents in both checks.
      sameOwnerChildren: await failedChecks(sessionIndexConformance(careless((stock, storage) => ({
        children: (parent, request) => Effect.flatMap(storage.list, (all) => {
          const parentOwner = all.find((header) => header.id === parent)?.owner
          return Effect.map(stock.children(parent, request), (page) => ({ ...page, sessions: page.sessions.filter((header) => header.owner === parentOwner) }))
        }),
      })))),
      // Orders children ties by code units (`byCreation`) instead of code points.
      childrenByUnits: await failedChecks(sessionIndexConformance(careless((stock) => ({
        children: (parent, request) => Effect.map(stock.children(parent, { limit: request?.limit ?? SESSION_PAGE }), (page) => ({ ...page, sessions: Arr.sort(page.sessions, byCreation) })),
      })))),
    }
    expect(failed).toEqual({
      everyone: ["alone", "paged"],
      byUnits: ["order"],
      repeating: ["paged", "ties"],
      unbounded: ["limit"],
      generous: ["default"],
      timeOnly: ["ties"],
      sameOwnerChildren: ["children", "children-paged"],
      childrenByUnits: ["children-paged"],
    })
  })
})
