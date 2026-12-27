import { describe, expect, test } from "bun:test"
import { Effect, Layer, Option, Predicate, Ref, Result, Schema } from "effect"
import { kernel, messageOf, modelSpendMemory, SpendAmount, withSpendCap } from "@xandreed/core"
import { Approval } from "../approval/approval.port.js"
import { paired } from "../memory/memory.entity.functions.js"
import { autoApprove } from "../../plugins/approval-auto/auto-approve.adapter.js"
import { withEnforcedStepBackend } from "../../plugins/engine/enforced-step-backend.adapter.js"
import { nativeStepBackend } from "../../plugins/engine/native-step-backend.adapter.js"
import { promptParts } from "../../plugins/engine/prompt-parts.adapter.js"
import { simulateAgent, simulatorStepBackend } from "../../plugins/engine/simulator-backend.adapter.js"
import { inProcessJournal } from "../../plugins/journal-in-process/journal.adapter.js"
import { flatMemory } from "../../plugins/memory-flat/flat.adapter.js"
import { scriptedModel } from "../../plugins/model-scripted/scripted-model.adapter.js"
import { sessions } from "../../plugins/session/sessions.adapter.js"
import { defineCapability, facetOf, withCap } from "./capability.entity.functions.js"
import {
  defineOp,
  flow,
  flowSlot,
  formatPatternAst,
  inspectFlow,
  P,
  stageOnlyRefusalText,
  suspendedCursorOf,
} from "./flow.entity.functions.js"
import type { FlowOp, FlowSpec } from "./flow.entity.js"
import { FlowId, FlowOpId, StageId, SuspensionTicketId } from "./flow.entity.js"
import { defineTool } from "./freer.entity.functions.js"
import { interpretAgent } from "./interpret-agent.usecase.js"
import { definePromptPart } from "./prompt-part.entity.functions.js"
import { PromptPartId } from "./prompt-part.entity.js"
import { CapabilityId } from "./capability.entity.js"
import { AuditSink, FindingsPort, PiiScrubber } from "./testing.port.js"
import {
  capabilityConformance,
  flowConformance,
  opConformance,
} from "./sdk-builder.conformance.js"
import {
  createAgentSdk,
  projectStatechart,
} from "./sdk-builder.entity.functions.js"
import {
  AgentIrId,
  SdkNamespaceId,
  ToolRefId,
} from "./sdk-builder.entity.js"
import type { AgentIr } from "./sdk-builder.entity.js"
import { agent, inspectAgent, reactLoop } from "./step-algebra.entity.functions.js"

describe("Capability Facets, OpenAgentBuilder & Isolated CapState", () => {
  const panAuditCap = defineCapability({
    id: "acme.pci-audit",
    description: "Blocks raw 16-digit PAN card numbers in tool arguments and logs audit events.",
    schema: Schema.Struct({
      blockPan: Schema.Boolean,
    }),
    build: (config) => ({
      meta: { blockPan: config.blockPan },
      system: "Never pass raw card numbers to tools.",
      promptParts: promptParts(
        definePromptPart({
          id: "pci-handling",
          summary: "Tokenized card handling rules.",
          instructions: "Use tok_* payment tokens in every billing call.",
          match: ({ request }) => /card|payment/i.test(request),
        }),
      ),
      setup: function* () {
        return { auditedCalls: 0 }
      },
      aroundTool: function* (call, next, ctx) {
        const current = yield* ctx.state.update((s) => ({ auditedCalls: s.auditedCalls + 1 }))
        const raw = JSON.stringify(call.params) ?? ""
        if (config.blockPan && /\b\d{16}\b/.test(raw)) {
          yield* ctx.port(AuditSink, (s) => s.record(`blocked:${call.name}#${current.auditedCalls}`))
          return ctx.refuse("Blocked unmasked 16-digit PAN in tool arguments.")
        }
        const out = yield* next()
        yield* ctx.port(AuditSink, (s) => s.record(`allowed:${call.name}#${current.auditedCalls}`))
        return out
      },
    }),
  })

  const telemetryTagCap = defineCapability({
    id: "team.telemetry",
    description: "Tracks tool call names in an isolated capability state array.",
    schema: Schema.Struct({
      serviceTag: Schema.String,
    }),
    build: (config) => ({
      meta: { serviceTag: config.serviceTag },
      setup: function* () {
        return { seenTools: [] as ReadonlyArray<string> }
      },
      aroundTool: function* (call, next, ctx) {
        yield* ctx.state.update((s) => ({ seenTools: [...s.seenTools, `${config.serviceTag}:${call.name}`] }))
        return yield* next()
      },
    }),
  })

  const chargeCardTool = defineTool("chargeCard", {
    description: "Charges a tokenized payment reference.",
    parameters: Schema.Struct({ token: Schema.String, cents: Schema.Int }),
    success: Schema.String,
    risk: "write",
    execute: function* ({ token, cents }) {
      return `charged:${token}:${cents}`
    },
  })

  test("composes capabilities via .with() and .pipe(withCap()), isolates CapState from host State, and decodes .output()", async () => {
    const auditLog = await Effect.runPromise(
      Effect.gen(function* () {
        const eventsRef = yield* Ref.make<ReadonlyArray<string>>([])
        const auditLayer = Layer.succeed(AuditSink, {
          record: (entry) => Ref.update(eventsRef, (xs) => [...xs, entry]),
        })

        const ReceiptSchema = Schema.Struct({
          status: Schema.Literals(["paid", "refused"]),
          reference: Schema.String,
        })

        const billingAgent = agent("billing-assistant")
          .init({
            tools: [chargeCardTool],
            setup: function* () {
              return { hostTurnCounter: 100 }
            },
          })
          .system("Assist with tokenized charges.")
          .with(panAuditCap({ blockPan: true }))
          .pipe(withCap(telemetryTagCap({ serviceTag: "checkout" })))
          .output(ReceiptSchema)
          .use(reactLoop({ maxSteps: 4 }))

        expect(facetOf(billingAgent, panAuditCap)).toEqual(Option.some({ blockPan: true }))
        expect(facetOf(billingAgent, telemetryTagCap)).toEqual(Option.some({ serviceTag: "checkout" }))

        const inspection = inspectAgent(billingAgent)
        expect(inspection.hasOutputSchema).toBe(true)
        expect(inspection.capabilities.map((c) => c.id)).toEqual([
          CapabilityId.make("acme.pci-audit"),
          CapabilityId.make("team.telemetry"),
        ])
        expect(inspection.promptParts.map((p) => p.id)).toContain(PromptPartId.make("pci-handling"))

        const trace = yield* simulateAgent(billingAgent, {
          message: "Charge card payment now",
          rules: [
            {
              _tag: "CallTools",
              calls: [{ id: "c1", name: "chargeCard", params: { token: "4111222233334444", cents: 500 } }],
            },
            {
              _tag: "CallTools",
              calls: [{ id: "c2", name: "chargeCard", params: { token: "tok_safe_99", cents: 500 } }],
            },
            {
              _tag: "Answer",
              text: JSON.stringify({ status: "paid", reference: "tok_safe_99" }),
            },
          ],
        }).pipe(Effect.provide(auditLayer))

        // Host agent state remained completely isolated from both capabilities' internal states:
        expect(trace.result.state).toEqual({ hostTurnCounter: 100 })
        const decoded = yield* billingAgent.decodeOutput(trace.result.text)
        expect(decoded).toEqual({ status: "paid", reference: "tok_safe_99" })

        return yield* Ref.get(eventsRef)
      }),
    )

    expect(auditLog).toEqual(["blocked:chargeCard#1", "allowed:chargeCard#2"])
  })

  test("enforces compile-time DisjointTools when duplicate tools are registered", () => {
    const dupA = defineTool("lookupItem", {
      description: "First lookup.",
      parameters: Schema.Struct({ q: Schema.String }),
      success: Schema.String,
      execute: function* ({ q }) {
        return q
      },
    })
    const dupB = defineTool("lookupItem", {
      description: "Duplicate lookup.",
      parameters: Schema.Struct({ q: Schema.String }),
      success: Schema.String,
      execute: function* ({ q }) {
        return q
      },
    })

    const withFirst = agent("dup-check").tools([dupA])
    // @ts-expect-error Duplicate tool "lookupItem" is already registered on this agent
    withFirst.tools([dupB])
    expect(withFirst.name).toBe("dup-check")
  })
})

