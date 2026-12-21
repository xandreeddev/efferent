import { describe, expect, test } from "bun:test"
import { Array as Arr, Context, Effect, Layer, Order, Ref } from "effect"
import { JournalStorage } from "@xandreed/core"
import type { ConformanceCheck, Journal, SessionId } from "@xandreed/core"
import { erasableInProcessJournal } from "../../plugins/journal-in-process/journal.adapter.js"
import { journalErasureConformance } from "./erasure.conformance.js"
import type { JournalErasureSubject } from "./erasure.conformance.js"
import { JournalErasure } from "./erasure.port.js"

/*
 * The erasure kit (ADR 0046): its checks, the in-process journal passing them, and a careless store for each check
 * that fails it and no other.
 */

type StorageShape = Context.Service.Shape<typeof JournalStorage>
type ErasureShape = Context.Service.Shape<typeof JournalErasure>

/** The ids of the checks of a kit that fail, sorted; a failure that names another check is told apart. */
const failedChecks = (checks: ReadonlyArray<ConformanceCheck>) =>
  Effect.runPromise(Effect.forEach(checks, (check) => Effect.result(check.run).pipe(
    Effect.map((result) => result._tag === "Failure" ? [result.failure.check === check.id ? check.id : `${check.id} reported as ${result.failure.check}`] : [])), { concurrency: 1 }))
    .then((failed) => Arr.sort(failed.flat(), Order.String))

/** The in-process journal with erasure, its calls changed by `change`, given the ones it changes. */
const careless = (change: (stock: { readonly storage: StorageShape; readonly erasure: ErasureShape }) => Effect.Effect<{ readonly storage?: StorageShape; readonly erasure?: Partial<ErasureShape> }>): JournalErasureSubject => ({
  open: Effect.gen(function* () {
    const built = yield* Layer.build(erasableInProcessJournal())
    const stock = { storage: Context.get(built, JournalStorage), erasure: Context.get(built, JournalErasure) }
    const changed = yield* change(stock)
    return { storage: changed.storage ?? stock.storage, erasure: JournalErasure.of({ ...stock.erasure, ...changed.erasure }) }
  }),
})

const stock: JournalErasureSubject = careless(() => Effect.succeed({}))

describe("the erasure kit", () => {
  test("has the checks its doc comment lists, and passes on the in-process journal that can erase", async () => {
    expect(journalErasureConformance(stock).map((check) => check.id)).toEqual(["erase", "erase-missing", "erase-again", "redact", "redact-whole", "redact-changed", "redact-missing"])
    expect(await failedChecks(journalErasureConformance(stock))).toEqual([])
  })

  test("each careless store fails the check of what it is careless about, and between them every check", async () => {
    const failed = {
      // Erases every session when asked for one it holds.
      everything: await failedChecks(journalErasureConformance(careless(({ storage, erasure }) => Effect.succeed({
        erasure: {
          erase: (id: SessionId) => Effect.flatMap(storage.list, (all) => all.some((header) => header.id === id)
            ? Effect.as(Effect.forEach(all, (header) => erasure.erase(header.id), { concurrency: 1 }), true)
            : Effect.succeed(false)),
        },
      })))),
      // Says it erased a session it never held.
      boastful: await failedChecks(journalErasureConformance(careless(({ erasure }) => Effect.succeed({ erasure: { erase: (id: SessionId) => Effect.as(erasure.erase(id), true) } })))),
      // Keeps an erased session's events, and gives them back to the session created under its id.
      hoarding: await failedChecks(journalErasureConformance(careless(({ storage, erasure }) => Effect.map(Ref.make(new Map<SessionId, Journal>()), (kept) => ({
        erasure: {
          erase: (id: SessionId) => Effect.andThen(
            storage.read(id).pipe(Effect.flatMap((journal) => Ref.update(kept, (all) => new Map([...all, [id, journal]]))), Effect.catchIf((error) => error.reason === "SessionMissing", () => Effect.void)),
            erasure.erase(id),
          ),
        },
        storage: {
          ...storage,
          read: (id: SessionId, from?: Parameters<StorageShape["read"]>[1]) => Effect.flatMap(storage.read(id, from), (journal) => Effect.map(Ref.get(kept), (all) => {
            const old = all.get(id)
            return old === undefined ? journal : { header: journal.header, events: [...old.events, ...journal.events] }
          })),
        },
      }))))),
      // Leaves a redacted event's message where it was.
      telling: await failedChecks(journalErasureConformance(careless(({ storage, erasure }) => Effect.succeed({
        erasure: {
          redact: (id, changes) => Effect.flatMap(storage.read(id), (journal) => erasure.redact(id, changes.map((change) => {
            const message = journal.events.find((event) => event.seq === change.place)?.message
            return message === undefined ? change : { ...change, draft: { ...change.draft, message } }
          }))),
        },
      })))),
      // Redacts the places the journal holds and passes over the others.
      partial: await failedChecks(journalErasureConformance(careless(({ storage, erasure }) => Effect.succeed({
        erasure: { redact: (id, changes) => Effect.flatMap(storage.read(id), (journal) => erasure.redact(id, changes.filter((change) => change.place <= journal.events.length))) },
      })))),
      // Takes a redaction of a session it does not hold for one with nothing to redact.
      // A store that redacts whatever is at a place now, not only the event the change was made from.
      blind: await failedChecks(journalErasureConformance(careless(({ storage, erasure }) => Effect.succeed({
        erasure: {
          redact: (id, changes) => Effect.flatMap(storage.read(id), (journal) => erasure.redact(id, changes.map((change) => {
            const now = journal.events.find((event) => event.seq === change.place)
            return now === undefined ? change : { ...change, was: now }
          }))),
        },
      })))),
      forgiving: await failedChecks(journalErasureConformance(careless(({ erasure }) => Effect.succeed({
        erasure: { redact: (id, changes) => erasure.redact(id, changes).pipe(Effect.catchIf((error) => error.reason === "SessionMissing", () => Effect.void)) },
      })))),
      // Hands back one unchanging checkpoint revision across an erase or a redaction.
      staleRevision: await failedChecks(journalErasureConformance(careless(({ storage }) => {
        const source = {}
        return Effect.succeed({
          storage: {
            ...storage,
            read: (id, from, options) => Effect.map(storage.read(id, from, options), (read) =>
              options?.checkpoint ? { ...read, revision: { source, version: 0 } } : read),
          },
        })
      }))),
    }
    expect(failed).toEqual({
      everything: ["erase"],
      boastful: ["erase-missing"],
      hoarding: ["erase-again"],
      telling: ["redact"],
      partial: ["redact-whole"],
      blind: ["redact-changed"],
      forgiving: ["redact-missing"],
      staleRevision: ["erase-again", "redact"],
    })
  })
})
