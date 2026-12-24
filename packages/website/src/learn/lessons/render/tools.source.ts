// Lesson 6's tools.ts: derived from lesson 2's tools.ts (`calculator`,
// `remember`, `recall`), adding `show`, a `defineTool` tool that reaches the
// open turn (`CurrentTurn`) via `ctx.publishProgress` and `ctx.emitView`.
// Neither write can fail in its type, and what `show` returns to the model is
// a few words.
import { replaced } from "../base/agent.source.ts"
import {
  DEFAULT_TOOLS as BASE_TOOLS,
  isDefinedToolsList,
  TOOLS_IMPORTS as BASE_TOOLS_IMPORTS,
  toolsModuleOf as baseToolsModuleOf,
} from "../tools/tools.source.ts"

const BASE_TOOLS_EXPORT = "export const tools = [calculator, remember, recall]"

const SHOW_AND_TOOLS = `// What each kind of table holds: its title, its columns, and its row for i.
const kinds = {
  squares: (n) => ({
    title: \`Squares to \${n}\`,
    columns: ["n", "n²"],
    row: (i) => [String(i), String(i * i)],
    rows: n,
  }),
  cubes: (n) => ({
    title: \`Cubes to \${n}\`,
    columns: ["n", "n³"],
    row: (i) => [String(i), String(i ** 3)],
    rows: n,
  }),
  times: (n) => ({
    title: \`The times table of \${n}\`,
    columns: ["sum", "answer"],
    row: (i) => [\`\${i} × \${n}\`, String(i * n)],
    rows: 10,
  }),
}

export const show = defineTool("show", {
  description:
    "Show the user a table: the squares or cubes from 1 to n, or the times table of n. Give it an id: showing again under that id replaces it.",
  parameters: Schema.Struct({
    id: ViewId,
    table: Schema.Literals(["squares", "cubes", "times"]),
    n: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
  }),
  success: Schema.String,
  // ctx.publishProgress and ctx.emitView reach the open turn (CurrentTurn), which nativeStepBackend gives each call.
  execute: function* ({ id, table, n }, ctx) {
    const { title, columns, row, rows: count } = kinds[table](n)
    // The model asked in a few words; the rows are this tool's own work, and the model never sees them.
    const rows = []
    for (let i = 1; i <= count; i++) {
      rows.push(row(i))
      // How far it got: live, for whoever watches, never stored.
      yield* ctx.publishProgress({ id, done: i, total: count })
    }
    // Stored in the turn's journal, tagged ui. No memory sends it.
    yield* ctx.emitView(id, { _tag: "Table", title, columns, rows })
    // What the model reads: a few words.
    return \`shown as \${id}\`
  },
})

export const tools = [calculator, remember, recall, show]`

/** What this lesson replaces in lesson 2's tools.ts imports, as `[from, to]`. */
export const REPLACED_TOOLS_IMPORTS: ReadonlyArray<readonly [string, string]> = [
  ['import { defineTool } from "@xandreed/sdk"', 'import { defineTool, ViewId } from "@xandreed/sdk"'],
]

/** What this lesson replaces in lesson 2's tools.ts, as `[from, to]`. */
export const REPLACED_TOOLS: ReadonlyArray<readonly [string, string]> = [[BASE_TOOLS_EXPORT, SHOW_AND_TOOLS]]

/** Read-only: what the tools import. */
export const TOOLS_IMPORTS = replaced(BASE_TOOLS_IMPORTS, REPLACED_TOOLS_IMPORTS)

/** Everything before the editable part. */
export const TOOLS_HEADER = `${TOOLS_IMPORTS}\n\n`

/** What the learner edits: lesson 2's tools, plus `show`. */
export const DEFAULT_TOOLS = replaced(BASE_TOOLS, REPLACED_TOOLS)

/** The whole file as the learner reads it. */
export const toolsDocumentOf = (tools: string): string => `${TOOLS_HEADER}${tools}\n`

/** The same file as a module a test can compile: the notes, table kinds and rows typed. */
export const toolsModuleOf = (tools: string): string =>
  replaced(baseToolsModuleOf(tools), REPLACED_TOOLS_IMPORTS)
    .replace(
      "const kinds = {",
      'type Kind = { title: string; columns: Array<string>; row: (i: number) => Array<string>; rows: number }\nconst kinds: Record<"squares" | "cubes" | "times", (n: number) => Kind> = {',
    )
    .replace("(n) => ({", "(n: number) => ({")
    .replace("(n) => ({", "(n: number) => ({")
    .replace("(n) => ({", "(n: number) => ({")
    .replace("row: (i) =>", "row: (i: number) =>")
    .replace("row: (i) =>", "row: (i: number) =>")
    .replace("row: (i) =>", "row: (i: number) =>")
    .replace("const rows = []", "const rows: Array<Array<string>> = []")

/** The file as the page runs it: its statements, without `export`. */
export const toolsBodyOf = (tools: string): string => tools.replace(/^export /gm, "")

export { isDefinedToolsList }