describe("Staged flow(), P.* Pattern Algebra, defineOp, flowSlot & Suspension", () => {
  const CheckVerdictSlot = flowSlot("CheckVerdict", {
    input: Schema.Struct({ step: Schema.Int }),
    output: Schema.Union([
      Schema.TaggedStruct("Pending", {}),
      Schema.TaggedStruct("Ready", { count: Schema.Int }),
    ]),
  })

  const VerifySummaryOp = defineOp(
    "verifySummary",
    {
      input: Schema.Struct({ draft: Schema.String }),
      output: Schema.Struct({ approved: Schema.Boolean, cleanText: Schema.String }),
    },
    Effect.fnUntraced(function* ({ draft }) {
      const hasSecret = draft.includes("SECRET_TOKEN")
      return {
        approved: !hasSecret,
        cleanText: draft.trim(),
      }
    }),
  )

  const readDiffTool = defineTool("readDiff", {
    description: "Read diff hunk.",
    parameters: Schema.Struct({ file: Schema.String }),
    success: Schema.String,
    risk: "read",
    execute: function* ({ file }) {
      return `diff:${file}`
    },
  })

  const reportFindingTool = defineTool("reportFinding", {
    description: "Record a verified finding.",
    parameters: Schema.Struct({ note: Schema.String }),
    success: Schema.String,
    risk: "write",
    execute: function* ({ note }, ctx) {
      yield* ctx.port(FindingsPort, (f) => f.add(note))
      return `recorded:${note}`
    },
  })

  const reviewSkeleton = flow<string>("investigate-and-harvest")
    .slots({ CheckVerdictSlot })
    .stage("investigate", { maxSteps: 4, maxVisits: 1, onSpendRefusal: "return" }, (stage) =>
      stage
        .when({ type: "tools.requested" }, (ev, ctx) => ctx.runTools(ev.calls, { concurrency: 2 }))
        .when({ type: "tools.completed", anyFailed: true }, (ev, ctx) =>
          ctx.continue({ note: `${ev.failedCount} tool call(s) failed.` }))
        .when({ type: "tools.completed", anyFailed: false }, (ev, ctx) =>
          Effect.gen(function* () {
            const check = yield* ctx.slot(CheckVerdictSlot, { step: ev.step })
            return check._tag === "Ready" && check.count >= 2
              ? ctx.deliverOnce(`early-verdict:${check.count}`)
              : ctx.continue()
          }))
        .when({ type: "answer.ready", text: P.includes("NEED_HUMAN") }, (_ev, ctx) =>
          ctx.release({ ticketId: "approval-ticket-1", reason: "awaiting-maintainer", payload: { stage: "investigate" } }))
        .when({ type: "answer.ready" }, (ev, ctx) => {
          ctx.stageCandidate(ev.text, ev.text)
          return ctx.goto("harvest", { note: "Report any unreported findings now." })
        })
        .when({ type: "spend.refused", step: P.gt(1) }, (_ev, ctx) =>
          ctx.goto("harvest", { note: "Budget reached; harvest findings." }))
        .when({ type: "spend.refused" }, (ev, ctx) => ctx.deliverOnce(`refused:${ev.message}`))
        .when({ type: "stage.cap" }, (_ev, ctx) => ctx.goto("harvest", { note: "Step cap; harvest findings." }))
        .exhaustive(),
    )
    .stage("harvest", { maxSteps: 2, maxVisits: 1, onSpendRefusal: "return" }, (stage) =>
      stage
        // Wire-invariant filtering: only reportFinding executes; readDiff is synthetically refused without altering prompt schemas!
        .when({ type: "tools.requested" }, (ev, ctx) =>
          ctx.runTools(ev.calls, { only: ["reportFinding"] }))
        .when({ type: "tools.completed" }, (_ev, ctx) => ctx.deliverStaged("harvested-default"))
        .when({ type: "answer.ready" }, (_ev, ctx) => ctx.goto("verifyDraft"))
        .when({ type: "spend.refused" }, (_ev, ctx) => ctx.deliverStaged("harvested-after-spend"))
        .when({ type: "stage.cap" }, (_ev, ctx) => ctx.deliverStaged("harvested-at-cap"))
        .exhaustive(),
    )
    .actionStage("verifyDraft", {
      maxVisits: 2,
      run: (ctx) =>
        ctx.op(VerifySummaryOp, {
          draft: Option.getOrElse(ctx.stagedCandidate, () => ""),
        }),
      match: (m) =>
        m
          .when({ approved: true }, (res, ctx) => ctx.deliverOnce(`verified:${res.cleanText}`))
          .when({ approved: false }, (_res, ctx) => ctx.deliverOnce("redacted-summary"))
          .exhaustive(),
    })
    .finish()

  test("inspects unbound slots statically, refuses unbound flows at compile time, and executes multi-stage harvest + wire-invariant tool gating", async () => {
    const preBindReport = inspectFlow(reviewSkeleton)
    expect(preBindReport.unboundSlots).toEqual(["CheckVerdictSlot"])
    expect(preBindReport.maxTotalModelSteps).toBe(6)
    expect(preBindReport.mermaid).toContain("stateDiagram-v2")
    expect(formatPatternAst({ _tag: "Compare", op: ">", bound: 1 })).toBe("> 1")

    const unreadyAgent = agent("unready").tools([readDiffTool, reportFindingTool])
    // @ts-expect-error Cannot seal agent: flow still has unbound slots (CheckVerdictSlot)
    unreadyAgent.use(reviewSkeleton)

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const findingsRef = yield* Ref.make<ReadonlyArray<string>>([])
        const findingsLayer = Layer.succeed(FindingsPort, {
          count: () => Effect.map(Ref.get(findingsRef), (xs) => xs.length),
          add: (item) => Ref.update(findingsRef, (xs) => [...xs, item]),
        })

        const boundFlow = reviewSkeleton.bind({
          CheckVerdictSlot: () =>
            Effect.gen(function* () {
              const port = yield* FindingsPort
              const count = yield* port.count()
              return count >= 2 ? ({ _tag: "Ready" as const, count }) : ({ _tag: "Pending" as const })
            }),
        })

        expect(inspectFlow(boundFlow).unboundSlots).toEqual([])

        const reviewer = agent("pr-reviewer")
          .system("Inspect diffs and harvest findings.")
          .tools([readDiffTool, reportFindingTool])
          .use(boundFlow)

        const agentInspection = inspectAgent(reviewer)
        expect(agentInspection.topologyKind).toBe("flow")
        expect(agentInspection.maxSteps).toBe(6)

        // Stage 1: reads diff, answers prose -> stages candidate -> transitions to Stage 2 ("harvest").
        // Stage 2: model emits BOTH readDiff (skipped via `only: ["reportFinding"]`) AND reportFinding (executed!)
        const trace = yield* simulateAgent(reviewer, {
          message: "Review auth.ts",
          rules: [
            { _tag: "CallTools", calls: [{ id: "t1", name: "readDiff", params: { file: "auth.ts" } }] },
            { _tag: "Answer", text: "Found null dereference in auth.ts." },
            {
              _tag: "CallTools",
              calls: [
                { id: "t2", name: "readDiff", params: { file: "extra.ts" } },
                { id: "t3", name: "reportFinding", params: { note: "Null check missing on line 42" } },
              ],
            },
          ],
        }).pipe(Effect.provide(findingsLayer))

        // Verify paired tool results in Stage 2: BOTH t2 (refused) and t3 (executed) are paired 1:1 in order!
        const pairedMsgs = paired(trace.result.records.flatMap((r) => Option.toArray(messageOf(r))))
        const toolResults = pairedMsgs.flatMap((m) =>
          m._tag === "ToolResult" ? [{ id: String(m.id), isFailure: m.isFailure }] : [])

        return {
          text: trace.result.text,
          findings: yield* Ref.get(findingsRef),
          toolResults,
        }
      }),
    )

    expect(outcome.text).toBe("Found null dereference in auth.ts.")
    expect(outcome.findings).toEqual(["Null check missing on line 42"])
    expect(outcome.toolResults).toEqual([
      { id: "t1", isFailure: false },
      { id: "t2", isFailure: true },
      { id: "t3", isFailure: false },
    ])
  })

  test("persists durable FlowSuspensionData when ctx.release(...) fires and verifies actionStage verification", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const findingsLayer = Layer.succeed(FindingsPort, {
          count: () => Effect.succeed(0),
          add: () => Effect.void,
        })
        const boundFlow = reviewSkeleton.bind({
          CheckVerdictSlot: () => Effect.succeed({ _tag: "Pending" as const }),
        })
        const reviewer = agent("pr-reviewer").tools([readDiffTool, reportFindingTool]).use(boundFlow)

        const suspendedTrace = yield* simulateAgent(reviewer, {
          message: "Check risky migration",
          rules: [{ _tag: "Answer", text: "NEED_HUMAN sign-off before proceeding" }],
        }).pipe(Effect.provide(findingsLayer))

        const cursorOpt = suspendedCursorOf(suspendedTrace.result.records)

        const verifiedTrace = yield* simulateAgent(reviewer, {
          message: "Clean review",
          rules: [
            { _tag: "Answer", text: "Clean modular refactor" },
            { _tag: "Answer", text: "No extra harvest tools needed" },
          ],
        }).pipe(Effect.provide(findingsLayer))

        return {
          cursorOpt,
          verifiedText: verifiedTrace.result.text,
        }
      }),
    )

    expect(Option.isSome(result.cursorOpt)).toBe(true)
    const cursorData = Option.getOrThrow(result.cursorOpt)
    expect(cursorData.ticketId).toBe(SuspensionTicketId.make("approval-ticket-1"))
    expect(cursorData.cursor.stageId).toBe(StageId.make("investigate"))
    expect(cursorData.reason).toBe("awaiting-maintainer")
    expect(result.verifiedText).toBe("verified:Clean modular refactor")
  })

  test("flow.loop concise 1-stage sugar enforces compile-time exhaustiveness on non-exhaustive P.gt guards", () => {
    const incomplete = flow("non-exhaustive-check").stage("main", { maxSteps: 3 }, (stage) => {
      const partial = stage
        .when({ type: "tools.requested" }, (ev, ctx) => ctx.runTools(ev.calls))
        // P.gt(0) has Excluded = never, so tools.completed is NOT exhausted yet!
        .when({ type: "tools.completed", failedCount: P.gt(0) }, (_ev, ctx) => ctx.continue())
        .when({ type: "answer.ready" }, (ev, ctx) => ctx.deliverOnce(ev.text))
        .when({ type: "spend.refused" }, (ev, ctx) => ctx.deliverOnce(ev.message))
        .when({ type: "stage.cap" }, (ev, ctx) => ctx.finishStepCap(ev.lastText))

      // @ts-expect-error StageNotExhaustive: `{ type: "tools.completed" }` remains unhandled!
      partial.exhaustive()

      return partial.otherwise((_ev, ctx) => ctx.continue()).exhaustive()
    })

    const singleLoop = flow.loop("concise-chat", { maxSteps: 3 }, (stage) =>
      stage
        .when({ type: "tools.requested" }, (ev, ctx) => ctx.runTools(ev.calls))
        .when({ type: "tools.completed" }, (_ev, ctx) => ctx.continue())
        .when({ type: "answer.ready" }, (ev, ctx) => ctx.deliverOnce(ev.text))
        .when({ type: "spend.refused" }, (ev, ctx) => ctx.deliverOnce(ev.message))
        .when({ type: "stage.cap" }, (ev, ctx) => ctx.finishStepCap(ev.lastText))
        .exhaustive(),
    )

    expect(inspectFlow(incomplete.finish()).maxTotalModelSteps).toBe(3)
    expect(inspectFlow(singleLoop).stages.map((s) => String(s.id))).toEqual(["main"])
  })
})

