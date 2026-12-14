import { describe, expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { DEFAULT_BUDGET, DEFAULT_REVIEW_MODEL, HAIKU_REVIEW_MODEL, ReviewSummary, runReviewDemo, runSafeReview } from "./index.js"
import { forgeEnvironment, readOnlyOptions } from "./safe-review.adapter.js"

describe("the library reviewer", () => {
  test("the offline demo uses the finder, harvest, checker and report codec with fresh state each run", async () => {
    const first = await Effect.runPromise(runReviewDemo())
    const again = await Effect.runPromise(runReviewDemo())
    expect(Schema.is(ReviewSummary)(first)).toBe(true)
    expect(first).toMatchObject({
      mode: "demo", model: "Scripted demo", complete: true, coverageComplete: true,
      verify: true, turns: 1, checks: 1, usage: { cost: 0, calls: 6 },
      reported: [{ path: "src/shipping.ts", line: 2, evidence: "  return subtotal > 50", checked: "The requirement includes $50. At that amount the new comparison returns false." }],
    })
    expect(first.run).not.toBe(again.run)
    expect(first.reported).toEqual(again.reported)
  })

  test("both fixed models review only the head under the operator's total cap", () => {
    for (const model of [DEFAULT_REVIEW_MODEL, HAIKU_REVIEW_MODEL]) {
      const options = readOnlyOptions(model, 0.4)
      expect(options).toMatchObject({
        model: model.model, verify: true, budget: { total: 0.4, find: 0.25, verify: 0.15 },
        prepare: { at: { _tag: "Head" }, skills: { _tag: "Off" }, run: [], validate: false },
      })
      expect(readOnlyOptions(model, DEFAULT_BUDGET.total).budget).toEqual(DEFAULT_BUDGET)
    }
    expect(forgeEnvironment({ PATH: "/bin", VERCEL_API_KEY: "hidden", GH_TOKEN: "login", GIT_DIR: "/other", GH_HOST: "other" })).toEqual({ PATH: "/bin", GH_TOKEN: "login" })
  })

  test("invalid settings fail before any forge or provider access", async () => {
    const base = { repo: "owner/project", number: 1, outputDir: "/nonexistent", env: { PATH: "/nonexistent", VERCEL_API_KEY: "test" } }
    for (const patch of [
      { repo: "../x" }, { number: 0 }, { outputDir: "relative" }, { env: {} }, { env: { VERCEL_API_KEY: "   " } },
      { maxCost: 0 }, { maxCost: -1 }, { maxCost: Number.NaN }, { maxCost: Infinity }, { maxCost: 10.1 },
      { baseUrl: "https://example.invalid" }, { run: ["echo"] }, { validate: true },
    ]) {
      const result = await Effect.runPromise(Effect.result(runSafeReview({ ...base, ...patch })))
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "config" } })
    }
  })
})
