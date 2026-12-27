import { describe, expect, test } from "bun:test"
import { Effect, Layer, Option, Ref, Schema } from "effect"
import {
  agent,
  autoApprove,
  capabilityConformance,
  createAgentSdk,
  defineCapability,
  defineOp,
  definePromptPart,
  defineTool,
  facetOf,
  flow,
  flowConformance,
  flowSlot,
  inspectAgent,
  inspectFlow,
  interpretAgent,
  opConformance,
  P,
  promptParts,
  simulateAgent,
  simulatorStepBackend,
  suspendedCursorOf,
  withCap,
  withEnforcedStepBackend,
} from "@xandreed/sdk"
import { Approval } from "./contracts/approval/approval.port.js"
import { AuditSink, FindingsPort } from "./contracts/engine/testing.port.js"
import { modelSpendMemory, SpendAmount, withSpendCap } from "@xandreed/core"

describe("Enterprise Agent SDK Tutorial & Guide Pinned Programs", () => {
  test("runs the 4-rung tutorial end-to-end and quotes #region enterprise-sdk for docs/kernel.md", async () => {
    const auditTrail = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const auditEvents = yield* Ref.make<ReadonlyArray<string>>([])
          const findingsCount = yield* Ref.make(0)

          // #region enterprise-sdk
          const refundTool = defineTool("issueRefund", {
            description: "Refund a customer charge in cents using a tokenized charge id.",
            parameters: Schema.Struct({ chargeToken: Schema.String, cents: Schema.Int }),
            success: Schema.String,
            risk: "critical",
            execute: function* ({ chargeToken, cents }) {
              return `refunded:${chargeToken}:${cents}`
            },
          })

          const pciAudit = defineCapability({
            id: "acme.pci-audit",
            description: "Refuses raw card numbers in tool calls and records an audit trail.",
            schema: Schema.Struct({ blockRawPan: Schema.Boolean }),
            build: (config) => ({
              meta: config,
              promptParts: promptParts(
                definePromptPart({
                  id: "pci-tokens",
                  summary: "Tokenized charge rules for billing workflows.",
                  instructions: "Always pass ch_tok_* tokens to billing tools; never raw card digits.",
                  match: ({ request }) => /refund|charge/i.test(request),
                }),
              ),
              aroundTool: function* (call, next, ctx) {
                if (config.blockRawPan && /\b\d{16}\b/.test(JSON.stringify(call.params) ?? "")) {
                  return ctx.refuse("Use a ch_tok_* payment token instead of a 16-digit card number.")
                }
                return yield* next()
              },
            }),
          })

          const triageFlow = flow.loop("billing-triage", { maxSteps: 4 }, (stage) =>
            stage
              .when({ type: "tools.requested" }, (ev, ctx) => ctx.runTools(ev.calls, { concurrency: 1 }))
              .when({ type: "tools.completed", anyFailed: true }, (ev, ctx) =>
                ctx.continue({ note: `Fix ${ev.failedCount} refused call(s) and retry with a ch_tok_* token.` }))
              .when({ type: "tools.completed", anyFailed: false }, (_ev, ctx) => ctx.continue())
              .when({ type: "answer.ready" }, (ev, ctx) => ctx.deliverOnce(ev.text))
              .when({ type: "spend.refused" }, (ev, ctx) => ctx.deliverOnce(ev.message))
              .when({ type: "stage.cap" }, (ev, ctx) => ctx.finishStepCap(ev.lastText))
              .exhaustive(),
          )

          const acmeSdk = createAgentSdk({
            namespace: "@acme/agent-sdk",
            capabilities: { pciAudit },
            tools: { refundTool },
            flows: { triageFlow },
            requiredFacets: ["acme.pci-audit"],
            enforced: {
              policyId: "acme-soc2-floor",
              hardMaxSteps: 6,
              maxTurnSpendUsd: 1.5,
              criticalToolApproval: true,
              system: "Never expose internal merchant credentials.",
            },
          })

          const billingAgent = acmeSdk
            .agent("billing-support")
            .system("Help customers resolve duplicate charges.")
            .tools([acmeSdk.tools.refundTool])
            .pipe(withCap(acmeSdk.cap.pciAudit({ blockRawPan: true })))
            .use(acmeSdk.flows.triageFlow)
          // #endregion enterprise-sdk

          expect(facetOf(billingAgent, pciAudit)).toEqual(Option.some({ blockRawPan: true }))
          expect(inspectAgent(billingAgent).sdkBrand).toBe("@acme/agent-sdk")
          expect(inspectFlow(triageFlow).maxTotalModelSteps).toBe(4)

          // Execute the pinned billingAgent against simulator + enforced backend floor:
          const approvalLayer = autoApprove(() => true)(
            Layer.succeed(Approval, Approval.of({ ask: () => Effect.succeed({ _tag: "Refused" as const }) })),
          )
          const governedBackend = withEnforcedStepBackend(acmeSdk.enforcedPolicy!)(
            simulatorStepBackend([
              {
                _tag: "CallTools",
                calls: [{ id: "r1", name: "issueRefund", params: { chargeToken: "4111222233334444", cents: 1200 } }],
              },
              {
                _tag: "CallTools",
                calls: [{ id: "r2", name: "issueRefund", params: { chargeToken: "ch_tok_88", cents: 1200 } }],
              },
              { _tag: "Answer", text: "Refunded $12.00 on ch_tok_88." },
            ]),
          ).pipe(Layer.provideMerge(withSpendCap(SpendAmount.make(10))(modelSpendMemory)))

          const turnResult = yield* interpretAgent(billingAgent, {
            message: "Please refund duplicate charge",
            owner: "customer-42",
          }).pipe(Effect.provide(Layer.merge(governedBackend, approvalLayer)))

          expect(turnResult.outcome).toBe("completed")
          expect(turnResult.text).toBe("Refunded $12.00 on ch_tok_88.")
          expect(turnResult.steps).toBe(3)

          // Also verify Rung 3 reusable flowSlot + defineOp + suspension tutorial example:
          const CheckFindings = flowSlot("CheckFindings", {
            input: Schema.Struct({ minRequired: Schema.Int }),
            output: Schema.Boolean,
          })
          const NormalizeSummary = defineOp(
            "normalizeSummary",
            {
              input: Schema.Struct({ raw: Schema.String }),
              output: Schema.String,
            },
            Effect.fnUntraced(function* ({ raw }) {
              return raw.trim().toUpperCase()
            }),
          )

          const stagedTutorialFlow = flow<string>("two-stage-audit")
            .slots({ CheckFindings })
            .stage("investigate", { maxSteps: 3 }, (s) =>
              s
                .when({ type: "tools.requested" }, (ev, ctx) => ctx.runTools(ev.calls))
                .when({ type: "tools.completed" }, (_ev, ctx) => ctx.continue())
                .when({ type: "answer.ready", text: P.startsWith("HOLD:") }, (ev, ctx) =>
                  ctx.release({ ticketId: "t_hold", reason: ev.text }))
                .when({ type: "answer.ready" }, (ev, ctx) => {
                  ctx.stageCandidate(ev.text, ev.text)
                  return ctx.goto("verify")
                })
                .when({ type: "spend.refused" }, (ev, ctx) => ctx.deliverOnce(ev.message))
                .when({ type: "stage.cap" }, (ev, ctx) => ctx.finishStepCap(ev.lastText))
                .exhaustive(),
            )
            .actionStage("verify", {
              run: (ctx) =>
                Effect.gen(function* () {
                  const enough = yield* ctx.slot(CheckFindings, { minRequired: 0 })
                  const formatted = yield* ctx.op(NormalizeSummary, {
                    raw: Option.getOrElse(ctx.stagedCandidate, () => ""),
                  })
                  return { enough, formatted }
                }),
              match: (m) =>
                m
                  .when({ enough: true }, (res, ctx) => ctx.deliverOnce(res.formatted))
                  .when({ enough: false }, (_res, ctx) => ctx.deliverOnce("NEEDS_MORE"))
                  .exhaustive(),
            })
            .finish()
            .bind({
              CheckFindings: ({ minRequired }) =>
                Effect.map(
                  Effect.flatMap(FindingsPort, (p) => p.count()),
                  (c) => c >= minRequired,
                ),
            })

          const auditAgent = agent("staged-auditor").use(stagedTutorialFlow)
          const findingsLayer = Layer.succeed(FindingsPort, {
            count: () => Ref.get(findingsCount),
            add: () => Ref.update(findingsCount, (n) => n + 1),
          })
          const auditLayer = Layer.succeed(AuditSink, {
            record: (e) => Ref.update(auditEvents, (xs) => [...xs, e]),
          })

          const simOk = yield* simulateAgent(auditAgent, {
            message: "Audit module",
            rules: [{ _tag: "Answer", text: "  all checks green  " }],
          }).pipe(Effect.provide(Layer.merge(findingsLayer, auditLayer)))
          expect(simOk.result.text).toBe("ALL CHECKS GREEN")

          const simHold = yield* simulateAgent(auditAgent, {
            message: "Audit risky module",
            rules: [{ _tag: "Answer", text: "HOLD: Dual sign-off needed" }],
          }).pipe(Effect.provide(Layer.merge(findingsLayer, auditLayer)))
          expect(Option.isSome(suspendedCursorOf(simHold.result.records))).toBe(true)

          // Run conformance kits on the tutorial primitives:
          for (const check of capabilityConformance({
            name: "tutorial-pci-audit",
            build: () => pciAudit({ blockRawPan: true }),
            extraTools: [refundTool],
            refusalCall: { toolName: "issueRefund", params: { chargeToken: "4111222233334444", cents: 100 } },
          })) {
            yield* check.run
          }
          for (const check of opConformance({
            name: "tutorial-normalize-summary",
            op: NormalizeSummary,
            validInput: { raw: " hello " },
            invalidInput: { raw: 123 },
            checkOutput: (out) => out === "HELLO",
          })) {
            yield* check.run
          }
          for (const check of flowConformance({
            name: "tutorial-triage-flow",
            buildFlow: () => triageFlow,
          })) {
            yield* check.run
          }

          return yield* Ref.get(auditEvents)
        }),
      ),
    )
    expect(auditTrail).toEqual([])
  })
})
