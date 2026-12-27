// Lesson 22, "Capabilities, staged flows, and your own SDK": packaging
// shareable guardrails and progressive prompt parts with `defineCapability`
// (`capability.ts`), modelling a repair-and-deliver turn as an exhaustive
// staged `flow.loop` with `P.*` guards (`flow.ts`), minting a governed catalog
// with `createAgentSdk` (`sdk.ts`: `requiredFacets` + `enforced` floor over
// `risk: "critical"` tools from `tools.ts`), building `assistant` in `agent.ts`
// with `.with(...)`, and checking `pciGuard` and `triageFlow` with
// `capabilityConformance` and `flowConformance`.
import { Effect, Layer, Option, Predicate, Result, Schema, Stream } from "effect"
import { CONVERSATION_VOCABULARY, Core, messageOf, readJournal, turnStartedEvent, vocabularyOf } from "@xandreed/core"
import {
  autoApprove,
  capabilityConformance,
  createAgentSdk,
  defineCapability,
  definePromptPart,
  defineTool,
  facetOf,
  flow,
  flowConformance,
  inspectAgent,
  inspectFlow,
  interpretAgent,
  Memory,
  nativeStepBackend,
  P,
  paired,
  promptMessage,
  promptParts,
} from "@xandreed/sdk"
import type { AnyCapability, DefinedFreerTool, FlowSpec } from "@xandreed/sdk"
import { named, programOf, run, runStatements } from "../../evaluate.ts"
import type { Lesson, LessonControl, LessonKit, PageParts, Sources } from "../../lesson.ts"
import { Chat } from "../../page-chat.ts"
import { CHAT } from "../tools/chat.source.ts"
import { DEFAULT_MEMORY, MEMORY_INTRO, memoryDocumentOf } from "../tools/memory.source.ts"
import { agentBodyOf, DEFAULT_AGENT, documentOf, HEADER, IMPORTS } from "./agent.source.ts"
import {
  CAPABILITY_HEADER,
  CAPABILITY_IMPORTS,
  capabilityBodyOf,
  capabilityDocumentOf,
  DEFAULT_CAPABILITY,
} from "./capability.source.ts"
import {
  autoApproveFloor,
  bypassPciGuard,
  readMaxSteps,
  readSystem,
  reverseFlowCalls,
  writeMaxSteps,
  writeSystem,
} from "./config-edit.ts"
import { DEFAULT_FLOW, FLOW_HEADER, FLOW_IMPORTS, flowBodyOf, flowDocumentOf } from "./flow.source.ts"
import { DEFAULT_SDK, SDK_HEADER, SDK_IMPORTS, sdkBodyOf, sdkDocumentOf } from "./sdk.source.ts"
import { DEFAULT_TOOLS, TOOLS_HEADER, TOOLS_IMPORTS, toolsBodyOf, toolsDocumentOf } from "./tools.source.ts"

const memoryNames = {
  Effect,
  Layer,
  Option,
  CONVERSATION_VOCABULARY,
  messageOf,
  vocabularyOf,
  readJournal,
  Memory,
  paired,
  promptMessage,
}
const toolsNames = { Schema, defineTool }
const capabilityNames = { Schema, defineCapability, definePromptPart, promptParts }
const flowNames = { flow, inspectFlow, P }
const sdkNames = (pciGuard: unknown, triageFlow: unknown, lookupCharge: unknown, issueRefund: unknown) => ({
  createAgentSdk,
  pciGuard,
  triageFlow,
  lookupCharge,
  issueRefund,
})

const isDefinedTool = (
  value: unknown,
): value is DefinedFreerTool<string, Schema.Top, Schema.Top, Schema.Top, never> =>
  Predicate.isTagged(value, "DefinedFreerTool") && typeof named(value, "name") === "string"

const isAnyCapability = (value: unknown): value is AnyCapability =>
  Predicate.isTagged(value, "Capability") &&
  typeof named(value, "id") === "string" &&
  typeof named(value, "instantiateInterceptors") === "function"

const isCapabilityFactory = (
  value: unknown,
): value is (config: { readonly blockCardDigits: boolean }) => unknown =>
  typeof value === "function" &&
  typeof named(value, "id") === "string" &&
  typeof named(value, "decode") === "function"

const isFlowSpec = (value: unknown): value is FlowSpec<Record<never, never>, unknown, never> =>
  Predicate.isTagged(value, "FlowSpec") &&
  typeof named(value, "toTopology") === "function" &&
  typeof named(value, "inspect") === "function"

const isEnterpriseSdk = (value: unknown): boolean =>
  Predicate.isObject(value) &&
  typeof named(value, "namespace") === "string" &&
  typeof named(value, "agent") === "function" &&
  typeof named(value, "bindIr") === "function"

