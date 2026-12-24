// The one source of truth for lesson 8's agent.ts: the base program (lesson
// 2's, on `reactLoop` and `interpretAgent`) with the kernel's `ReadResult`
// offered beside tools.ts's `lookup` (`toolkit: readTools`) and its handler
// provided in `main`, so the model can read on from the pointers memory.ts
// sends. The page shows IMPORTS (read-only, folded) above the code the learner
// edits; program.test.ts compiles and runs this exact text.
import { BASE_AGENT, IMPORTS as BASE_IMPORTS, replaced, typedModule } from "../base/agent.source.ts"

export const REPLACED_IMPORTS: ReadonlyArray<readonly [string, string]> = [
  ['import { Effect, Stream } from "effect"', 'import { Effect, Stream } from "effect"\nimport { Toolkit } from "effect/ai"'],
  [
    "  reactLoop,\n  sessions,\n} from \"@xandreed/sdk\"",
    "  reactLoop,\n  ReadResult,\n  readResult,\n  sessions,\n} from \"@xandreed/sdk\"",
  ],
]

const BASE_INIT = `// The agent: its tools, its prompt, a hook for each tool call, and the loop of one turn.
const assistant = agent("assistant")
  .init({ tools, prompts: { system } })`

export const WITH_READ_RESULT = `// ReadResult is the kernel's tool: it reads a part of a stored result, from the place a pointer
// names. A program whose memory sends pointers offers it beside its own tools.
const readTools = Toolkit.make(ReadResult)

// The agent: its tools, its prompt, a hook for each tool call, and the loop of one turn.
const assistant = agent("assistant")
  .init({ tools, toolkit: readTools, prompts: { system } })`

const FLAT_LINE = "  Effect.provide(flatMemory), // what of the journal the model sees\n"
export const READ_RESULT_LINE = "  Effect.provide(readTools.toLayer({ readResult })), // reads a stored result from the open turn's journal\n"
const OUR_LINE = "  Effect.provide(flatMemory), // what of the journal the model sees: a long result as a pointer\n"

/** What this lesson replaces in the base's program, as `[from, to]`. program.test.ts fails when the base no longer holds one. */
export const REPLACED: ReadonlyArray<readonly [string, string]> = [
  [BASE_INIT, WITH_READ_RESULT],
  [FLAT_LINE, `${READ_RESULT_LINE}${OUR_LINE}`],
]

/** Read-only: what the program imports. */
export const IMPORTS = replaced(BASE_IMPORTS, REPLACED_IMPORTS)

/** What the learner edits: the base program, over this lesson's memory and tools. */
export const DEFAULT_AGENT = replaced(BASE_AGENT, REPLACED)

/** Everything before the editable program. */
export const HEADER = `${IMPORTS}\n\n`

/** The whole file as the learner reads it. */
export const documentOf = (agent: string): string => `${HEADER}${agent}\n`

/** The same file as a module a test can compile and run, as the base's. */
export const moduleOf = (agent: string): string => typedModule(IMPORTS, agent)
