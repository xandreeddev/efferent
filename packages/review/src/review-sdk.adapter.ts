import { Effect, Match, Option, Schema } from "effect"
import { messageOf, toolResult } from "@xandreed/core"
import { clipTo, createAgentSdk, defineCapability, defineOp, flow, P } from "@xandreed/sdk"
import { CurrentReviewed } from "./current-reviewed.port.js"
import { Findings } from "./findings.port.js"
import { harvestNote, stepCapNote } from "./review-prompt.entity.functions.js"
import {
  freerReviewTools,
  listFilesTool,
  readDiffTool,
  readLinesTool,
  reportFindingTool,
  searchCodeTool,
  verdictTool,
} from "./review-tools.adapter.js"
import { READ_DIFF, READ_LINES, REPORT_FINDING, VERDICT } from "./review-tools.entity.js"
import { withEvidence } from "./review-tools.entity.functions.js"
import { ReviewTurnControl } from "./review-turn-control.port.js"
import {
  CHARS_PER_TOKEN,
  CLOSING_ASKS,
  CONTEXT_FULL,
  DEFAULT_MAX_STEPS,
  SUMMARY_KEPT,
  TurnEnded,
} from "./review-turn.entity.js"
import { DEFAULT_VERIFY_STEPS } from "./review.entity.js"

const OpenedPath = Schema.Struct({ path: Schema.String })

/** Configuration schema for `reviewTurnGuards`. */
export const ReviewTurnGuardsConfig = Schema.Struct({
  stageTag: Schema.Literals(["Find", "Verify"]),
  readTokens: Schema.optionalKey(Schema.Number),
})
export type ReviewTurnGuardsConfig = typeof ReviewTurnGuardsConfig.Type

/** Static facet metadata exposed on `spec.facets["review.turn-guards"]` and `inspectAgent`. */
export interface ReviewTurnGuardsMeta {
  readonly stageTag: "Find" | "Verify"
  readonly readTokens: Option.Option<number>
}

/** Isolated per-turn capability state maintained by `reviewTurnGuards`. */
export interface ReviewTurnGuardsState {
  readonly requestedTokens: number
  readonly addedChars: number
  readonly opened: ReadonlyArray<string>
}

/**
 * Capability facet (`id: "review.turn-guards"`) enforcing the review turn's wire & budget invariants:
 * - Normalizes `reportFinding` calls missing `evidence` via `withEvidence` before parameter validation;
 * - Tracks each step's prompt + output tokens and refuses non-reporting tool calls with `CONTEXT_FULL[stageTag]` once
 *   the estimated next request reaches `readTokens`;
 * - Records every file successfully opened by `readLines` or `readDiff` in isolated capability state (and mirrors to
 *   `ReviewTurnControl` when running inside `kernelTurns`).
 */
export const reviewTurnGuards = defineCapability({
  id: "review.turn-guards",
  description: "Track opened review paths, normalize missing reportFinding evidence, and enforce per-turn readTokens limits.",
  schema: ReviewTurnGuardsConfig,
  build: (config) => {
    const reports = config.stageTag === "Find" ? REPORT_FINDING : VERDICT
    const readLimit =
      config.readTokens !== undefined && Number.isFinite(config.readTokens)
        ? Option.some(config.readTokens)
        : Option.none<number>()
    const meta: ReviewTurnGuardsMeta = {
      stageTag: config.stageTag,
      readTokens: readLimit,
    }

    return {
      meta,
      setup: function* (): Generator<never, ReviewTurnGuardsState, unknown> {
        return {
          requestedTokens: 0,
          addedChars: 0,
          opened: [],
        }
      },
      aroundInfer: function* (request, next, ctx) {
        const reply = yield* next(request)
        const requestedTokens = Option.match(reply.usage, {
          onNone: () => 0,
          onSome: (usage) => usage.inputTokens + usage.outputTokens,
        })
        yield* ctx.state.update((state) => ({
          ...state,
          requestedTokens,
          addedChars: 0,
        }))
        return {
          ...reply,
          calls: reply.calls.map(withEvidence),
        }
      },
      aroundTool: function* (call, next, ctx) {
        const current = yield* ctx.state.get
        if (
          call.name !== reports &&
          Option.exists(readLimit, (limit) => current.requestedTokens + current.addedChars / CHARS_PER_TOKEN >= limit)
        ) {
          return ctx.refuse(CONTEXT_FULL[config.stageTag])
        }
        const out = yield* next(call)
        const draft = Match.valueTags(out, {
          Executed: (o) => toolResult({ id: call.id, name: call.name }, o.output, false, { whole: o.whole }),
          Failed: (o) => toolResult({ id: call.id, name: call.name }, o.error, true, { whole: o.whole }),
          Refused: (o) => toolResult({ id: call.id, name: call.name }, o.message, true),
        })
        const addedByCall = Option.match(messageOf(draft), {
          onNone: () => 0,
          onSome: (message) => JSON.stringify(message).length,
        })
        const openedOpt =
          out._tag === "Executed" && (call.name === READ_LINES || call.name === READ_DIFF)
            ? Schema.decodeUnknownOption(OpenedPath)(call.params)
            : Option.none()
        if (Option.isSome(openedOpt)) {
          const openedPath = openedOpt.value.path
          yield* ctx.effect(
            Effect.flatMap(
              Effect.serviceOption(ReviewTurnControl),
              Option.match({
                onNone: () => Effect.void,
                onSome: (control) => control.recordOpened(openedPath),
              }),
            ),
            "review.turn-guards.opened",
          )
        }
        yield* ctx.state.update((state) => ({
          requestedTokens: state.requestedTokens,
          addedChars: state.addedChars + addedByCall,
          opened: Option.match(openedOpt, {
            onNone: () => state.opened,
            onSome: ({ path }) => (state.opened.includes(path) ? state.opened : [...state.opened, path]),
          }),
        }))
        return out
      },
    }
  },
})

