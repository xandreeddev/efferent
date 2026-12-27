// Lesson 22's six code files, compiled with tsc, checked against the base
// program, and run on the kernel with scriptedModel and a scripted Approval
// host:
// - BASE_AGENT holds every piece agent.source.ts replaces once;
// - Format leaves every starter text and experiment unchanged;
// - zero-IO inspectFlow(triageFlow), inspectAgent(assistant) and facetOf(assistant, billingSdk.cap.pciGuard);
// - capabilityConformance (4 checks) and flowConformance (3 checks) pass on starter and catch bypass-pci-guard and reverse-flow-calls;
// - scriptedModel proves pciGuard refusal -> triageFlow repair note -> lookupCharge -> enforced criticalToolApproval on issueRefund;
// - type-level: omitting .with(billingSdk.cap.pciGuard(...)) fails tsc naming "billing.pci-guard", and omitting approvalOn(pane) fails tsc naming Approval.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Deferred, Effect, Fiber, Layer, Option, Ref } from "effect"
import type { LanguageModel } from "effect/ai"
import type { ConformanceCheck } from "@xandreed/core"
import {
  Approval,
  APPROVAL_REFUSED,
  capabilityConformance,
  flowConformance,
  scriptedModel,
} from "@xandreed/sdk"
import type {
  AgentInspection,
  AnyCapability,
  ApprovalRequest,
  Decision,
  DefinedFreerTool,
  FlowInspection,
  FlowSpec,
  ModelScript,
} from "@xandreed/sdk"
import { formatRegion } from "../../format.ts"
import { BASE_AGENT, IMPORTS as BASE_IMPORTS } from "../base/agent.source.ts"
import { CHAT } from "../tools/chat.source.ts"
import { DEFAULT_MEMORY, memoryModuleOf } from "../tools/memory.source.ts"
import {
  APPROVAL_LINE,
  DEFAULT_AGENT,
  IMPORTS,
  moduleOf,
  REPLACED,
  REPLACED_IMPORTS,
  WITH_PCI_GUARD_LINE,
} from "./agent.source.ts"
import { capabilityModuleOf, DEFAULT_CAPABILITY } from "./capability.source.ts"
import { autoApproveFloor, bypassPciGuard, reverseFlowCalls, writeMaxSteps } from "./config-edit.ts"
import { DEFAULT_FLOW, flowModuleOf } from "./flow.source.ts"
import { DEFAULT_SDK, sdkModuleOf } from "./sdk.source.ts"
import { DEFAULT_TOOLS, toolsModuleOf } from "./tools.source.ts"

const dir = new URL("./generated-program-check/", import.meta.url)
const tsconfig = new URL("./tsconfig.json", dir)

interface FileOverrides {
  readonly agent?: string
  readonly capability?: string
  readonly flow?: string
  readonly sdk?: string
  readonly tools?: string
}

const write = (name: string, overrides: FileOverrides = {}) => {
  const at = new URL(`./${name}/`, dir)
  mkdirSync(at, { recursive: true })
  writeFileSync(new URL("./agent.ts", at), moduleOf(overrides.agent ?? DEFAULT_AGENT))
  writeFileSync(new URL("./capability.ts", at), capabilityModuleOf(overrides.capability ?? DEFAULT_CAPABILITY))
  writeFileSync(new URL("./flow.ts", at), flowModuleOf(overrides.flow ?? DEFAULT_FLOW))
  writeFileSync(new URL("./sdk.ts", at), sdkModuleOf(overrides.sdk ?? DEFAULT_SDK))
  writeFileSync(new URL("./tools.ts", at), toolsModuleOf(overrides.tools ?? DEFAULT_TOOLS))
  writeFileSync(new URL("./memory.ts", at), memoryModuleOf(DEFAULT_MEMORY))
  writeFileSync(new URL("./chat.ts", at), CHAT)
  return at
}

const runTsc = (include: ReadonlyArray<string>) => {
  writeFileSync(tsconfig, JSON.stringify({ extends: "../../../../../tsconfig.learn.json", include, exclude: [] }))
  return Bun.spawnSync(["bunx", "tsc", "-p", fileURLToPath(tsconfig)], {
    cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
  })
}

