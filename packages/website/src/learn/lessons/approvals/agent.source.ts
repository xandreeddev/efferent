// The one source of truth for lesson 9's agent.ts: the base program (lesson
// 2's, on the SDK's reactLoop) with one line more in main. A tool of tools.ts
// asks before it acts, and the program that runs the agent is the one that
// needs somebody to ask: main provides the page's approval, `approvalOn(pane)`.
// Nothing in the agent's definition changes. The page shows IMPORTS (read-only,
// folded) above the code the learner edits; program.test.ts compiles and runs
// this exact text.
import { BASE_AGENT, IMPORTS as BASE_IMPORTS, replaced, typedModule } from "../base/agent.source.ts"

/**
 * What this lesson replaces in the base's imports, as `[from, to]`. The program as it starts does not use
 * `autoApprove`: the `auto-approve` experiment does (a policy before the person), and an experiment edits only the
 * code under the imports.
 */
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
  agent,
  autoApprove,
  inProcessJournal,
  interpretAgent,
  nativeStepBackend,
  reactLoop,
  sessions,
} from "@xandreed/sdk"`,
  ],
]

const PAGE_COMMENT = "// `pane` and `model` come from the page: the chat on the right, and the model you picked.\n"

/** The line this lesson adds under the base's comment on what the page gives. */
export const APPROVAL_COMMENT = "// So does `approvalOn`: who a tool asks is the host's part, and here the host is this page.\n"

const BACKEND_LINE = "  Effect.provide(nativeStepBackend), // runs each step of the agent on the kernel below\n"

/** The line this lesson adds to main: the page's approval, given to the program that calls the tools. */
export const APPROVAL_LINE = "  Effect.provide(approvalOn(pane)), // who a tool asks before it acts: you, in the chat\n"

/** What this lesson replaces in the base's program, as `[from, to]`: one comment line more, and one module more. */
export const REPLACED: ReadonlyArray<readonly [string, string]> = [
  [PAGE_COMMENT, `${PAGE_COMMENT}${APPROVAL_COMMENT}`],
  [BACKEND_LINE, `${BACKEND_LINE}${APPROVAL_LINE}`],
]

/** Read-only: what the program imports. */
export const IMPORTS = replaced(BASE_IMPORTS, REPLACED_IMPORTS)

/** What the learner edits: the base program, given somebody to ask. */
export const DEFAULT_AGENT = replaced(BASE_AGENT, REPLACED)

/** Everything before the editable program. */
export const HEADER = `${IMPORTS}\n\n`

/** The whole file as the learner reads it. */
export const documentOf = (agent: string): string => `${HEADER}${agent}\n`

/**
 * The same file as a module a test can compile and run, as the base's. `approvalOn` is a parameter of `run` there,
 * as `pane` and `model` are: a test hands it a host of its own, typed as the contract is. `run` still states that
 * its program needs nothing more, so a program that provides no `Approval` does not compile.
 */
export const moduleOf = (agent: string): string =>
  typedModule(IMPORTS, agent)
    .replace('import type { Layer } from "effect"', 'import type { Layer } from "effect"\nimport type { Approval } from "@xandreed/sdk"')
    .replace("export const run = (pane: ChatPane,", "export const run = (approvalOn: (pane: ChatPane) => Layer.Layer<Approval>, pane: ChatPane,")
