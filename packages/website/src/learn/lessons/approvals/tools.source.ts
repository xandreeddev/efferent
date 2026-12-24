// Lesson 9's tools.ts: lesson 2's three tools and one more, `forget`, which
// deletes every note and asks a person first. Everything is lesson 2's text
// with one named piece replaced: the list of tools gains `forget`, whose
// `execute` asks through `ctx.approve` before it touches the notes.
// program.test.ts checks lesson 2's text still holds that piece, compiles this
// text and runs it.
import { replaced } from "../base/agent.source.ts"
import {
  DEFAULT_TOOLS as FIRST_TOOLS,
  isDefinedToolsList,
  TOOLS_HEADER,
  TOOLS_IMPORTS,
  toolsBodyOf,
  toolsDocumentOf,
  toolsModuleOf,
} from "../tools/tools.source.ts"

export { isDefinedToolsList, TOOLS_HEADER, TOOLS_IMPORTS, toolsBodyOf, toolsDocumentOf, toolsModuleOf }

const FIRST_LIST = "export const tools = [calculator, remember, recall]"

/** The comment and the lines that ask: what the `no-ask` experiment takes out. */
export const ASK = `    // Nothing below this line runs unless the answer is yes.
    const decision = yield* ctx.approve({
      action: "notes.forget",
      detail: \`Delete all \${notes.length} notes.\`,
    })
    if (decision._tag === "Refused") return yield* ctx.fail(decision.message)
`

/** The tool this lesson adds, and the list with it. */
export const FORGET = `// forget deletes every note. That should not happen on a model's word alone, so it asks first.
export const forget = defineTool("forget", {
  description: "Delete every note saved with remember.",
  success: Schema.String,
  failure: Schema.String,
  // A refusal goes back to the model as the tool's answer.
  execute: function* (_params, ctx) {
${ASK}    const count = notes.splice(0).length
    return \`Deleted \${count} notes.\`
  },
})

export const tools = [calculator, remember, recall, forget]`

/** What this lesson replaces in lesson 2's tools, as `[from, to]`: `forget` and the list with it. */
export const REPLACED: ReadonlyArray<readonly [string, string]> = [[FIRST_LIST, FORGET]]

/** What the learner edits: lesson 2's tools, and `forget`. Plain JavaScript, so the page runs it as written. */
export const DEFAULT_TOOLS = replaced(FIRST_TOOLS, REPLACED)
