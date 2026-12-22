// Lesson 21's definition.ts: what the agent is, kept apart from the engine
// that runs its turns (ADR 0053). It holds the instructions, the progressive
// skill set from skills.ts (which carries Lesson 6's calculator and `show`
// table tool plus Lesson 10's `units` and `haiku` skills), the step bound,
// and the closing note sent when a turn reaches that bound.

/** Read-only: what the definition imports. */
export const DEFINITION_IMPORTS = `import { defineAgent } from "@xandreed/sdk"
import { skillSet } from "./skills.ts"`

/** Everything before the editable part. */
export const DEFINITION_HEADER = `${DEFINITION_IMPORTS}\n\n`

/** What the learner edits: the pure agent definition. */
export const DEFAULT_DEFINITION = `// What the agent is: its instructions, its skills and tools, and its step policy.
// Pure data: nothing here names the engine or loop that runs a turn.
const instructions =
  "You are a helpful assistant. Use a tool when it helps, then answer in one short sentence."

export const assistant = defineAgent({
  name: "assistant",
  instructions,
  skills: skillSet,
  maxSteps: 5,
  // Sent with tools off for one closing reply when a turn reaches maxSteps.
  stepCapNote: "Summarize what ran so far in one short sentence.",
})`

/** The whole file as the learner reads it. */
export const definitionDocumentOf = (definition: string): string => `${DEFINITION_HEADER}${definition}\n`

/** The same file as a module a test can compile: nothing in it needs a type. */
export const definitionModuleOf = (definition: string): string => `${DEFINITION_HEADER}${definition}\n`

/** The editable part as the page runs it: statements, without `export`. */
export const definitionBodyOf = (definition: string): string => definition.replace(/^export /gm, "")
