// The one source of truth for lesson 22's agent.ts: derived from the base
// program by building `assistant` through `billingSdk.agent("assistant")`
// (`sdk.ts`), attaching the required `pciGuard` capability with `.with(...)`,
// sealing with `billingSdk.flows.triageFlow`, and providing `approvalOn(pane)`
// for the SDK's enforced critical-tool approval floor.
import { BASE_AGENT, IMPORTS as BASE_IMPORTS, replaced } from "../base/agent.source.ts"

/** What this lesson replaces in the base's imports, as `[from, to]`. */
export const REPLACED_IMPORTS: ReadonlyArray<readonly [string, string]> = [
  [
    `import {
  agent,
  inProcessJournal,
  interpretAgent,
  nativeStepBackend,
  reactLoop,
  sessions,
} from "@xandreed/sdk"`,
    `import {
  autoApprove,
  facetOf,
  inProcessJournal,
  inspectAgent,
  interpretAgent,
  nativeStepBackend,
  sessions,
} from "@xandreed/sdk"`,
  ],
  ['import { tools } from "./tools.ts"', 'import { billingSdk } from "./sdk.ts"'],
]

const BASE_SPEC_SECTION = `// The system text: code, sent first in every prompt, never stored.
const system =
  "You are a helpful assistant. Use a tool when it helps, then answer in one short sentence."

// How many times one turn may call the model before it gives up.
const MAX_STEPS = 5

// The agent: its tools, its prompt, a hook for each tool call, and the loop of one turn.
const assistant = agent("assistant")
  .system(system)
  .tools(tools)
  .on("ToolStarted", ({ step, toolName }) =>
    Effect.flatMap(Chat, (chat) => chat.status(\`step \${step}: \${toolName}\`)),
  )
  .use(reactLoop({ maxSteps: MAX_STEPS }))`

/** The line attaching the required `pciGuard` facet via `.with(...)`. */
export const WITH_PCI_GUARD_LINE = "  .with(billingSdk.cap.pciGuard({ blockCardDigits: true }))\n"

export const GOVERNED_SPEC_SECTION = `// The system text: code, sent first in every prompt, followed by sdk.ts's enforced floor text.
const system =
  "You are a billing assistant. Look up charges by customer name or ch_tok_ token, then answer in one short sentence."

// Build the agent from billingSdk: attach the required pciGuard capability and run on triageFlow.
const assistant = billingSdk
  .agent("assistant")
  .system(system)
  .tools([billingSdk.tools.lookupCharge, billingSdk.tools.issueRefund])
${WITH_PCI_GUARD_LINE}  .on("ToolStarted", ({ step, toolName }) =>
    Effect.flatMap(Chat, (chat) => chat.status(\`step \${step}: \${toolName}\`)),
  )
  .use(billingSdk.flows.triageFlow)

// Read the agent's capabilities, enforced floor and flow graph without calling a model.
export const profile = inspectAgent(assistant)
export const guardSettings = facetOf(assistant, billingSdk.cap.pciGuard)`

const BASE_RETURN_LINE =
  '    return result.outcome === "step-cap" ? `I stopped after ${MAX_STEPS} steps.` : result.text'

const FLOW_RETURN_LINE = "    return result.text"

const PAGE_COMMENT = "// `pane` and `model` come from the page: the chat on the right, and the model you picked.\n"

/** The comment line explaining `approvalOn` from the page. */
export const APPROVAL_COMMENT =
  "// So does `approvalOn`: who the enforced floor asks before a critical tool runs.\n"

const BACKEND_LINE = "  Effect.provide(nativeStepBackend), // runs each step of the agent on the kernel below\n"

/** main's line providing the page's approval layer for `criticalToolApproval: true`. */
export const APPROVAL_LINE =
  "  Effect.provide(approvalOn(pane)), // who the enforced floor asks for critical tools: you, in the chat\n"

/** What this lesson replaces in the base's program, as `[from, to]`. */
export const REPLACED: ReadonlyArray<readonly [string, string]> = [
  [BASE_SPEC_SECTION, GOVERNED_SPEC_SECTION],
  [BASE_RETURN_LINE, FLOW_RETURN_LINE],
  [PAGE_COMMENT, `${PAGE_COMMENT}${APPROVAL_COMMENT}`],
  [BACKEND_LINE, `${BACKEND_LINE}${APPROVAL_LINE}`],
]

/** Read-only: what the program imports. */
export const IMPORTS = replaced(BASE_IMPORTS, REPLACED_IMPORTS)

/** What the learner edits: the governed billing agent, turn runner and main layer stack. */
export const DEFAULT_AGENT = replaced(BASE_AGENT, REPLACED)

/** Everything before the editable program. */
export const HEADER = `${IMPORTS}\n\n`

/** The whole file as the learner reads it. */
export const documentOf = (agent: string): string => `${HEADER}${agent}\n`

/** The editable part as the page runs it: statements, without `export`. */
export const agentBodyOf = (agent: string): string => agent.replace(/^export /gm, "")

/** Where `main` starts in the program's text: exports above it stay at module top for tsc. */
export const RUN_IT = "// Run it: give the program the modules it asks for."

/**
 * The same file as a module a test can compile and run: `profile` and `guardSettings` stay exported at the top,
 * while `approvalOn`, `pane` and `model` are the parameters of `run`, which returns `main` as
 * `Effect.Effect<unknown, unknown>` so any missing service in `main` is rejected by `tsc`.
 */
export const moduleOf = (agent: string): string => {
  const at = agent.indexOf(RUN_IT)
  return `${IMPORTS.replace('import { Chat, chatOn } from "./chat.ts"', 'import { Chat, chatOn } from "./chat.ts"\nimport type { ChatPane } from "./chat.ts"')}
import type { Layer } from "effect"
import type { LanguageModel } from "effect/ai"
import type { Approval } from "@xandreed/sdk"

${agent.slice(0, at).replace("const turn = (message) =>", "const turn = (message: string) =>")}export const run = (
  approvalOn: (pane: ChatPane) => Layer.Layer<Approval>,
  pane: ChatPane,
  model: Layer.Layer<LanguageModel.LanguageModel>,
): Effect.Effect<unknown, unknown> => {
${agent.slice(at)}
  return main
}
`
}