interface Shown {
  readonly replies: ReadonlyArray<string>
  readonly errors: ReadonlyArray<string>
  readonly status: ReadonlyArray<string>
}

type Pane = {
  readonly onSend: (send: (text: string) => void) => void
  readonly appendToAnswer: (piece: string) => void
  readonly finishAnswer: (text: string) => void
  readonly showError: (error: unknown) => void
  readonly showStatus: (text: string) => void
}

type Run = (
  approvalOn: (pane: Pane) => Layer.Layer<Approval>,
  pane: Pane,
  model: Layer.Layer<LanguageModel.LanguageModel>,
) => Effect.Effect<void, unknown>

const runMain = (
  folder: URL,
  messages: ReadonlyArray<string>,
  script: ModelScript,
  decisions: ReadonlyArray<Decision>,
) =>
  Effect.gen(function* () {
    const { run }: { readonly run: Run } = yield* Effect.promise(() => import(new URL("./agent.ts", folder).href))
    const { model, calls } = yield* scriptedModel(script)
    const asked = yield* Ref.make<ReadonlyArray<ApprovalRequest>>([])
    const host = Layer.succeed(
      Approval,
      Approval.of({
        ask: (request) =>
          Effect.map(
            Ref.updateAndGet(asked, (all) => [...all, request]),
            (all): Decision => decisions[all.length - 1] ?? { _tag: "Refused" },
          ),
      }),
    )
    const shown = yield* Ref.make<Shown>({ replies: [], errors: [], status: [] })
    const done = yield* Deferred.make<void>()
    const sent = yield* Deferred.make<(text: string) => void>()
    let send: (text: string) => void = () => {}
    const note = (key: keyof Shown, text: string) =>
      Effect.runSync(Ref.update(shown, (all) => ({ ...all, [key]: [...all[key], text] })))
    const answered = () => {
      const count = Effect.runSync(Effect.map(Ref.get(shown), (all) => all.replies.length + all.errors.length))
      const next = messages[count]
      if (next === undefined) Effect.runSync(Deferred.succeed(done, undefined))
      else send(next)
    }
    const pane: Pane = {
      onSend: (given) => {
        send = given
        Effect.runSync(Deferred.succeed(sent, given))
      },
      appendToAnswer: () => {},
      finishAnswer: (text) => {
        note("replies", text)
        answered()
      },
      showError: (error) => {
        note("errors", String(error))
        answered()
      },
      showStatus: (text) => note("status", text),
    }
    const program = yield* Effect.forkChild(run(() => host, pane, model))
    const given = yield* Deferred.await(sent)
    given(messages[0] ?? "")
    yield* Deferred.await(done)
    yield* Fiber.interrupt(program)
    return { shown: yield* Ref.get(shown), calls: yield* calls, asked: yield* Ref.get(asked) }
  }).pipe(Effect.scoped, Effect.timeout("10 seconds"))

