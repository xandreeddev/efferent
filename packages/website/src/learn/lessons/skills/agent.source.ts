// The one source of truth for lesson 10's agent.ts: the base program (lesson
// 2's, on reactLoop and interpretAgent) with two changes. `.init` takes
// `skills: skillSet` instead of `tools`: `interpretAgent` appends
// `skillSet.catalogue` to `system` in every prompt and asks
// `skillSet.offered(records)` at each step of `reactLoop`. And `main` provides
// the three handler layers (`baseLive`, `unitsLive`, `skillSet.handlers`).
// The page shows IMPORTS (read-only, folded) above the code the learner edits;
// program.test.ts compiles and runs this exact text.
import { BASE_AGENT, IMPORTS as BASE_IMPORTS, replaced, typedModule } from "../base/agent.source.ts"

/**
 * What this lesson replaces in the base's imports, as `[from, to]`. The program no longer names `tools`: what it
 * offers comes from `skillSet`. It names `units` and `haiku` in no line as it starts: the `always-on` experiment
 * does, and an experiment edits only the code under the imports.
 */
export const REPLACED_IMPORTS: ReadonlyArray<readonly [string, string]> = [
  [
    'import { tools } from "./tools.ts"',
    'import { baseLive, haiku, skillSet, units, unitsLive } from "./skills.ts"',
  ],
]

/** The base's `.init` line over `tools`. */
const BASE_INIT = "  .init({ tools, prompts: { system } })\n"

/** This lesson's `.init` line over `skillSet`. */
export const INIT_SKILLS = `  // skills: skillSet adds skillSet.catalogue to system, and offers each skill's tools once loaded.
  .init({ skills: skillSet, prompts: { system } })
`

const BACKEND_LINE = "  Effect.provide(nativeStepBackend), // runs each step of the agent on the kernel below\n"

/** main's line for tools.ts's base handlers. */
export const BASE_LIVE_LINE = "  Effect.provide(baseLive), // what each tool of tools.ts does when it is called\n"

/** main's line for the units skill's handlers. */
export const UNITS_LINE = "  Effect.provide(unitsLive), // what the units skill's tool does, loaded or not\n"

/** main's line for `loadSkill`'s handler. */
export const LOADER_LINE = "  Effect.provide(skillSet.handlers), // what loadSkill does: it answers a skill's instructions\n"

/** What this lesson replaces in the base's program, as `[from, to]`: `.init` over `skillSet`, and the three handler layers in `main`. */
export const REPLACED: ReadonlyArray<readonly [string, string]> = [
  [BASE_INIT, INIT_SKILLS],
  [BACKEND_LINE, `${BACKEND_LINE}${BASE_LIVE_LINE}${UNITS_LINE}${LOADER_LINE}`],
]

/** Read-only: what the program imports. */
export const IMPORTS = replaced(BASE_IMPORTS, REPLACED_IMPORTS)

/** What the learner edits: the base program, initialized with `skillSet`. */
export const DEFAULT_AGENT = replaced(BASE_AGENT, REPLACED)

/** Everything before the editable program. */
export const HEADER = `${IMPORTS}\n\n`

/** The whole file as the learner reads it. */
export const documentOf = (agent: string): string => `${HEADER}${agent}\n`

/**
 * The same file as a module a test can compile and run, as the base's: `run` states that its program needs nothing
 * more, so a program that leaves out a skill's handlers, or `loadSkill`'s, does not compile.
 */
export const moduleOf = (agent: string): string => typedModule(IMPORTS, agent)