const isStageJudged = Effect.gen(function* () {
  const reviewed = yield* CurrentReviewed
  const findings = yield* Findings
  return yield* Match.valueTags(reviewed.stage, {
    Find: () => Effect.succeed(false),
    Verify: ({ check }) => Effect.map(findings.verdictOf(reviewed.run, check), Option.isSome),
  })
})

/** Inspect the latest model step's output-cut status and whether a check has recorded its verdict. */
export const inspectReviewStepOp = defineOp(
  "review.inspectStep",
  {
    input: Schema.Struct({}),
    output: Schema.Struct({
      step: Schema.Int,
      cut: Schema.Boolean,
      judged: Schema.Boolean,
    }),
  },
  () =>
    Effect.gen(function* () {
      const control = yield* ReviewTurnControl
      const meta = yield* control.stepMeta
      const judged = yield* isStageJudged
      return {
        step: meta.step,
        cut: meta.cut,
        judged,
      }
    }),
)

const BeginClosingInput = Schema.Union([
  Schema.TaggedStruct("Harvest", { summary: Schema.String }),
  Schema.TaggedStruct("StepCap", { steps: Schema.Int }),
  Schema.TaggedStruct("SpendRefused", { refusalMessage: Schema.String }),
  Schema.TaggedStruct("VerifyWords", { summary: Schema.String }),
]).pipe(Schema.toTaggedUnion("_tag"))

/** Release any held closing spend reserve and append the stage's closing or harvest host note to the turn's journal. */
export const beginReviewClosingOp = defineOp(
  "review.beginClosing",
  {
    input: BeginClosingInput,
    output: Schema.Struct({ entered: Schema.Boolean }),
  },
  (next) =>
    Effect.gen(function* () {
      const reviewed = yield* CurrentReviewed
      const control = yield* ReviewTurnControl
      const note = Match.valueTags(next, {
        Harvest: () => harvestNote(),
        StepCap: () => stepCapNote(reviewed.stage),
        SpendRefused: () => stepCapNote(reviewed.stage),
        VerifyWords: () => stepCapNote(reviewed.stage),
      })
      const entered = yield* control.beginClosing(next, note)
      return { entered }
    }),
)

/** Record the closing call's latest clipped summary text. */
export const recordClosingSummaryOp = defineOp(
  "review.recordClosingSummary",
  {
    input: Schema.Struct({ summary: Schema.String }),
    output: Schema.Struct({ summary: Schema.String }),
  },
  ({ summary }) =>
    Effect.gen(function* () {
      const control = yield* ReviewTurnControl
      yield* control.setClosingSummary(summary)
      return { summary }
    }),
)