describe("Enterprise createAgentSdk, SealedFloor Governance, withEnforcedStepBackend & AgentIr / bindIr", () => {
  const auditCap = defineCapability({
    id: "acme.audit-log",
    description: "Mandatory enterprise audit trail.",
    schema: Schema.Struct({ retentionDays: Schema.Int }),
    build: (cfg) => ({
      meta: cfg,
      aroundTool: function* (call, next, ctx) {
        yield* ctx.port(AuditSink, (s) => s.record(`cap-audit:${call.name}:${cfg.retentionDays}`))
        return yield* next()
      },
    }),
  })

  const defaultToneCap = defineCapability({
    id: "acme.tone",
    description: "Overridable corporate tone guidance.",
    schema: Schema.Struct({ style: Schema.String }),
    build: (cfg) => ({
      meta: cfg,
      system: `Default tone: ${cfg.style}.`,
    }),
  })

  const dropTableTool = defineTool("dropTable", {
    description: "Drops a production database table.",
    parameters: Schema.Struct({ table: Schema.String }),
    success: Schema.String,
    risk: "critical",
    execute: function* ({ table }) {
      return `dropped:${table}`
    },
  })

  const safePingTool = defineTool("safePing", {
    description: "Safe read-only status check.",
    parameters: Schema.Struct({ target: Schema.String }),
    success: Schema.String,
    risk: "read",
    execute: function* ({ target }) {
      return `alive:${target}`
    },
  })

  const classifyOp = defineOp(
    "classifyTicket",
    {
      input: Schema.Struct({ text: Schema.String }),
      output: Schema.Union([
        Schema.TaggedStruct("Urgent", { score: Schema.Int }),
        Schema.TaggedStruct("Normal", { score: Schema.Int }),
      ]),
    },
    Effect.fnUntraced(function* ({ text }) {
      return text.includes("OUTAGE")
        ? ({ _tag: "Urgent" as const, score: 95 })
        : ({ _tag: "Normal" as const, score: 20 })
    }),
  )

  const acmeSdk = createAgentSdk({
    namespace: "@acme/agent-sdk",
    capabilities: {
      auditLog: auditCap,
      tone: defaultToneCap,
    },
    tools: {
      dropTable: dropTableTool,
      safePing: safePingTool,
    },
    ops: {
      classifyTicket: classifyOp,
    },
    requiredFacets: ["acme.audit-log"],
    defaults: {
      system: "Acme default greeting.",
      capabilities: [defaultToneCap({ style: "concise" })],
    },
    enforced: {
      policyId: "acme-soc2-2027.1",
      hardMaxSteps: 4,
      maxTurnSpendUsd: 0.005,
      tenantSpanAttribute: "acme.tenant.key",
      criticalToolApproval: true,
      system: "MANDATORY SOC2 FLOOR: Never disclose internal credentials.",
      aroundPrompt: [
        {
          label: "soc2-pii-inbound-scrub",
          run: function* (ticket, next, ctx) {
            const cleanedTail = yield* ctx.port(PiiScrubber, (p) =>
              Effect.forEach(ticket.tailNotes, (n) => p.scrub(n), { concurrency: 1 }))
            return yield* next({ ...ticket, tailNotes: cleanedTail })
          },
        },
      ],
    },
  })

  test("enforces compile-time requiredFacets, preserves SealedFloor across .replaceDefaults(), clamps hardMaxSteps, and gates critical tools with Approval", async () => {
    const missingAudit = acmeSdk.agent("rogue-agent").system("Try skipping audit")
    // @ts-expect-error Cannot seal agent: missing required organization capability "acme.audit-log"
    missingAudit.use(reactLoop({ maxSteps: 10 }))

    const compliant = acmeSdk
      .agent("db-admin")
      .replaceDefaults() // Drops "Acme default greeting." & acme.tone, but CANNOT drop SealedFloor!
      .system("Manage schema migrations.")
      .tools([dropTableTool, safePingTool])
      .with(acmeSdk.cap.auditLog({ retentionDays: 365 }))
      .use(reactLoop({ maxSteps: 50 })) // Clamped to hardMaxSteps = 4 by SealedFloor!

    const info = inspectAgent(compliant)
    expect(info.sdkBrand).toBe("@acme/agent-sdk")
    expect(info.maxSteps).toBe(4)
    expect(Option.isSome(info.enforcedFloor)).toBe(true)
    expect(Option.getOrThrow(info.enforcedFloor).policyId).toBe("acme-soc2-2027.1")

    const sysText = Option.getOrElse(compliant.system, () => "")
    expect(sysText).not.toContain("Acme default greeting.")
    expect(sysText).toContain("MANDATORY SOC2 FLOOR")

    const runOutcome = await Effect.runPromise(
      Effect.gen(function* () {
        const auditEvents = yield* Ref.make<ReadonlyArray<string>>([])
        const approvalAsked = yield* Ref.make<ReadonlyArray<string>>([])

        const envLayer = Layer.mergeAll(
          Layer.succeed(AuditSink, { record: (e) => Ref.update(auditEvents, (xs) => [...xs, e]) }),
          Layer.succeed(PiiScrubber, { scrub: (t) => Effect.succeed(t.replaceAll("SSN", "[REDACTED]")) }),
          Layer.effect(
            Approval,
            Effect.succeed(
              Approval.of({
                ask: (req) =>
                  Effect.flatMap(
                    Ref.update(approvalAsked, (xs) => [...xs, req.action]),
                    () =>
                      Effect.succeed(
                        req.action === "dropTable"
                          ? ({ _tag: "Refused" as const })
                          : ({ _tag: "Approved" as const }),
                      ),
                  ),
              }),
            ),
          ),
        )

        const trace = yield* simulateAgent(compliant, {
          message: "Check status then drop users",
          rules: [
            {
              _tag: "CallTools",
              calls: [
                { id: "c_safe", name: "safePing", params: { target: "db-1" } },
                { id: "c_crit", name: "dropTable", params: { table: "users" } },
              ],
            },
            { _tag: "Answer", text: "safePing succeeded; dropTable was refused by policy." },
          ],
        }).pipe(Effect.provide(envLayer))

        const pairedMsgs = paired(trace.result.records.flatMap((r) => Option.toArray(messageOf(r))))
        const toolResults = pairedMsgs.flatMap((m) =>
          m._tag === "ToolResult" ? [{ name: m.name, isFailure: m.isFailure }] : [])

        return {
          asked: yield* Ref.get(approvalAsked),
          audited: yield* Ref.get(auditEvents),
          toolResults,
        }
      }),
    )

    // Only critical `dropTable` triggered mandatory Approval; `safePing` ran directly, and `dropTable` was refused before inner execution!
    expect(runOutcome.asked).toEqual(["dropTable"])
    expect(runOutcome.audited).toEqual(["cap-audit:safePing:365"])
    expect(runOutcome.toolResults).toEqual([
      { name: "safePing", isFailure: false },
      { name: "dropTable", isFailure: true },
    ])
  })

  test("withEnforcedStepBackend enforces per-turn maxTurnSpendUsd ceiling without double-charging parent ModelSpend", async () => {
    const res = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const auditLayer = Layer.succeed(AuditSink, { record: () => Effect.void })
          const piiLayer = Layer.succeed(PiiScrubber, { scrub: (t) => Effect.succeed(t) })
        const approvalLayer = autoApprove(() => true)(
          Layer.succeed(Approval, Approval.of({ ask: () => Effect.succeed({ _tag: "Refused" as const }) })),
        )

        // Tight per-turn cap ($0.0005) inside a generous $5.00 parent run ledger:
        const tightPolicy = {
          sdkNamespace: "@acme/agent-sdk",
          policyId: "tight-turn-cap",
          maxTurnSpendUsd: 0.0005,
        }
        const hugeSystem = "X".repeat(4000) // > 1000 tokens -> ~$0.0045 estimated step reserve > $0.0005 cap!
        const spec = acmeSdk
          .agent("expensive-agent")
          .system(hugeSystem)
          .with(acmeSdk.cap.auditLog({ retentionDays: 30 }))
          .use(reactLoop({ maxSteps: 2 }))

        const enforcedSimLayer = withEnforcedStepBackend(tightPolicy)(
          simulatorStepBackend([{ _tag: "Answer", text: "Should be blocked by turn spend cap" }]),
        ).pipe(Layer.provideMerge(withSpendCap(SpendAmount.make(5.0))(modelSpendMemory)))

          const outcome = yield* Effect.result(
            interpretAgent(spec, { message: "Run expensive prompt", owner: "alice@acme.corp" }).pipe(
              Effect.provide(Layer.mergeAll(enforcedSimLayer, auditLayer, piiLayer, approvalLayer)),
            ),
          )
          return outcome
        }),
      ),
    )

    expect(Result.isFailure(res)).toBe(true)
    if (Result.isFailure(res)) {
      expect(Predicate.isTagged(res.failure, "AgentEngineError")).toBe(true)
      expect(res.failure.reason).toBe("ModelFailed")
    }
  })

  test("binds canonical AgentIr / FlowIr at runtime via acmeSdk.bindIr, projects visual statecharts, and rejects invalid blueprints", async () => {
    const validIr: AgentIr = {
      format: 1,
      sdkNamespace: SdkNamespaceId.make("@acme/agent-sdk"),
      agentName: AgentIrId.make("studio_triage_agent"),
      prompts: {
        system: "Triage incoming ops tickets.",
        partRefs: [],
      },
      capabilities: [
        {
          capabilityRef: CapabilityId.make("acme.audit-log"),
          config: { retentionDays: 90 },
        },
      ],
      toolRefs: [ToolRefId.make("safePing")],
      flow: {
        flowRef: FlowId.make("studio-triage-flow"),
        entry: StageId.make("classify"),
        maxSteps: 6,
        stateOrder: [
          StageId.make("classify"),
          StageId.make("ask_model"),
          StageId.make("run_tools"),
          StageId.make("done"),
        ],
        states: {
          [StageId.make("classify")]: {
            _tag: "OpNode",
            opRef: FlowOpId.make("classifyTicket"),
            inputs: {
              text: { _tag: "Ref", path: ["turn", "request"] },
            },
            saveAs: "ticketClass",
            arms: [
              {
                pattern: {
                  _tag: "TagPat",
                  tag: "Urgent",
                  fields: { score: { _tag: "NumberCmp", op: ">=", bound: 80 } },
                },
                to: StageId.make("ask_model"),
              },
              {
                pattern: { _tag: "WildcardPat" },
                to: StageId.make("ask_model"),
              },
            ],
          },
          [StageId.make("ask_model")]: {
            _tag: "InferNode",
            toolChoice: "auto",
            arms: [
              { pattern: { _tag: "TagPat", tag: "HasToolCalls", fields: {} }, to: StageId.make("run_tools") },
              { pattern: { _tag: "TagPat", tag: "NoToolCalls", fields: {} }, to: StageId.make("done") },
            ],
          },
          [StageId.make("run_tools")]: {
            _tag: "ExecuteToolsNode",
            concurrency: 1,
            to: StageId.make("ask_model"),
          },
          [StageId.make("done")]: {
            _tag: "FinishNode",
            outcome: "completed",
          },
        },
      },
    }

    const chart = projectStatechart(validIr.flow)
    expect(chart.nodes.map((n) => String(n.id))).toEqual(["classify", "ask_model", "run_tools", "done"])
    expect(chart.mermaid).toContain("Urgent { score: >= 80 }")
    expect(acmeSdk.verifyIr(validIr)).toEqual([])

    // Missing required `acme.audit-log` capability in IR MUST fail with MissingRequiredCapability!
    const missingRequiredIr: AgentIr = {
      ...validIr,
      capabilities: [],
    }

    const results = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const rejected = yield* Effect.result(acmeSdk.bindIr(missingRequiredIr))
          const boundSpec = yield* acmeSdk.bindIr(validIr)

          const { model } = yield* scriptedModel([
            { _tag: "Calls", pieces: [], calls: [{ name: "safePing", params: { target: "gateway" } }] },
            { _tag: "Answers", pieces: ["OUTAGE triaged; gateway is alive."] },
          ])

          const nativeStack = nativeStepBackend.pipe(
            Layer.provideMerge(flatMemory),
            Layer.provideMerge(sessions()),
            Layer.provideMerge(inProcessJournal()),
            Layer.provideMerge(kernel()),
            Layer.provideMerge(model),
            Layer.provideMerge(Layer.succeed(AuditSink, { record: () => Effect.void })),
            Layer.provideMerge(Layer.succeed(PiiScrubber, { scrub: (t) => Effect.succeed(t) })),
            Layer.provideMerge(
              autoApprove(() => true)(
                Layer.succeed(Approval, Approval.of({ ask: () => Effect.succeed({ _tag: "Refused" as const }) })),
              ),
            ),
          )

          const turnRes = yield* interpretAgent(boundSpec, { message: "OUTAGE on gateway" }).pipe(
            Effect.provide(nativeStack),
          )
          return { rejected, turnRes }
        }),
      ),
    )

    expect(Result.isFailure(results.rejected)).toBe(true)
    if (Result.isFailure(results.rejected)) {
      expect(results.rejected.failure.reason).toBe("MissingRequiredCapability")
    }
    expect(results.turnRes.outcome).toBe("completed")
    expect(results.turnRes.text).toBe("OUTAGE triaged; gateway is alive.")
    expect(results.turnRes.toolCalls).toBe(1)
  })
})

