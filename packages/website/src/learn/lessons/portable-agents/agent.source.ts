// The one source of truth for lesson 21's agent.ts: derived from the base
// program by moving Tier 1 (`assistant`) into `definition.ts` and Tier 3
// (`backendLive`) into `engine.ts`, while Tier 2 (`interpretAgent`) folds
// `assistant` over whichever `StepBackend` layer `main` provides.
import { BASE_AGENT, IMPORTS as BASE_IMPORTS, replaced, typedModule } from "../base/agent.source.ts"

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
    'import { inProcessJournal, interpretAgent, sessions } from "@xandreed/sdk"',
  ],
  [
    'import { tools } from "./tools.ts"',
    'import { assistant } from "./definition.ts"\nimport { backendLive } from "./engine.ts"\nimport { baseLive, skillSet, unitsLive } from "./skills.ts"',
  ],
]

const BASE_SPEC_SECTION = `// The system text: code, sent first in every prompt, never stored.
const system =
  "You are a helpful assistant. Use a tool when it helps, then answer in one short sentence."

// How many times one turn may call the model before it gives up.
const MAX_STEPS = 5

// The agent: its tools, its prompt, a hook for each tool call, and the loop of one turn.
const assistant = agent("assistant")
  .init({ tools, prompts: { system } })
  .on("ToolStarted", ({ step, toolName }) =>
    Effect.flatMap(Chat, (chat) => chat.status(\`step \${step}: \${toolName}\`)),
  )
  .loop(reactLoop({ maxSteps: MAX_STEPS }))`

const PORTABLE_SPEC_COMMENT = `// Tier 1 lives in definition.ts (assistant) and Tier 3 in engine.ts (backendLive).
// Tier 2 (interpretAgent) folds the same agent specification over whichever backend main provides.`

const BASE_RETURN_LINE =
  "    return result.outcome === \"step-cap\" ? `I stopped after ${MAX_STEPS} steps.` : result.text"

const PORTABLE_RETURN_LINE = "    return result.text"

const BACKEND_LINE =
  "  Effect.provide(nativeStepBackend), // runs each step of the agent on the kernel below\n"

const PORTABLE_LAYERS = `  Effect.provide(backendLive), // Tier 3 step backend: swap engine.ts without changing definition.ts
  Effect.provide(baseLive), // what each tool of tools.ts does when it is called
  Effect.provide(unitsLive), // what the units skill's tool does, loaded or not
  Effect.provide(skillSet.handlers), // what loadSkill does: it answers a skill's instructions
`

/** What this lesson replaces in the base's program, as `[from, to]`. */
export const REPLACED: ReadonlyArray<readonly [string, string]> = [
  [BASE_SPEC_SECTION, PORTABLE_SPEC_COMMENT],
  [BASE_RETURN_LINE, PORTABLE_RETURN_LINE],
  [BACKEND_LINE, PORTABLE_LAYERS],
]

/** Read-only: what the program imports. */
export const IMPORTS = replaced(BASE_IMPORTS, REPLACED_IMPORTS)

/** What the learner edits: the turn over interpretAgent and main's layer composition. */
export const DEFAULT_AGENT = replaced(BASE_AGENT, REPLACED)

/** Everything before the editable program. */
export const HEADER = `${IMPORTS}\n\n`

/** The whole file as the learner reads it. */
export const documentOf = (agent: string): string => `${HEADER}${agent}\n`

/** The same file as a module a test can compile and run. */
export const moduleOf = (agent: string): string => typedModule(IMPORTS, agent)
