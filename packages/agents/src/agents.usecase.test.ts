import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Ref, Schema } from "effect"
import { Sessions, stored, storedEvent } from "@xandreed/core"
import { showView, ViewId } from "@xandreed/sdk"
import { PullNumber, RepoName, runReviewDemo } from "@xandreed/review"
import { currentPage, inspect, startPage } from "./agents.usecase.js"
import { hostKernel } from "./http.adapter.js"
import { localReviews } from "./reviewer.adapter.js"
import { Reviewer } from "./reviewer.port.js"

const services = Layer.merge(hostKernel, localReviews({ enabled: false, model: "claude", maxCost: 1 }, "/unused", {}))

test("a truncated review shows a high risk unresolved claim ahead of lower risk confirmations", () =>
  Effect.runPromise(Effect.gen(function* () {
    const sessions = yield* Sessions
    const id = yield* sessions.create({ owner: "scope-test" })
    const example = yield* runReviewDemo()
    const finding = example.reported[0]!
    const source = Reviewer.of({
      settings: { enabled: false, model: "claude", maxCost: 1 },
      review: () => Effect.succeed({
        ...example, coverageComplete: false,
        reported: Array.from({ length: 60 }, (_, i) => ({ ...finding, path: "src/part-" + i + ".ts" })),
        unsettled: [{ ...finding, path: "src/checkout.ts", severity: "high", claim: "A possible duplicate charge." }],
      }),
    })
    yield* Effect.gen(function* () {
      yield* startPage(id)
      const page = yield* currentPage(id)
      if (page._tag !== "Review") return yield* Effect.die("expected a review")
      expect(page.report.risk).toBe("high")
      expect(page.report.findings).toHaveLength(60)
      expect(page.report.findings[0]).toMatchObject({
        path: "src/checkout.ts", status: "unsure", card: { title: "A possible duplicate charge." },
      })
      expect(page.report.notes.items).toContain("Showing 60 of 61 findings.")
    }).pipe(Effect.provideService(Reviewer, source))
  }).pipe(Effect.provide(hostKernel))))

test("a competing tab and a replay cannot start the same paid action twice", () =>
  Effect.runPromise(Effect.gen(function* () {
    const sessions = yield* Sessions
    const id = yield* sessions.create({ owner: "desk-test" })
    const started = yield* Deferred.make<void>()
    const finish = yield* Deferred.make<void>()
    const calls = yield* Ref.make(0)
    const example = yield* runReviewDemo()
    const fake = Reviewer.of({
      settings: { enabled: true, model: "claude", maxCost: 1 },
      review: (action) => Effect.gen(function* () {
        if (action._tag === "Run") {
          yield* Ref.update(calls, (n) => n + 1)
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(finish)
        }
        return example
      }),
    })
    yield* Effect.gen(function* () {
      yield* startPage(id)
      const { revision } = yield* currentPage(id)
      const command = { _tag: "Run", revision, repo: RepoName.make("example/store"), number: PullNumber.make(42) } as const
      const first = yield* Effect.forkChild(inspect(id, command))
      yield* Deferred.await(started)
      expect(yield* Effect.flip(inspect(id, command))).toMatchObject({ _tag: "SessionRefused" })
      yield* Deferred.succeed(finish, undefined)
      expect(yield* Fiber.join(first)).toMatchObject({ report: { source: "live" } })
      expect(yield* Effect.flip(inspect(id, command))).toMatchObject({ status: 409 })
      expect(yield* Ref.get(calls)).toBe(1)
    }).pipe(Effect.provideService(Reviewer, fake))
  }).pipe(Effect.provide(hostKernel))))

test("incomplete turns cannot overlay a previous screen, and replay rejects unknown required state", () =>
  Effect.runPromise(Effect.gen(function* () {
    const sessions = yield* Sessions
    const id = yield* sessions.create({ owner: "replay-test" })
    yield* startPage(id)
    const first = yield* currentPage(id)
    yield* Effect.flip(sessions.turn(id, (open) => Effect.gen(function* () {
      yield* open.append(showView(ViewId.make("notes"), { _tag: "List", items: ["incomplete"] }))
      return yield* Effect.fail("disconnected")
    })))
    expect(yield* currentPage(id)).toEqual(first)
    const future = (skippable: boolean) => sessions.turn(id, (open) => open.append(stored(
      storedEvent("agents", "future", { data: Schema.Struct({}), skippable, tags: ["agents.state"] }), {},
    )))
    yield* future(true)
    expect(yield* currentPage(id)).toEqual(first)
    yield* future(false)
    expect(yield* Effect.flip(currentPage(id))).toMatchObject({ status: 503 })
  }).pipe(Effect.provide(services))))
