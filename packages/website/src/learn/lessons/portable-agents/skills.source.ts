// Lesson 21's skills.ts: lesson 10's two skills (`units` and `haiku`) bundled
// with lesson 6's four tools via zero-layer `defineFreerSkill` and
// `freerSkills(tools, units, haiku)`. Every tool's generator runs directly
// inside Tier 2 (`interpretAgent`), so `main` provides no extra handler layers.

/** Read-only: what the skills import. */
export const SKILLS_IMPORTS = `import { Schema } from "effect"
import { defineFreerSkill, defineTool, freerSkills } from "@xandreed/sdk"
import { tools } from "./tools.ts"`

/** Everything before the editable part. */
export const SKILLS_HEADER = `${SKILLS_IMPORTS}\n\n`

/** What the learner edits: the two skills and the zero-layer skill set. */
export const DEFAULT_SKILLS = `const convert = defineTool("convert", {
  description: "Convert a length from one unit to another.",
  parameters: Schema.Struct({
    value: Schema.Number,
    from: Schema.Literals(["km", "mi"]),
    to: Schema.Literals(["km", "mi"]),
  }),
  success: Schema.Number,
  execute: function* ({ value, from, to }) {
    return from === to ? value : from === "km" ? value / 1.609344 : value * 1.609344
  },
})

export const units = defineFreerSkill({
  id: "units",
  summary: "Convert a length between kilometres and miles.",
  instructions: [
    "Convert with the convert tool, never in your head.",
    "Give it the number as it was written, and each unit as km or mi.",
    "Answer with the number and its unit, to one decimal.",
  ].join("\\n"),
  tools: [convert],
})

export const haiku = defineFreerSkill({
  id: "haiku",
  summary: "Answer in a haiku.",
  instructions: [
    "Answer in a haiku: three lines of five, seven and five syllables.",
    "Write about what the message names. Add no title and no comment.",
  ].join("\\n"),
})

// Zero-layer skill set: tools, unlocked skill tools and loadSkill all run directly in interpretAgent.
export const skillSet = freerSkills(tools, units, haiku)`

/** The whole file as the learner reads it. */
export const skillsDocumentOf = (skills: string): string => `${SKILLS_HEADER}${skills}\n`

/** The same file as a module a test can compile: nothing in it needs a type. */
export const skillsModuleOf = (skills: string): string => `${SKILLS_HEADER}${skills}\n`

/** The editable part as the page runs it: statements, without `export`. */
export const skillsBodyOf = (skills: string): string => skills.replace(/^export /gm, "")