const failedIds = (checks: ReadonlyArray<ConformanceCheck>) =>
  Effect.runPromise(
    Effect.forEach(
      checks,
      (check) => Effect.match(check.run, { onFailure: () => [check.id], onSuccess: () => [] }),
      { concurrency: 1 },
    ).pipe(Effect.map((ids) => ids.flat())),
  )

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe("lesson 22's displayed program", () => {
  test("the base program still holds every piece this lesson replaces in it", () => {
    for (const [from] of REPLACED) expect({ from, held: BASE_AGENT.split(from).length - 1 }).toEqual({ from, held: 1 })
    for (const [from] of REPLACED_IMPORTS)
      expect({ from, held: BASE_IMPORTS.split(from).length - 1 }).toEqual({ from, held: 1 })
    expect(IMPORTS).toContain('import { billingSdk } from "./sdk.ts"')
    expect(DEFAULT_AGENT).toContain('billingSdk\n  .agent("assistant")')
    expect(DEFAULT_AGENT).toContain(WITH_PCI_GUARD_LINE)
    expect(DEFAULT_AGENT).toContain(".use(billingSdk.flows.triageFlow)")
  })

  test("Format leaves every starter text and every experiment output unchanged", async () => {
    const texts = [
      DEFAULT_TOOLS,
      DEFAULT_CAPABILITY,
      DEFAULT_FLOW,
      DEFAULT_SDK,
      DEFAULT_AGENT,
      Option.getOrThrow(autoApproveFloor(DEFAULT_AGENT)),
      Option.getOrThrow(bypassPciGuard(DEFAULT_CAPABILITY)),
      Option.getOrThrow(reverseFlowCalls(DEFAULT_FLOW)),
    ]
    for (const text of texts) {
      expect(await formatRegion(text, "")).toEqual({ ok: true, text })
    }
  })

  test("zero-IO inspectFlow, inspectAgent and facetOf extract P.gt(0) guards, pciGuard facet metadata, and enforced floor step clamping", async () => {
    const stockAt = write("inspect-stock")
    const { flowReport } = (await import(new URL("./flow.ts", stockAt).href)) as { flowReport: FlowInspection }
    expect(String(flowReport.id)).toBe("billing-triage")
    expect(flowReport.maxTotalModelSteps).toBe(5)
    expect(flowReport.unboundSlots).toEqual([])
    expect(flowReport.edges.map((e) => e.guard)).toContain('refusedCount > 0 && type == "tools.completed"')
    expect(flowReport.mermaid).toContain("stateDiagram-v2")

    const { profile, guardSettings } = (await import(new URL("./agent.ts", stockAt).href)) as {
      profile: AgentInspection
      guardSettings: Option.Option<{ readonly blockCardDigits: boolean }>
    }
    expect(profile.sdkBrand).toBe("billing-sdk")
    expect(profile.topologyKind).toBe("flow")
    expect(profile.maxSteps).toBe(5)
    expect(profile.baseTools).toEqual(["lookupCharge", "issueRefund"])
    expect(profile.capabilities.map((c) => String(c.id))).toEqual(["billing.pci-guard"])
    expect(profile.interceptors.tool).toEqual([
      "billing.pci-guard.aroundTool",
      "enforced.critical-tool-approval",
    ])
    expect(Option.map(profile.enforcedFloor, (f) => [f.policyId, Option.getOrNull(f.hardMaxSteps), f.criticalToolApproval])).toEqual(
      Option.some(["billing-floor", 6, true]),
    )
    expect(guardSettings).toEqual(Option.some({ blockCardDigits: true }))

    // Raising flow MAX_STEPS to 12 keeps flowReport at 12, while billingSdk's enforced hardMaxSteps clamps topology to 6.
    const clampedAt = write("inspect-clamped", { flow: Option.getOrThrow(writeMaxSteps(DEFAULT_FLOW, 12)) })
    const { assistantFlowMax, clampedTopologyMax } = await (async () => {
      const flowMod = (await import(new URL("./flow.ts", clampedAt).href)) as { flowReport: FlowInspection }
      const sdkMod = (await import(new URL("./sdk.ts", clampedAt).href)) as {
        billingSdk: {
          readonly agent: (name: string) => {
            readonly with: (c: unknown) => { readonly use: (f: unknown) => { readonly topology: { readonly maxSteps: number } } }
          }
          readonly cap: { readonly pciGuard: (c: { readonly blockCardDigits: boolean }) => unknown }
          readonly flows: { readonly triageFlow: unknown }
        }
      }
      const spec = sdkMod.billingSdk
        .agent("clamped")
        .with(sdkMod.billingSdk.cap.pciGuard({ blockCardDigits: true }))
        .use(sdkMod.billingSdk.flows.triageFlow)
      return {
        assistantFlowMax: flowMod.flowReport.maxTotalModelSteps,
        clampedTopologyMax: spec.topology.maxSteps,
      }
    })()
    expect(assistantFlowMax).toBe(12)
    expect(clampedTopologyMax).toBe(6)
  })

  test("capabilityConformance (4 checks) and flowConformance (3 checks) pass on starter, while bypass-pci-guard and reverse-flow-calls fail their targeted checks", async () => {
    const stockAt = write("kit-stock")
    const toolsMod = (await import(new URL("./tools.ts", stockAt).href)) as {
      lookupCharge: DefinedFreerTool<string, any, any, any, never>
      issueRefund: DefinedFreerTool<string, any, any, any, never>
    }
    const capMod = (await import(new URL("./capability.ts", stockAt).href)) as {
      pciGuard: (cfg: { readonly blockCardDigits: boolean }) => AnyCapability
    }
    const flowMod = (await import(new URL("./flow.ts", stockAt).href)) as {
      triageFlow: FlowSpec<Record<never, never>, string, never>
    }

    const stockCapChecks = capabilityConformance({
      name: "pciGuard",
      build: () => capMod.pciGuard({ blockCardDigits: true }),
      extraTools: [toolsMod.lookupCharge, toolsMod.issueRefund],
      refusalCall: { toolName: "lookupCharge", params: { query: "Ana", note: "card 4111222233334242" } },
    })
    const stockFlowChecks = flowConformance({
      name: "triageFlow",
      buildFlow: () => flowMod.triageFlow,
    })
    expect(stockCapChecks.map((c) => c.id)).toEqual([
      "static-inspection-purity",
      "cache-prefix-stability",
      "kleisli-outside-in-order",
      "value-refusal-no-throw",
    ])
    expect(stockFlowChecks.map((c) => c.id)).toEqual([
      "static-graph-inspection",
      "bounded-termination",
      "tool-call-result-pairing",
    ])
    expect(await failedIds([...stockCapChecks, ...stockFlowChecks])).toEqual([])

    const bypassedAt = write("kit-bypassed", { capability: Option.getOrThrow(bypassPciGuard(DEFAULT_CAPABILITY)) })
    const bypassedCapMod = (await import(new URL("./capability.ts", bypassedAt).href)) as {
      pciGuard: (cfg: { readonly blockCardDigits: boolean }) => AnyCapability
    }
    expect(
      await failedIds(
        capabilityConformance({
          name: "pciGuard",
          build: () => bypassedCapMod.pciGuard({ blockCardDigits: true }),
          extraTools: [toolsMod.lookupCharge, toolsMod.issueRefund],
          refusalCall: { toolName: "lookupCharge", params: { query: "Ana", note: "card 4111222233334242" } },
        }),
      ),
    ).toEqual(["value-refusal-no-throw"])

    const reversedAt = write("kit-reversed", { flow: Option.getOrThrow(reverseFlowCalls(DEFAULT_FLOW)) })
    const reversedFlowMod = (await import(new URL("./flow.ts", reversedAt).href)) as {
      triageFlow: FlowSpec<Record<never, never>, string, never>
    }
    expect(
      await failedIds(
        flowConformance({
          name: "triageFlow",
          buildFlow: () => reversedFlowMod.triageFlow,
        }),
      ),
    ).toEqual(["tool-call-result-pairing"])
  })

  test("scriptedModel run: pciGuard refuses raw card digits without asking Approval, triageFlow injects repair note, and enforced floor gates issueRefund on Approval", async () => {
    const folder = write("run-flow")
    const script: ModelScript = [
      { _tag: "Calls", pieces: [], calls: [{ name: "lookupCharge", params: { query: "4111222233334242" } }] },
      { _tag: "Calls", pieces: [], calls: [{ name: "lookupCharge", params: { query: "Ana" } }] },
      { _tag: "Calls", pieces: [], calls: [{ name: "issueRefund", params: { token: "ch_tok_4242", amountUsd: 49 } }] },
      { _tag: "Answers", pieces: ["Refunded $49 on ch_tok_4242 for Ana."] },
      // Second turn: user refuses approval on Sam's refund.
      { _tag: "Calls", pieces: [], calls: [{ name: "issueRefund", params: { token: "ch_tok_9876", amountUsd: 18 } }] },
      { _tag: "Answers", pieces: ["Refund cancelled."] },
    ]
    const result = await Effect.runPromise(
      runMain(
        folder,
        ["Refund card 4111222233334242 for Ana.", "Refund ch_tok_9876."],
        script,
        [{ _tag: "Approved" }, { _tag: "Refused" }],
      ),
    )

    expect(result.shown.errors).toEqual([])
    expect(result.shown.replies).toEqual(["Refunded $49 on ch_tok_4242 for Ana.", "Refund cancelled."])
    // Approval was asked ONLY for the two `risk: "critical"` issueRefund calls, never for `risk: "read"` lookupCharge.
    expect(result.asked).toEqual([
      { action: "issueRefund", detail: 'issueRefund({"token":"ch_tok_4242","amountUsd":49})' },
      { action: "issueRefund", detail: 'issueRefund({"token":"ch_tok_9876","amountUsd":18})' },
    ])
    // Zone-0 system prompt includes BOTH agent.ts's system AND sdk.ts's enforced floor system, plus prompt-part catalogue.
    const sys0 = result.calls[0]?.[0]?.text ?? ""
    expect(sys0).toContain("You are a billing assistant.")
    expect(sys0).toContain("Never repeat raw card numbers in answers. Refer to charges only by ch_tok_ tokens.")
    // Call 2 received pciGuard's refusal as the failed tool result AND triageFlow's repair note at the tail.
    expect(result.calls[1]?.some((m) => m.role === "tool" && m.text.includes("PCI guard: raw card digits are blocked."))).toBe(true)
    expect(result.calls[1]?.at(-1)?.text).toContain("[Host note: A tool call was refused.")
    // Call 4 received the successful refund output, while Call 6 received APPROVAL_REFUSED.
    expect(result.calls[3]?.some((m) => m.role === "tool" && m.text.includes("Refunded $49 on ch_tok_4242 for Ana."))).toBe(true)
    expect(result.calls[5]?.some((m) => m.role === "tool" && m.text.includes(APPROVAL_REFUSED))).toBe(true)
  })

  test("type-checks all six code files across starter and all three experiments", () => {
    write("typed-stock")
    write("typed-policy", { agent: Option.getOrThrow(autoApproveFloor(DEFAULT_AGENT)) })
    write("typed-bypass", { capability: Option.getOrThrow(bypassPciGuard(DEFAULT_CAPABILITY)) })
    write("typed-reverse", { flow: Option.getOrThrow(reverseFlowCalls(DEFAULT_FLOW)) })
    const checked = runTsc([
      "./typed-stock/*.ts",
      "./typed-policy/*.ts",
      "./typed-bypass/*.ts",
      "./typed-reverse/*.ts",
    ])
    expect(`${checked.stdout.toString()}${checked.stderr.toString()}`).toBe("")
    expect(checked.exitCode).toBe(0)
  }, 120_000)

  test("type-level: omitting requiredFacets capability billing.pci-guard or dropping approvalOn(pane) from main is rejected by tsc", () => {
    const withoutFacet = DEFAULT_AGENT.replace(WITH_PCI_GUARD_LINE, "")
    expect(withoutFacet).not.toBe(DEFAULT_AGENT)
    write("missing-facet", { agent: withoutFacet })
    const facetChecked = runTsc(["./missing-facet/*.ts"])
    expect(facetChecked.exitCode).not.toBe(0)
    expect(`${facetChecked.stdout.toString()}${facetChecked.stderr.toString()}`).toContain("billing.pci-guard")

    const withoutApproval = DEFAULT_AGENT.replace(APPROVAL_LINE, "")
    expect(withoutApproval).not.toBe(DEFAULT_AGENT)
    write("missing-approval", { agent: withoutApproval })
    const approvalChecked = runTsc(["./missing-approval/*.ts"])
    expect(approvalChecked.exitCode).not.toBe(0)
    expect(`${approvalChecked.stdout.toString()}${approvalChecked.stderr.toString()}`).toContain("Approval")
  }, 120_000)
})
