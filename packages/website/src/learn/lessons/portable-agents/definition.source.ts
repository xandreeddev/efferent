// Lesson 21's definition.ts: purely what the agent has (name + progressive
// skill set from skills.ts), kept apart from both the prompt and the loop
// module that runs its turns (ADR 0053).

/** Read-only: what the definition imports. */
export const DEFINITION_IMPORTS = `import { defineAgent } from "@xandreed/sdk"
import { skillSet } from "./skills.ts"`

/** Everything before the editable part. */
export const DEFINITION_HEADER = `${DEFINITION_IMPORTS}\n\n`

/** What the learner edits: the pure capability definition. */
export const DEFAULT_DEFINITION = `// What the agent has: its name, and its progressive skills and tools.
// Pure capability data: no prompt text and no loop limits live here.
export const assistant = defineAgent({
  name: "assistant",
  skills: skillSet,
})`

/** The whole file as the learner reads it. */
export const definitionDocumentOf = (definition: string): string => `${DEFINITION_HEADER}${definition}\n`

/** The same file as a module a test can compile: nothing in it needs a type. */
export const definitionModuleOf = (definition: string): string => `${DEFINITION_HEADER}${definition}\n`

/** The editable part as the page runs it: statements, without `export`. */
export const definitionBodyOf = (definition: string): string => definition.replace(/^export /gm, "")
