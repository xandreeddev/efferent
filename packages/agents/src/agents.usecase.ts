import { Effect, Match } from "effect"
import { Sessions } from "@xandreed/core"
import type { OpenSession, SessionId, StoredDraft } from "@xandreed/core"
import type { Locale } from "./locale.entity.js"
import type { ReviewAction } from "./desk.entity.js"
import { draw, lastScreen, reviewRecords } from "./screen.entity.functions.js"
import { RequestRefused } from "./screen.entity.js"
import { Reviewer } from "./reviewer.port.js"

const conflict = new RequestRefused({ status: 409, message: "This page changed. Reload the current step." })

const read = Effect.fnUntraced(function* (id: SessionId) {
  const { events } = yield* (yield* Sessions).read(id)
  return yield* Effect.fromResult(lastScreen(id, events))
})

/** The browser always receives the same fold, including on the turn that wrote it. */
export const currentPage = Effect.fn("agents.current")(function* (id: SessionId, locale?: Locale) {
  const current = yield* read(id)
  const settings = (yield* Reviewer).settings
  return yield* Effect.fromResult(draw(current, settings, locale))
})

const save = (open: OpenSession, records: ReadonlyArray<StoredDraft>) =>
  Effect.forEach(records, (record) => open.append(record), { concurrency: 1, discard: true })

const review = Effect.fnUntraced(function* (request: ReviewAction) {
  const reviewer = yield* Reviewer
  if (request._tag === "Run" && !reviewer.settings.enabled) {
    return yield* Effect.fail(new RequestRefused({ status: 403, message: "Live review is disabled." }))
  }
  const summary = yield* reviewer.review(request).pipe(
    Effect.mapError((error) => new RequestRefused({ status: error.reason === "run" ? 502 : 422, message: error.message })),
    Effect.timeoutOrElse({ duration: "12 minutes", orElse: () =>
      Effect.fail(new RequestRefused({ status: 503, message: "The review timed out. Check the records before trying again." })) }),
  )
  const source = Match.valueTags(request, {
    Example: () => "example" as const,
    Diff: () => "diff" as const,
    Inspect: () => "import" as const,
    Run: () => "live" as const,
  })
  return reviewRecords(summary, source)
})

export const startPage = Effect.fn("agents.start")(function* (id: SessionId) {
  const sessions = yield* Sessions
  yield* sessions.turn(id, (open) => Effect.gen(function* () {
    const records = yield* review({ _tag: "Example", revision: "initial" })
    yield* save(open, records)
  }))
})

export const inspect = Effect.fn("agents.inspect")(function* (id: SessionId, action: ReviewAction, locale?: Locale) {
  const sessions = yield* Sessions
  yield* sessions.turn(id, (open) => Effect.gen(function* () {
    const current = yield* Effect.fromResult(lastScreen(id, yield* open.journal))
    if (action.revision !== current.revision) return yield* Effect.fail(conflict)
    yield* save(open, yield* review(action))
  }))
  return yield* currentPage(id, locale)
})