/** Assemble the final `TurnEnded` outcome when a `closing` stage completes or hits a spend refusal. */
export const completeReviewClosingOp = defineOp(
  "review.completeClosing",
  {
    input: Schema.Struct({ why: Schema.String }),
    output: TurnEnded,
  },
  ({ why }) =>
    Effect.gen(function* () {
      if (yield* isStageJudged) {
        return { _tag: "Judged" } satisfies TurnEnded
      }
      const control = yield* ReviewTurnControl
      const summary = yield* control.closingSummary
      const stateOpt = yield* control.closingState
      return yield* Option.match(stateOpt, {
        onNone: () => Effect.succeed<TurnEnded>({ _tag: "Answered", summary }),
        onSome: (state) =>
          Match.valueTags(state, {
            Harvest: ({ summary: firstSummary }) =>
              why.length > 0
                ? Effect.as(
                    Effect.logWarning("a review turn's harvest call failed", why),
                    { _tag: "Answered", summary: firstSummary } satisfies TurnEnded,
                  )
                : Effect.succeed<TurnEnded>({ _tag: "Answered", summary: firstSummary }),
            VerifyWords: ({ summary: firstSummary }) =>
              Effect.succeed<TurnEnded>({ _tag: "Answered", summary: firstSummary }),
            StepCap: ({ steps }) =>
              Effect.succeed<TurnEnded>({ _tag: "StepCap", steps, summary, why }),
            SpendRefused: ({ refusalMessage }) =>
              Effect.succeed<TurnEnded>({
                _tag: "SpendRefused",
                message: why.length > 0 ? `${refusalMessage}; its closing call failed: ${why}` : refusalMessage,
              }),
          }),
      })
    }),
)

/** Log a warning when a finder turn's harvest call fails without losing its first answer's summary. */
export const logHarvestFailureOp = defineOp(
  "review.logHarvestFailure",
  {
    input: Schema.Struct({ why: Schema.String }),
    output: Schema.Struct({}),
  },
  ({ why }) => Effect.as(Effect.logWarning("a review turn's harvest call failed", why), {}),
)

/**
 * Staged finder statechart (`investigate` -> `harvest` | `closing`) parameterized by the turn's `maxSteps` cap.
 */