export const BAD_BILLING_TOOLS =
  "tools.ts did not run: lookupCharge and issueRefund must both be tools made with defineTool."
export const BAD_CAPABILITY =
  'capability.ts did not run: pciGuard is not a capability definition. It should be defineCapability({ id: "billing.pci-guard", … }).'
export const BAD_FLOW =
  'flow.ts did not run: triageFlow is not a flow specification. It should be flow.loop("billing-triage", …).'
export const BAD_SDK =
  'sdk.ts did not run: billingSdk is not an agent SDK. It should be createAgentSdk({ namespace: "billing-sdk", … }).'

interface CatalogParts {
  readonly lookupCharge: DefinedFreerTool<string, Schema.Top, Schema.Top, Schema.Top, never>
  readonly issueRefund: DefinedFreerTool<string, Schema.Top, Schema.Top, Schema.Top, never>
  readonly pciGuard: (config: { readonly blockCardDigits: boolean }) => unknown
  readonly buildGuard: () => AnyCapability
  readonly triageFlow: FlowSpec<Record<never, never>, unknown, never>
}

const evaluateCatalogParts = (sources: Sources): Result.Result<CatalogParts, string> =>
  Result.flatMap(
    runStatements("tools.ts did not run: ", toolsBodyOf(sources.tools ?? ""), "{ lookupCharge, issueRefund }", toolsNames),
    (evaluatedTools) => {
      const lookupCharge = named(evaluatedTools, "lookupCharge")
      const issueRefund = named(evaluatedTools, "issueRefund")
      if (!isDefinedTool(lookupCharge) || !isDefinedTool(issueRefund)) {
        return Result.fail(BAD_BILLING_TOOLS)
      }
      return Result.flatMap(
        runStatements("capability.ts did not run: ", capabilityBodyOf(sources.capability ?? ""), "pciGuard", capabilityNames),
        (pciGuard) => {
          if (!isCapabilityFactory(pciGuard)) {
            return Result.fail(BAD_CAPABILITY)
          }
          const builtSample = Result.try({
            try: () => pciGuard({ blockCardDigits: true }),
            catch: (err) => `capability.ts did not run: ${err instanceof Error ? err.message : String(err)}`,
          })
          if (Result.isFailure(builtSample)) return Result.fail(builtSample.failure)
          const sample = builtSample.success
          if (!isAnyCapability(sample)) {
            return Result.fail(BAD_CAPABILITY)
          }
          const buildGuard = (): AnyCapability => {
            const instance = pciGuard({ blockCardDigits: true })
            return isAnyCapability(instance) ? instance : sample
          }
          return Result.flatMap(
            runStatements("flow.ts did not run: ", flowBodyOf(sources.flow ?? ""), "triageFlow", flowNames),
            (triageFlow) => {
              if (!isFlowSpec(triageFlow)) {
                return Result.fail(BAD_FLOW)
              }
              return Result.succeed({ lookupCharge, issueRefund, pciGuard, buildGuard, triageFlow })
            },
          )
        },
      )
    },
  )

export const evaluateLesson = (sources: Sources, parts: PageParts): Result.Result<Effect.Effect<unknown, unknown>, string> =>
  Result.flatMap(run("memory.ts did not run: ", sources.memory ?? "", memoryNames), (memory) => {
    if (!Layer.isLayer(memory)) {
      return Result.fail("memory.ts did not run: flatMemory is not a layer. It should be Layer.succeed(Memory, …).")
    }
    return Result.flatMap(
      evaluateCatalogParts(sources),
      ({ lookupCharge, issueRefund, pciGuard, triageFlow }) =>
        Result.flatMap(
          runStatements(
            "sdk.ts did not run: ",
            sdkBodyOf(sources.sdk ?? ""),
            "billingSdk",
            sdkNames(pciGuard, triageFlow, lookupCharge, issueRefund),
          ),
          (billingSdk) => {
            if (!isEnterpriseSdk(billingSdk)) {
              return Result.fail(BAD_SDK)
            }
            const agentNames = {
              Effect,
              Stream,
              Core,
              turnStartedEvent,
              autoApprove,
              facetOf,
              inspectAgent,
              interpretAgent,
              nativeStepBackend,
              Chat,
              kernel: parts.kernel,
              inProcessJournal: parts.inProcessJournal,
              sessions: parts.sessions,
              chatOn: parts.chatOn,
              approvalOn: parts.approvalOn,
              flatMemory: parts.watchMemory(memory),
              billingSdk,
              pane: parts.pane,
              model: parts.model,
            }
            return Result.flatMap(
              runStatements("agent.ts did not run: ", agentBodyOf(sources.agent ?? ""), "main", agentNames),
              programOf,
            )
          },
        ),
    )
  })