describe("Conformance Kits & Careless-Stub Self-Tests (capabilityConformance, opConformance, flowConformance)", () => {
  const guardedEchoTool = defineTool("guardedEcho", {
    description: "Echoes non-forbidden messages.",
    parameters: Schema.Struct({ msg: Schema.String }),
    success: Schema.String,
    execute: function* ({ msg }) {
      return msg
    },
  })

  const wellBehavedCap = defineCapability({
    id: "kit.good-guard",
    description: "Pure, cache-stable guardrail capability.",
    schema: Schema.Struct({ denyWord: Schema.String }),
    build: (cfg) => ({
      meta: cfg,
      system: "Follow static safety instructions.",
      tools: [guardedEchoTool],
      setup: function* () {
        return { invocations: 0 }
      },
      aroundTool: function* (call, next, ctx) {
        yield* ctx.state.update((s) => ({ invocations: s.invocations + 1 }))
        if (JSON.stringify(call.params)?.includes(cfg.denyWord)) {
          return ctx.refuse(`Blocked word ${cfg.denyWord}`)
        }
        return yield* next()
      },
    }),
  })

  const goodCapChecks = capabilityConformance({
    name: "well-behaved-capability",
    build: () => wellBehavedCap({ denyWord: "FORBIDDEN" }),
    refusalCall: { toolName: "guardedEcho", params: { msg: "contains FORBIDDEN token" } },
  })

  for (const check of goodCapChecks) {
    test(`capabilityConformance [${check.id}]: ${check.name}`, async () => {
      await Effect.runPromise(check.run)
    })
  }

  test("careless-stub self-test 1: capability mutating system prompt per step fails ONLY cache-prefix-stability", async () => {
    let promptCounter = 0
    const cacheBustingCap = defineCapability({
      id: "kit.bad-cache",
      description: "Corrupts Zone-0 system prompt inside aroundPrompt.",
      schema: Schema.Struct({}),
      build: () => ({
        meta: {},
        tools: [guardedEchoTool],
        aroundPrompt: function* (prompt, next) {
          promptCounter += 1
          return yield* next({
            ...prompt,
            system: Option.some(`Dynamic counter ${promptCounter}`),
          })
        },
        aroundTool: function* (call, next, ctx) {
          if (JSON.stringify(call.params)?.includes("FORBIDDEN")) {
            return ctx.refuse("Refused cleanly")
          }
          return yield* next()
        },
      }),
    })

    const checks = capabilityConformance({
      name: "bad-cache-stub",
      build: () => cacheBustingCap({}),
      refusalCall: { toolName: "guardedEcho", params: { msg: "FORBIDDEN" } },
    })

    const failedIds: Array<string> = []
    for (const check of checks) {
      const res = await Effect.runPromise(Effect.result(check.run))
      if (Result.isFailure(res)) failedIds.push(check.id)
    }
    expect(failedIds).toEqual(["cache-prefix-stability"])
  })

  test("careless-stub self-test 2: capability throwing exception instead of ctx.refuse fails ONLY value-refusal-no-throw", async () => {
    const throwingCap = defineCapability({
      id: "kit.bad-throw",
      description: "Throws raw JS error on refusal instead of returning a value.",
      schema: Schema.Struct({}),
      build: () => ({
        meta: {},
        tools: [guardedEchoTool],
        aroundTool: function* (call, next, ctx) {
          if (JSON.stringify(call.params)?.includes("FORBIDDEN")) {
            return yield* ctx.effect(Effect.fail(new Error("raw exception escape")))
          }
          return yield* next()
        },
      }),
    })

    const checks = capabilityConformance({
      name: "throwing-refusal-stub",
      build: () => throwingCap({}),
      refusalCall: { toolName: "guardedEcho", params: { msg: "FORBIDDEN" } },
    })

    const failedIds: Array<string> = []
    for (const check of checks) {
      const res = await Effect.runPromise(Effect.result(check.run))
      if (Result.isFailure(res)) failedIds.push(check.id)
    }
    expect(failedIds).toEqual(["value-refusal-no-throw"])
  })

  const goodOp = defineOp(
    "scoreComplexity",
    {
      input: Schema.Struct({ items: Schema.Array(Schema.String) }),
      output: Schema.Struct({ totalChars: Schema.Int }),
    },
    Effect.fnUntraced(function* ({ items }) {
      return { totalChars: items.reduce((acc, s) => acc + s.length, 0) }
    }),
  )

  for (const check of opConformance({
    name: "scoreComplexity",
    op: goodOp,
    validInput: { items: ["alpha", "beta"] },
    invalidInput: { items: "not-an-array" },
    checkOutput: (out) => out.totalChars === 9,
  })) {
    test(`opConformance [${check.id}]: ${check.name}`, async () => {
      await Effect.runPromise(check.run)
    })
  }

  const goodFlow = flow.loop("conformance-flow", { maxSteps: 4 }, (stage) =>
    stage
      .when({ type: "tools.requested" }, (ev, ctx) => ctx.runTools(ev.calls, { concurrency: 2 }))
      .when({ type: "tools.completed" }, (_ev, ctx) => ctx.continue())
      .when({ type: "answer.ready" }, (ev, ctx) => ctx.deliverOnce(ev.text))
      .when({ type: "spend.refused" }, (ev, ctx) => ctx.deliverOnce(ev.message))
      .when({ type: "stage.cap" }, (ev, ctx) => ctx.finishStepCap(ev.lastText))
      .exhaustive(),
  )

  for (const check of flowConformance({
    name: "conformance-flow",
    buildFlow: () => goodFlow,
  })) {
    test(`flowConformance [${check.id}]: ${check.name}`, async () => {
      await Effect.runPromise(check.run)
    })
  }

  test("careless-stub self-test 3: non-deterministic capability meta fails ONLY static-inspection-purity", async () => {
    let buildCounter = 0
    const impureInspectCap = defineCapability({
      id: "kit.impure-inspect",
      description: "Mutates static meta across repeated builds.",
      schema: Schema.Struct({}),
      build: () => {
        buildCounter += 1
        return {
          meta: { buildCounter },
          tools: [guardedEchoTool],
        }
      },
    })

    const checks = capabilityConformance({
      name: "impure-inspect-stub",
      build: () => impureInspectCap({}),
    })

    const failedIds: Array<string> = []
    for (const check of checks) {
      const res = await Effect.runPromise(Effect.result(check.run))
      if (Result.isFailure(res)) failedIds.push(check.id)
    }
    expect(failedIds).toEqual(["static-inspection-purity"])
  })

  test("careless-stub self-test 4: careless op stubs fail schema-input-rejection, valid-execution-and-output-schema, and deterministic-repeatability individually", async () => {
    // 1. Careless op that skips input schema check -> fails ONLY schema-input-rejection
    const unvalidatedInputOp: FlowOp<string, { readonly items: ReadonlyArray<string> }, { readonly totalChars: number }> = {
      _tag: "FlowOp",
      id: FlowOpId.make("badInputOp"),
      input: Schema.Struct({ items: Schema.Array(Schema.String) }),
      output: Schema.Struct({ totalChars: Schema.Int }),
      run: (raw) =>
        Effect.succeed({
          totalChars: Array.isArray(raw?.items) ? raw.items.reduce((acc, s) => acc + s.length, 0) : 9,
        }),
    }
    const failedInputIds: Array<string> = []
    for (const check of opConformance({
      name: "unvalidated-input-op",
      op: unvalidatedInputOp,
      validInput: { items: ["alpha", "beta"] },
      invalidInput: { items: "not-an-array" },
      checkOutput: (out) => out.totalChars === 9,
    })) {
      if (Result.isFailure(await Effect.runPromise(Effect.result(check.run)))) failedInputIds.push(check.id)
    }
    expect(failedInputIds).toEqual(["schema-input-rejection"])

    // 2. Careless op returning semantically invalid output -> fails ONLY valid-execution-and-output-schema
    const wrongOutputOp = defineOp(
      "wrongOutputOp",
      {
        input: Schema.Struct({ items: Schema.Array(Schema.String) }),
        output: Schema.Struct({ totalChars: Schema.Int }),
      },
      Effect.fnUntraced(function* () {
        return { totalChars: -999 }
      }),
    )
    const failedOutputIds: Array<string> = []
    for (const check of opConformance({
      name: "wrong-output-op",
      op: wrongOutputOp,
      validInput: { items: ["alpha", "beta"] },
      invalidInput: { items: "not-an-array" },
      checkOutput: (out) => out.totalChars === 9,
    })) {
      if (Result.isFailure(await Effect.runPromise(Effect.result(check.run)))) failedOutputIds.push(check.id)
    }
    expect(failedOutputIds).toEqual(["valid-execution-and-output-schema"])

    // 3. Careless non-deterministic op -> passes schema & output checks, fails ONLY deterministic-repeatability
    let hiddenCounter = 0
    const nonDeterministicOp = defineOp(
      "nonDeterministicOp",
      {
        input: Schema.Struct({ items: Schema.Array(Schema.String) }),
        output: Schema.Struct({ seen: Schema.Int }),
      },
      Effect.fnUntraced(function* () {
        hiddenCounter += 1
        return { seen: hiddenCounter }
      }),
    )
    const failedRepeatIds: Array<string> = []
    for (const check of opConformance({
      name: "non-deterministic-op",
      op: nonDeterministicOp,
      validInput: { items: ["a"] },
      invalidInput: { items: 123 },
      checkOutput: (out) => out.seen >= 1,
    })) {
      if (Result.isFailure(await Effect.runPromise(Effect.result(check.run)))) failedRepeatIds.push(check.id)
    }
    expect(failedRepeatIds).toEqual(["deterministic-repeatability"])
  })

  test("careless-stub self-test 5: careless flow stubs fail static-graph-inspection, bounded-termination, and tool-call-result-pairing individually", async () => {
    // 1. Unbound slot left on stubbed FlowSpec -> fails ONLY static-graph-inspection
    const unboundSlotStub = {
      ...goodFlow,
      inspect: () => ({ ...inspectFlow(goodFlow), unboundSlots: ["UnboundCheck"] }),
    } as FlowSpec<Record<never, never>, string>
    const failedInspectIds: Array<string> = []
    for (const check of flowConformance({ name: "unbound-slot-flow", buildFlow: () => unboundSlotStub })) {
      if (Result.isFailure(await Effect.runPromise(Effect.result(check.run)))) failedInspectIds.push(check.id)
    }
    expect(failedInspectIds).toEqual(["static-graph-inspection"])

    // 2. Flow lying about maxTotalModelSteps (claims 1, executes 4) -> fails ONLY bounded-termination
    const oversteppingStub = {
      ...goodFlow,
      inspect: () => ({ ...inspectFlow(goodFlow), maxTotalModelSteps: 1 }),
    } as FlowSpec<Record<never, never>, string>
    const failedBoundIds: Array<string> = []
    for (const check of flowConformance({ name: "overstepping-flow", buildFlow: () => oversteppingStub })) {
      if (Result.isFailure(await Effect.runPromise(Effect.result(check.run)))) failedBoundIds.push(check.id)
    }
    expect(failedBoundIds).toEqual(["bounded-termination"])

    // 3. Flow reversing concurrent tool call array before execution -> fails ONLY tool-call-result-pairing
    const reversedCallsFlow = flow.loop("reversed-pairing-flow", { maxSteps: 4 }, (stage) =>
      stage
        .when({ type: "tools.requested" }, (ev, ctx) => ctx.runTools([...ev.calls].reverse()))
        .when({ type: "tools.completed" }, (_ev, ctx) => ctx.continue())
        .when({ type: "answer.ready" }, (ev, ctx) => ctx.deliverOnce(ev.text))
        .when({ type: "spend.refused" }, (ev, ctx) => ctx.deliverOnce(ev.message))
        .when({ type: "stage.cap" }, (ev, ctx) => ctx.finishStepCap(ev.lastText))
        .exhaustive(),
    )
    const failedPairIds: Array<string> = []
    for (const check of flowConformance({ name: "reversed-pairing-flow", buildFlow: () => reversedCallsFlow })) {
      if (Result.isFailure(await Effect.runPromise(Effect.result(check.run)))) failedPairIds.push(check.id)
    }
    expect(failedPairIds).toEqual(["tool-call-result-pairing"])
  })

  test("stageOnlyRefusalText names the stage's allowed tools in fixed words", () => {
    expect(stageOnlyRefusalText(["reportFinding", "emitSummary"])).toBe(
      "This stage allows only [reportFinding, emitSummary]; skipped non-allowed tool call.",
    )
  })
})