export const makeFinderFlow = (options: { readonly maxSteps?: number } = {}) => {
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS
  return flow<TurnEnded>("review-finder")
    .stage("investigate", { maxSteps, toolChoice: "auto", onSpendRefusal: "return" }, (s) =>
      s
        .when({ type: "spend.refused", step: P.gt(1) }, (ev, ctx) =>
          Effect.gen(function* () {
            const { entered } = yield* ctx.op(beginReviewClosingOp, {
              _tag: "SpendRefused",
              refusalMessage: ev.message,
            })
            return entered
              ? ctx.goto("closing")
              : ctx.deliverOnce({ _tag: "SpendRefused", message: ev.message })
          }),
        )
        .when({ type: "spend.refused" }, (ev, ctx) =>
          ctx.deliverOnce({ _tag: "SpendRefused", message: ev.message }),
        )
        .when({ type: "tools.requested" }, (ev, ctx) => ctx.runTools(ev.calls))
        .when({ type: "tools.completed" }, (_ev, ctx) =>
          Effect.gen(function* () {
            const { cut } = yield* ctx.op(inspectReviewStepOp, {})
            return cut ? ctx.deliverOnce({ _tag: "OutputCut" }) : ctx.continue()
          }),
        )
        .when({ type: "answer.ready" }, (ev, ctx) =>
          Effect.gen(function* () {
            const { cut } = yield* ctx.op(inspectReviewStepOp, {})
            if (cut) {
              return ctx.deliverOnce({ _tag: "OutputCut" })
            }
            const summary = clipTo(ev.text.trim(), SUMMARY_KEPT)
            ctx.stageCandidate({ _tag: "Answered", summary })
            yield* ctx.op(beginReviewClosingOp, { _tag: "Harvest", summary })
            return ctx.goto("harvest")
          }),
        )
        .when({ type: "stage.cap" }, (_ev, ctx) =>
          Effect.gen(function* () {
            yield* ctx.op(beginReviewClosingOp, { _tag: "StepCap", steps: maxSteps })
            return ctx.goto("closing")
          }),
        )
        .exhaustive(),
    )
    .stage("harvest", { maxSteps: CLOSING_ASKS, toolChoice: "auto", onSpendRefusal: "return" }, (s) =>
      s
        .when({ type: "spend.refused" }, (ev, ctx) =>
          Effect.gen(function* () {
            yield* ctx.op(logHarvestFailureOp, { why: ev.message })
            return ctx.deliverStaged({ _tag: "Answered", summary: "" })
          }),
        )
        .when({ type: "answer.ready" }, (_ev, ctx) =>
          ctx.deliverStaged({ _tag: "Answered", summary: "" }),
        )
        .when({ type: "tools.requested" }, (ev, ctx) => {
          const reportCalls = ev.calls.filter((call) => call.name === REPORT_FINDING)
          return reportCalls.length === 0
            ? ctx.deliverStaged({ _tag: "Answered", summary: "" })
            : ctx.runTools(reportCalls, { only: [REPORT_FINDING] })
        })
        .when({ type: "tools.completed", anyFailed: true, stageStep: P.lt(CLOSING_ASKS) }, (_ev, ctx) =>
          ctx.continue(),
        )
        .when({ type: "tools.completed" }, (_ev, ctx) =>
          ctx.deliverStaged({ _tag: "Answered", summary: "" }),
        )
        .when({ type: "stage.cap" }, (_ev, ctx) =>
          ctx.deliverStaged({ _tag: "Answered", summary: "" }),
        )
        .exhaustive(),
    )
    .stage("closing", { maxSteps: CLOSING_ASKS, toolChoice: "auto", onSpendRefusal: "return" }, (s) =>
      s
        .when({ type: "spend.refused" }, (ev, ctx) =>
          Effect.gen(function* () {
            const ended = yield* ctx.op(completeReviewClosingOp, { why: ev.message })
            return ctx.deliverOnce(ended)
          }),
        )
        .when({ type: "answer.ready" }, (ev, ctx) =>
          Effect.gen(function* () {
            yield* ctx.op(recordClosingSummaryOp, { summary: clipTo(ev.text.trim(), SUMMARY_KEPT) })
            const ended = yield* ctx.op(completeReviewClosingOp, { why: "" })
            return ctx.deliverOnce(ended)
          }),
        )
        .when({ type: "tools.requested" }, (ev, ctx) =>
          Effect.gen(function* () {
            yield* ctx.op(recordClosingSummaryOp, { summary: clipTo(ev.text.trim(), SUMMARY_KEPT) })
            const reportCalls = ev.calls.filter((call) => call.name === REPORT_FINDING)
            if (reportCalls.length === 0) {
              const ended = yield* ctx.op(completeReviewClosingOp, { why: "" })
              return ctx.deliverOnce(ended)
            }
            return ctx.runTools(reportCalls, { only: [REPORT_FINDING] })
          }),
        )
        .when({ type: "tools.completed", anyFailed: true, stageStep: P.lt(CLOSING_ASKS) }, (_ev, ctx) =>
          ctx.continue(),
        )
        .when({ type: "tools.completed" }, (_ev, ctx) =>
          Effect.gen(function* () {
            const ended = yield* ctx.op(completeReviewClosingOp, { why: "" })
            return ctx.deliverOnce(ended)
          }),
        )
        .when({ type: "stage.cap" }, (_ev, ctx) =>
          Effect.gen(function* () {
            const ended = yield* ctx.op(completeReviewClosingOp, { why: "" })
            return ctx.deliverOnce(ended)
          }),
        )
        .exhaustive(),
    )
    .finish()
}

/** Stock finder staged flow (`DEFAULT_MAX_STEPS`, 16 steps + harvest / closing). */
export const finderFlow = makeFinderFlow()

/**
 * Staged verifier statechart (`verify` -> `closing`) parameterized by the check's `maxSteps` cap.
 */
