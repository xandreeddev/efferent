// Lesson 2's tools.ts: the tools, declared with `defineTool`, and what each
// does when it is called. The learner edits all of it; the page runs it as
// written, and program.test.ts compiles and runs it.

/** Read-only: what the tools import. */
export const TOOLS_IMPORTS = `import { Effect, Schema } from "effect"
import { defineTool } from "@xandreed/sdk"`

/** Everything before the editable part. */
export const TOOLS_HEADER = `${TOOLS_IMPORTS}\n\n`

/** What the learner edits: the tools and their list. Plain JavaScript, so the page runs it as written. */
export const DEFAULT_TOOLS = `// The tools: what each is called, what it does, what it takes and returns.
// Code, like the system text: offered to the model in every call, never stored.
// The notes live in this file, not in the journal: Rebuild runs it again, and they are gone.
const notes = []

export const calculator = defineTool("calculator", {
  description: "Work out a op b, where op is +, -, * or /.",
  parameters: Schema.Struct({
    a: Schema.Number,
    op: Schema.Literals(["+", "-", "*", "/"]),
    b: Schema.Number,
  }),
  success: Schema.Number,
  failure: Schema.String,
  // A failure goes back to the model as the tool's answer: no throw, no try/catch.
  execute: function* ({ a, op, b }, ctx) {
    if (op === "/" && b === 0) return yield* ctx.fail("cannot divide by zero")
    return { "+": a + b, "-": a - b, "*": a * b, "/": a / b }[op]
  },
})

export const remember = defineTool("remember", {
  description: "Save a note, to read later with recall.",
  parameters: Schema.Struct({ note: Schema.String }),
  success: Schema.String,
  execute: function* ({ note }) {
    notes.push(note)
    return \`Saved. \${notes.length} notes so far.\`
  },
})

export const recall = defineTool("recall", {
  description: "Read every note saved with remember.",
  success: Schema.Array(Schema.String),
  execute: function* () {
    return [...notes]
  },
})

export const tools = [calculator, remember, recall]`

/** The whole file as the learner reads it. */
export const toolsDocumentOf = (tools: string): string => `${TOOLS_HEADER}${tools}\n`

/** The same file as a module a test can compile: the notes typed. */
export const toolsModuleOf = (tools: string): string =>
  `${TOOLS_HEADER}${tools.replace("const notes = []", "const notes: Array<string> = []")}\n`

/** The editable part as the page runs it: statements, without \`export\`. */
export const toolsBodyOf = (tools: string): string => tools.replace(/^export /gm, "")

/** Guard for an untyped list of `defineTool` definitions returned by a learner's `tools.ts`. */
export const isDefinedToolsList = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.every(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      "_tag" in entry &&
      entry._tag === "DefinedFreerTool",
  )
