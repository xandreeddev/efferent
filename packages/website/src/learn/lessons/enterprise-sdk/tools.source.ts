// Lesson 22's tools.ts: two billing tools declared with `defineTool`, each
// carrying a `risk` label (`"read"` vs `"critical"`). Neither tool calls
// `ctx.approve` itself: sdk.ts's enforced floor asks for approval before any
// `"critical"` tool runs.

/** Read-only: what the tools import. */
export const TOOLS_IMPORTS = `import { Schema } from "effect"
import { defineTool } from "@xandreed/sdk"`

/** Everything before the editable part. */
export const TOOLS_HEADER = `${TOOLS_IMPORTS}\n\n`

/** What the learner edits: the tokenized charges in memory and the two billing tools. */
export const DEFAULT_TOOLS = `// Tokenized charges in memory: Rebuild resets them, as lesson 2's notes reset.
const charges = {
  ch_tok_4242: { customer: "Ana", amountUsd: 49, status: "paid" },
  ch_tok_9876: { customer: "Sam", amountUsd: 18, status: "paid" },
}

// A read-only lookup (risk: "read"): runs without asking a person.
export const lookupCharge = defineTool("lookupCharge", {
  description: "Look up a charge by its ch_tok_ token or customer name.",
  parameters: Schema.Struct({
    query: Schema.String,
    note: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({
    token: Schema.String,
    customer: Schema.String,
    amountUsd: Schema.Number,
    status: Schema.String,
  }),
  failure: Schema.String,
  risk: "read",
  execute: function* ({ query }, ctx) {
    const trimmed = query.trim()
    const lowered = trimmed.toLowerCase()
    const found = Object.entries(charges).find(
      ([token, row]) => token === trimmed || row.customer.toLowerCase() === lowered,
    )
    if (found === undefined) return yield* ctx.fail(\`No charge found for "\${trimmed}".\`)
    const [token, row] = found
    return { token, ...row }
  },
})

// A refund (risk: "critical"): sdk.ts's enforced floor asks for approval before this runs.
export const issueRefund = defineTool("issueRefund", {
  description: "Issue a refund on a paid ch_tok_ charge token.",
  parameters: Schema.Struct({
    token: Schema.String,
    amountUsd: Schema.Number,
  }),
  success: Schema.String,
  failure: Schema.String,
  risk: "critical",
  execute: function* ({ token, amountUsd }, ctx) {
    const found = Object.entries(charges).find(([key]) => key === token)
    if (found === undefined) return yield* ctx.fail(\`Unknown charge token "\${token}".\`)
    const [, row] = found
    if (row.status === "refunded") return yield* ctx.fail(\`Charge \${token} was already refunded.\`)
    row.status = "refunded"
    return \`Refunded $\${amountUsd} on \${token} for \${row.customer}.\`
  },
})`

/** The whole file as the learner reads it. */
export const toolsDocumentOf = (tools: string): string => `${TOOLS_HEADER}${tools}\n`

/** The same file as a module a test can compile: nothing in it needs a type. */
export const toolsModuleOf = (tools: string): string => `${TOOLS_HEADER}${tools}\n`

/** The editable part as the page runs it: statements, without `export`. */
export const toolsBodyOf = (tools: string): string => tools.replace(/^export /gm, "")