export const makeVerifierFlow = (options: { readonly maxSteps?: number } = {}) => {
  const maxSteps = options.maxSteps ?? DEFAULT_VERIFY_STEPS
  return flow<TurnEnded>("review-verifier")
    .stage("verify", { maxSteps, toolChoice: "auto", onSpendRefusal: "return" }, (s) =>
      s
        .when({ type: "spend.refused", step: P.gt(1) }, (ev, ctx) =>
          Effect.gen(function* () {
            const { entered } = yield* ctx.op(beginReviewClosingOp, {
              _tag: "SpendRefused",
              refusalMessage: ev.message,
            })
            return entered
              ? ctx.goto("closing")
              : ctx.deliverOnce({ _tag: "SpendRefused", message: ev.message })
          }),
        )
        .when({ type: "spend.refused" }, (ev, ctx) =>
          ctx.deliverOnce({ _tag: "SpendRefused", message: ev.message }),
        )
        .when({ type: "tools.requested" }, (ev, ctx) => ctx.runTools(ev.calls))
        .when({ type: "tools.completed" }, (_ev, ctx) =>
          Effect.gen(function* () {
            const { cut, judged } = yield* ctx.op(inspectReviewStepOp, {})
            if (judged) {
              return ctx.deliverOnce({ _tag: "Judged" })
            }
            return cut ? ctx.deliverOnce({ _tag: "OutputCut" }) : ctx.continue()
          }),
        )
        .when({ type: "answer.ready" }, (ev, ctx) =>
          Effect.gen(function* () {
            const { cut } = yield* ctx.op(inspectReviewStepOp, {})
            if (cut) {
              return ctx.deliverOnce({ _tag: "OutputCut" })
            }
            const summary = clipTo(ev.text.trim(), SUMMARY_KEPT)
            ctx.stageCandidate({ _tag: "Answered", summary })
            yield* ctx.op(beginReviewClosingOp, { _tag: "VerifyWords", summary })
            return ctx.goto("closing")
          }),
        )
        .when({ type: "stage.cap" }, (_ev, ctx) =>
          Effect.gen(function* () {
            yield* ctx.op(beginReviewClosingOp, { _tag: "StepCap", steps: maxSteps })
            return ctx.goto("closing")
          }),
        )
        .exhaustive(),
    )
    .stage("closing", { maxSteps: CLOSING_ASKS, toolChoice: "auto", onSpendRefusal: "return" }, (s) =>
      s
        .when({ type: "spend.refused" }, (ev, ctx) =>
          Effect.gen(function* () {
            const ended = yield* ctx.op(completeReviewClosingOp, { why: ev.message })
            return ctx.deliverOnce(ended)
          }),
        )
        .when({ type: "answer.ready" }, (ev, ctx) =>
          Effect.gen(function* () {
            yield* ctx.op(recordClosingSummaryOp, { summary: clipTo(ev.text.trim(), SUMMARY_KEPT) })
            const ended = yield* ctx.op(completeReviewClosingOp, { why: "" })
            return ctx.deliverOnce(ended)
          }),
        )
        .when({ type: "tools.requested" }, (ev, ctx) =>
          Effect.gen(function* () {
            yield* ctx.op(recordClosingSummaryOp, { summary: clipTo(ev.text.trim(), SUMMARY_KEPT) })
            const verdictCalls = ev.calls.filter((call) => call.name === VERDICT)
            if (verdictCalls.length === 0) {
              const ended = yield* ctx.op(completeReviewClosingOp, { why: "" })
              return ctx.deliverOnce(ended)
            }
            return ctx.runTools(verdictCalls, { only: [VERDICT] })
          }),
        )
        .when({ type: "tools.completed", anyFailed: true, stageStep: P.lt(CLOSING_ASKS) }, (_ev, ctx) =>
          Effect.gen(function* () {
            const { judged } = yield* ctx.op(inspectReviewStepOp, {})
            return judged ? ctx.deliverOnce({ _tag: "Judged" }) : ctx.continue()
          }),
        )
        .when({ type: "tools.completed" }, (_ev, ctx) =>
          Effect.gen(function* () {
            const ended = yield* ctx.op(completeReviewClosingOp, { why: "" })
            return ctx.deliverOnce(ended)
          }),
        )
        .when({ type: "stage.cap" }, (_ev, ctx) =>
          Effect.gen(function* () {
            const ended = yield* ctx.op(completeReviewClosingOp, { why: "" })
            return ctx.deliverOnce(ended)
          }),
        )
        .exhaustive(),
    )
    .finish()
}

/** Stock verifier staged flow (`DEFAULT_VERIFY_STEPS`, 12 steps + closing). */
export const verifierFlow = makeVerifierFlow()

/**
 * `@xandreed/review` Enterprise Agent SDK (`createAgentSdk`): packages the six `ToolRisk`-annotated Freer review tools,
 * `reviewTurnGuards` capability, atomic closing/inspection `defineOp`s, and staged `finder` / `verifier` flows.
 */
export const reviewSdk = createAgentSdk({
  namespace: "@xandreed/review",
  capabilities: {
    turnGuards: reviewTurnGuards,
  },
  tools: {
    readLines: readLinesTool,
    searchCode: searchCodeTool,
    listFiles: listFilesTool,
    readDiff: readDiffTool,
    reportFinding: reportFindingTool,
    verdict: verdictTool,
  },
  ops: {
    inspectStep: inspectReviewStepOp,
    beginClosing: beginReviewClosingOp,
    recordClosingSummary: recordClosingSummaryOp,
    completeClosing: completeReviewClosingOp,
    logHarvestFailure: logHarvestFailureOp,
  },
  flows: {
    finder: finderFlow,
    verifier: verifierFlow,
  },
  defaults: {
    tools: freerReviewTools,
  },
})
