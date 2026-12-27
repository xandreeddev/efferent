import { describe, expect, test } from "bun:test"
import { Context, Effect, Layer, Option } from "effect"
import {
  capabilityConformance,
  facetOf,
  flowConformance,
  inspectAgent,
  inspectFlow,
  opConformance,
  ToolRisk,
  withCap,
} from "@xandreed/sdk"
import { BlobSha } from "./checkout.entity.js"
import { Checkout } from "./checkout.port.js"
import { CurrentReviewed } from "./current-reviewed.port.js"
import { TurnNumber } from "./finding.entity.js"
import { findingsInMemory } from "./findings.adapter.js"
import { CommitSha, RepoName } from "./pull-request.entity.js"
import {
  beginReviewClosingOp,
  completeReviewClosingOp,
  finderFlow,
  inspectReviewStepOp,
  logHarvestFailureOp,
  makeFinderFlow,
  makeVerifierFlow,
  recordClosingSummaryOp,
  reviewSdk,
  reviewTurnGuards,
  verifierFlow,
} from "./review-sdk.adapter.js"
import {
  freerReviewTools,
  ListFiles,
  listFilesTool,
  ReadDiff,
  readDiffTool,
  ReadLines,
  readLinesTool,
  ReportFinding,
  reportFindingTool,
  SearchCode,
  searchCodeTool,
  Verdict,
  verdictTool,
} from "./review-tools.adapter.js"
import { ReviewTurnControl } from "./review-turn-control.port.js"
import type { ReviewClosingState } from "./review-turn-control.port.js"
import { TurnEnded } from "./review-turn.entity.js"

const stubCheckout = Layer.succeed(
  Checkout,
  Checkout.of({
    fetch: () => Effect.void,
    diff: () => Effect.succeed(""),
    show: () => Effect.succeed(Option.none()),
    worktree: () => Effect.succeed(""),
    clone: () => Effect.succeed(""),
    entry: () => Effect.succeed({ _tag: "File", blob: BlobSha.make("a".repeat(40)), bytes: 12 }),
    blob: () => Effect.succeed("export {}\n"),
    files: () => Effect.succeed(["src/index.ts"]),
    grep: () => Effect.succeed([]),
    mergeBase: () => Effect.succeed(CommitSha.make("a".repeat(40))),
    changedPaths: () => Effect.succeed([]),
    onBranch: () => Effect.succeed(true),
    notRegular: () => Effect.succeed([]),
  }),
)

const stubReviewed = Layer.succeed(CurrentReviewed, {
  run: "run-sdk-test",
  repo: RepoName.make("owner/project"),
  at: CommitSha.make("a".repeat(40)),
  files: [],
  stage: { _tag: "Find", turn: TurnNumber.make(1) },
})

const makeStubControl = () => {
  let summary = "one summary"
  let closing: Option.Option<ReviewClosingState> = Option.some({ _tag: "StepCap", steps: 4 })
  return Layer.succeed(
    ReviewTurnControl,
    ReviewTurnControl.of({
      stepMeta: Effect.succeed({ step: 1, cut: false }),
      beginClosing: (next) =>
        Effect.sync(() => {
          closing = Option.some(next)
          return true
        }),
      closingSummary: Effect.sync(() => summary),
      setClosingSummary: (next) =>
        Effect.sync(() => {
          summary = next
        }),
      closingState: Effect.sync(() => closing),
      recordOpened: () => Effect.void,
    }),
  )
}

const sdkTestLayer = Layer.mergeAll(stubCheckout, stubReviewed, findingsInMemory, makeStubControl())

describe("freerReviewTools ToolRisk annotations", () => {
  test("read tools carry ToolRisk read and reporting tools carry ToolRisk write on both Freer and Effect AI tools", () => {
    const risks = freerReviewTools.map((t) => [t.name, Context.getOption(t.tool.annotations, ToolRisk)])
    expect(risks).toEqual([
      ["readLines", Option.some("read")],
      ["searchCode", Option.some("read")],
      ["listFiles", Option.some("read")],
      ["readDiff", Option.some("read")],
      ["reportFinding", Option.some("write")],
      ["verdict", Option.some("write")],
    ])
    expect([
      ReadLines === readLinesTool.tool,
      SearchCode === searchCodeTool.tool,
      ListFiles === listFilesTool.tool,
      ReadDiff === readDiffTool.tool,
      ReportFinding === reportFindingTool.tool,
      Verdict === verdictTool.tool,
    ]).toEqual([true, true, true, true, true, true])
  })
})

