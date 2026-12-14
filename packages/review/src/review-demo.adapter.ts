import { Effect, Layer, Option, Ref } from "effect"
import { modelSpendMemory } from "@xandreed/core"
import { inProcessJournal, scriptedModel } from "@xandreed/sdk"
import { BlobSha } from "./checkout.entity.js"
import { Checkout } from "./checkout.port.js"
import { findingsInMemory } from "./findings.adapter.js"
import { Forge } from "./forge.port.js"
import { BranchName, CommitSha, FetchRef, Login, PullNumber, RepoName } from "./pull-request.entity.js"
import type { PullRequest } from "./pull-request.entity.js"
import { ReviewLogs } from "./review-logs.port.js"
import { DEFAULT_MAX_COST, DEFAULT_REVIEW_MODEL } from "./review-model.entity.js"
import { ReviewSummaryError } from "./review-summary.entity.js"
import type { ReviewSummary } from "./review-summary.entity.js"
import { decodeReviewSummary } from "./review-summary.entity.functions.js"
import { READ_LINES, REPORT_FINDING, VERDICT } from "./review-tools.entity.js"
import { kernelTurns } from "./review-turn.adapter.js"
import { reviewPullRequest } from "./review.usecase.js"
import { readOnlyOptions } from "./safe-review.adapter.js"

const repo = RepoName.make("example/store")
const path = "src/shipping.ts"
const evidence = "  return subtotal > 50"
const file = `export function freeShipping(subtotal: number) {
${evidence}
}
`
const diff = `diff --git a/${path} b/${path}
--- a/${path}
+++ b/${path}
@@ -1,3 +1,3 @@
 export function freeShipping(subtotal: number) {
-  return subtotal >= 75
+${evidence}
 }
`
const pull: PullRequest = {
  repo, number: PullNumber.make(42), title: "Lower the free shipping threshold",
  body: "Orders of $50 or more should qualify for free shipping.",
  author: Login.make("example"), authorIsBot: false, permission: "none",
  base: { ref: BranchName.make("main"), sha: CommitSha.make("a".repeat(40)) },
  head: { ref: BranchName.make("shipping"), sha: CommitSha.make("b".repeat(40)) },
  fetchRef: FetchRef.make("refs/pull/42/head"), headRepo: Option.some(repo), sameRepo: true,
  files: [{ path, additions: 1, deletions: 1 }], commits: [],
}

const outsideDemo = () => Effect.die("This operation is outside the read-only review demo.")
const forge = Layer.succeed(Forge, Forge.of({
  pullRequest: () => Effect.succeed(pull),
  ciRuns: () => Effect.succeed([]),
  firstHead: outsideDemo, descriptionHistory: outsideDemo, failedLog: outsideDemo, defaultBranch: outsideDemo,
}))

const checkout = Layer.succeed(Checkout, Checkout.of({
  fetch: () => Effect.void,
  diff: () => Effect.succeed(diff),
  show: () => Effect.succeed(Option.none()),
  entry: (_, at, name) => Effect.succeed(at === pull.head.sha && name === path
    ? { _tag: "File", blob: BlobSha.make("c".repeat(40)), bytes: file.length }
    : { _tag: "Missing" }),
  blob: () => Effect.succeed(file),
  worktree: outsideDemo, clone: outsideDemo, files: outsideDemo, grep: outsideDemo, mergeBase: outsideDemo,
  changedPaths: outsideDemo, onBranch: outsideDemo, notRegular: outsideDemo,
}))

/** The real preparation, finder, tools, vote and quote check over one in-memory change and scripted answers. */
export const runReviewDemo = Effect.fn("review.demo")(function* () {
  const record = yield* Ref.make("")
  const logs = Layer.succeed(ReviewLogs, ReviewLogs.of({
    folder: (name) => Effect.succeed(name),
    fresh: (name) => Effect.succeed(name),
    keep: (name, text) => name.endsWith("/review.json") ? Effect.as(Ref.set(record, text), name) : Effect.succeed(name),
  }))
  const read = { _tag: "Calls" as const, pieces: [], calls: [{ name: READ_LINES, params: { path } }] }
  const finder = yield* scriptedModel([
    read,
    { _tag: "Calls", pieces: [], calls: [{ name: REPORT_FINDING, params: {
      path, line: 2, kind: "bug", severity: "medium", evidence,
      claim: "A $50 order still pays shipping. Include the threshold by testing subtotal >= 50.",
    } }] },
    { _tag: "Answers", pieces: ["One boundary error."] },
    { _tag: "Answers", pieces: ["No other findings."] },
  ])
  const checker = yield* scriptedModel([
    read,
    { _tag: "Calls", pieces: [], calls: [{ name: VERDICT, params: {
      outcome: "confirmed", quote: evidence,
      reason: "The requirement includes $50. At that amount the new comparison returns false.",
    } }] },
  ])
  const layers = kernelTurns({ model: finder.model, verifyModel: checker.model, journal: inProcessJournal })
    .pipe(Layer.provideMerge(Layer.mergeAll(forge, checkout, logs, findingsInMemory, modelSpendMemory)))
  const options = readOnlyOptions({ ...DEFAULT_REVIEW_MODEL, model: "Scripted demo" }, DEFAULT_MAX_COST)
  yield* reviewPullRequest(repo, pull.number, options).pipe(
    Effect.provide(layers),
    Effect.mapError((cause) => new ReviewSummaryError({ reason: "run", message: "The offline demo could not run.", cause })),
  )
  const summary = yield* decodeReviewSummary(yield* Ref.get(record))
  return { ...summary, mode: "demo", notes: ["Scripted answers on an example change. No external model or repository was contacted.", ...summary.notes] } satisfies ReviewSummary
})
