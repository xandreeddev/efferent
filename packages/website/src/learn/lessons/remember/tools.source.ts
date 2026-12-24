// Lesson 11's tools.ts: lesson 2's calculator, declared with `defineTool`,
// without lesson 2's `remember` and `recall` and their `notes` array. The
// kernel's two tools that remember across sessions (`factTools`, with
// `factHandlers`) join `tools` in agent.ts. program.test.ts checks lesson 2's
// text still holds each piece replaced here, compiles this text, and runs it.
import { replaced } from "../base/agent.source.ts"
import { DEFAULT_TOOLS as NOTE_TOOLS, TOOLS_IMPORTS as NOTE_IMPORTS } from "../tools/tools.source.ts"

export const REPLACED_IMPORTS: ReadonlyArray<readonly [string, string]> = [
  ['import { defineTool } from "@xandreed/sdk"', 'import { defineTool, rememberedFacts } from "@xandreed/sdk"'],
]

/**
 * Read-only: what the tools import. `rememberedFacts` is named in no line as the file starts: the `recall-tool`
 * experiment writes a tool over it, and an experiment edits only the code under the imports.
 */
export const TOOLS_IMPORTS = replaced(NOTE_IMPORTS, REPLACED_IMPORTS)

/** Everything before the editable part. */
export const TOOLS_HEADER = `${TOOLS_IMPORTS}\n\n`

/** Lesson 2's in-file notes array. */
const NOTE_ARRAY = `// The notes live in this file, not in the journal: Rebuild runs it again, and they are gone.
const notes = []

`

/** Lesson 2's two note tools. */
const NOTE_TOOL_PAIR = `export const remember = defineTool("remember", {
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

`

/** Lesson 2's tool list. */
const NOTE_LIST = "export const tools = [calculator, remember, recall]"

/** This lesson's tool list: the agent's own tool, joined in agent.ts by the kernel's `factTools`. */
export const TOOLS_LIST = `// The agent's own tool. The kernel's two that remember across sessions (factTools) join it in
// agent.ts: rememberFact stores a fact in the memory session, and forgetFact forgets one.
export const tools = [calculator]`

/** What this lesson replaces in lesson 2's tools.ts, as `[from, to]`. program.test.ts fails when lesson 2's text no longer holds one. */
export const REPLACED: ReadonlyArray<readonly [string, string]> = [
  [NOTE_ARRAY, ""],
  [NOTE_TOOL_PAIR, ""],
  [NOTE_LIST, TOOLS_LIST],
]

/** What the learner edits: the calculator and the tool list. Plain JavaScript, so the page runs it as written. */
export const DEFAULT_TOOLS = replaced(NOTE_TOOLS, REPLACED)

/** The whole file as the learner reads it. */
export const toolsDocumentOf = (tools: string): string => `${TOOLS_HEADER}${tools}\n`

/** The same file as a module a test can compile: nothing in it needs a type. */
export const toolsModuleOf = (tools: string): string => `${TOOLS_HEADER}${tools}\n`

/** The editable part as the page runs it: statements, without `export`. */
export const toolsBodyOf = (tools: string): string => tools.replace(/^export /gm, "")