describe("reviewTurnGuards capability conformance", () => {
  const checks = [
    ...capabilityConformance({
      name: "reviewTurnGuards",
      build: () => reviewTurnGuards({ stageTag: "Find", readTokens: 100 }),
      layer: sdkTestLayer,
      extraTools: [readLinesTool, reportFindingTool],
    }),
    ...capabilityConformance({
      name: "reviewTurnGuards(readTokens=0)",
      build: () => reviewTurnGuards({ stageTag: "Find", readTokens: 0 }),
      layer: sdkTestLayer,
      extraTools: [readLinesTool, reportFindingTool],
      refusalCall: {
        toolName: "readLines",
        params: { path: "src/index.ts" },
      },
    }).filter((check) => check.id === "value-refusal-no-throw"),
  ]

  for (const check of checks) {
    test(check.name, () => Effect.runPromise(check.run))
  }
})

describe("reviewSdk defineOp conformance", () => {
  const opSuites = [
    ...opConformance({
      name: "inspectReviewStepOp",
      op: inspectReviewStepOp,
      validInput: {},
      invalidInput: null,
      checkOutput: (out) => out.step === 1 && out.cut === false && out.judged === false,
      layer: sdkTestLayer,
    }),
    ...opConformance({
      name: "beginReviewClosingOp",
      op: beginReviewClosingOp,
      validInput: { _tag: "Harvest", summary: "Clean." },
      invalidInput: { _tag: "UnknownTag" },
      checkOutput: (out) => out.entered === true,
      layer: sdkTestLayer,
    }),
    ...opConformance({
      name: "recordClosingSummaryOp",
      op: recordClosingSummaryOp,
      validInput: { summary: "Updated summary." },
      invalidInput: { summary: 123 },
      checkOutput: (out) => out.summary === "Updated summary.",
      layer: sdkTestLayer,
    }),
    ...opConformance({
      name: "completeReviewClosingOp",
      op: completeReviewClosingOp,
      validInput: { why: "" },
      invalidInput: {},
      checkOutput: (out) => out._tag === "StepCap" || out._tag === "Answered",
      layer: sdkTestLayer,
    }),
    ...opConformance({
      name: "logHarvestFailureOp",
      op: logHarvestFailureOp,
      validInput: { why: "rate limit" },
      invalidInput: { why: null },
      checkOutput: (out) => typeof out === "object" && out !== null,
    }),
  ]

  for (const check of opSuites) {
    test(check.name, () => Effect.runPromise(check.run))
  }
})

describe("finderFlow and verifierFlow staged statecharts", () => {
  for (const check of flowConformance({
    name: "finderFlow",
    buildFlow: () => makeFinderFlow({ maxSteps: 3 }),
    layer: sdkTestLayer,
  })) {
    test(check.name, () => Effect.runPromise(check.run))
  }

  for (const check of flowConformance({
    name: "verifierFlow",
    buildFlow: () => makeVerifierFlow({ maxSteps: 3 }),
    layer: sdkTestLayer,
  })) {
    test(check.name, () => Effect.runPromise(check.run))
  }

  test("inspectFlow and inspectAgent expose stages, PatternAst guards, facets, and reviewSdk defaults", () => {
    const finderInspection = inspectFlow(finderFlow)
    expect(finderInspection.id).toBe(finderFlow.id)
    expect<unknown>(finderInspection.stages.map((s) => [s.id, s.maxSteps])).toEqual([
      ["investigate", 16],
      ["harvest", 2],
      ["closing", 2],
    ])
    expect(finderInspection.edges.some((e) => e.from === "investigate" && e.to === "harvest")).toBe(true)
    expect(finderInspection.edges.some((e) => e.from === "investigate" && e.to === "closing" && e.guard.includes("step > 1"))).toBe(true)
    expect(finderInspection.edges.some((e) => e.from === "harvest" && e.to === "harvest" && e.guard.includes("stageStep < 2"))).toBe(true)

    const verifierInspection = inspectFlow(verifierFlow)
    expect<unknown>(verifierInspection.stages.map((s) => [s.id, s.maxSteps])).toEqual([
      ["verify", 12],
      ["closing", 2],
    ])

    const spec = reviewSdk
      .agent("review-finder")
      .output(TurnEnded)
      .pipe(withCap(reviewTurnGuards({ stageTag: "Find", readTokens: 88_000 })))
      .use(finderFlow)

    expect(facetOf(spec, reviewTurnGuards)).toEqual(
      Option.some({ stageTag: "Find", readTokens: Option.some(88_000) }),
    )
    const agentReport = inspectAgent(spec)
    expect([agentReport.sdkBrand, agentReport.topologyKind, agentReport.baseTools]).toEqual([
      "@xandreed/review",
      "flow",
      ["readLines", "searchCode", "listFiles", "readDiff", "reportFinding", "verdict"],
    ])
  })
})