/** Runs all four `capabilityConformance` checks on `pciGuard` and all three `flowConformance` checks on `triageFlow`. */
const sdkKit: LessonKit["checks"] = (sources) =>
  Result.map(evaluateCatalogParts(sources), ({ lookupCharge, issueRefund, buildGuard, triageFlow }) => [
    ...capabilityConformance({
      name: "pciGuard",
      build: buildGuard,
      extraTools: [lookupCharge, issueRefund],
      refusalCall: {
        toolName: "lookupCharge",
        params: { query: "Ana", note: "card 4111222233334242" },
      },
    }),
    ...flowConformance({
      name: "triageFlow",
      buildFlow: () => triageFlow,
    }),
  ])

const control = (file: string, read: LessonControl["read"], write: LessonControl["write"]): LessonControl => ({
  file,
  read,
  write,
})

const THREE = ["Look up Ana's charge.", "Look up Sam's charge.", "Look up ch_tok_4242."]

export const enterpriseSdk: Lesson = {
  slug: "enterprise-sdk",
  files: [
    {
      id: "capability",
      label: "capability.ts",
      defaultText: DEFAULT_CAPABILITY,
      documentOf: capabilityDocumentOf,
      editableFrom: CAPABILITY_HEADER.length,
      formatPrefix: "",
      sections: [{ id: "imports", label: "imports", range: () => ({ from: 0, to: CAPABILITY_IMPORTS.length }) }],
      folded: [],
      readOnly: false,
    },
    {
      id: "flow",
      label: "flow.ts",
      defaultText: DEFAULT_FLOW,
      documentOf: flowDocumentOf,
      editableFrom: FLOW_HEADER.length,
      formatPrefix: "",
      sections: [{ id: "imports", label: "imports", range: () => ({ from: 0, to: FLOW_IMPORTS.length }) }],
      folded: [],
      readOnly: false,
    },
    {
      id: "sdk",
      label: "sdk.ts",
      defaultText: DEFAULT_SDK,
      documentOf: sdkDocumentOf,
      editableFrom: SDK_HEADER.length,
      formatPrefix: "",
      sections: [{ id: "imports", label: "imports", range: () => ({ from: 0, to: SDK_IMPORTS.length }) }],
      folded: [],
      readOnly: false,
    },
    {
      id: "agent",
      label: "agent.ts",
      defaultText: DEFAULT_AGENT,
      documentOf,
      editableFrom: HEADER.length,
      formatPrefix: "",
      sections: [{ id: "imports", label: "imports", range: () => ({ from: 0, to: IMPORTS.length }) }],
      folded: ["imports"],
      readOnly: false,
    },
    {
      id: "tools",
      label: "tools.ts",
      defaultText: DEFAULT_TOOLS,
      documentOf: toolsDocumentOf,
      editableFrom: TOOLS_HEADER.length,
      formatPrefix: "",
      sections: [{ id: "imports", label: "imports", range: () => ({ from: 0, to: TOOLS_IMPORTS.length }) }],
      folded: ["imports"],
      readOnly: false,
    },
    {
      id: "memory",
      label: "memory.ts",
      defaultText: DEFAULT_MEMORY,
      documentOf: memoryDocumentOf,
      editableFrom: MEMORY_INTRO.length,
      formatPrefix: "const flatMemory = ",
      sections: [],
      folded: [],
      readOnly: false,
    },
    {
      id: "chat",
      label: "chat.ts",
      defaultText: "",
      documentOf: () => CHAT,
      editableFrom: 0,
      formatPrefix: "",
      sections: [],
      folded: [],
      readOnly: true,
    },
  ],
  mainFile: "capability",
  chips: [
    "Look up Ana's charge.",
    "Refund card 4111222233334242 for Ana.",
    "Refund ch_tok_9876.",
    "Look up Sam's charge.",
  ],
  three: THREE,
  fill: THREE,
  controls: {
    maxSteps: control("flow", readMaxSteps, (source, value) => writeMaxSteps(source, Number(value))),
    system: control("agent", readSystem, (source, value) => writeSystem(source, String(value))),
  },
  experiments: {
    "auto-approve-floor": { file: "agent", apply: autoApproveFloor },
    "bypass-pci-guard": { file: "capability", apply: bypassPciGuard },
    "reverse-flow-calls": { file: "flow", apply: reverseFlowCalls },
  },
  evaluate: evaluateLesson,
  kits: { sdk: { checks: sdkKit } },
}
