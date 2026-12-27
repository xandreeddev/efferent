// Lesson 22's capability.ts: a reusable `defineCapability` facet (`ADR 0054`)
// bundling schema-checked settings, extra `promptParts` for refund turns, and
// an `.aroundTool` wrapper that refuses raw 13-to-19-digit card numbers as a
// value (`ctx.refuse(...)`) without throwing.

/** Read-only: what the capability imports. */
export const CAPABILITY_IMPORTS = `import { Schema } from "effect"
import { defineCapability, definePromptPart, promptParts } from "@xandreed/sdk"`

/** Everything before the editable part. */
export const CAPABILITY_HEADER = `${CAPABILITY_IMPORTS}\n\n`

/** The tool-wrapper block that refuses raw card digits before any tool runs. */
export const GUARD_CHECK = `      if (config.blockCardDigits && CARD_DIGITS.test(JSON.stringify(call.params))) {
        return ctx.refuse(
          "PCI guard: raw card digits are blocked. Look up the customer by name and use a ch_tok_ token.",
        )
      }
`

/** What the learner edits: the shareable card-number guardrail capability. */
export const DEFAULT_CAPABILITY = `// Any 13-to-19-digit number in a tool's arguments is treated as a raw payment card number.
const CARD_DIGITS = /\\b\\d{13,19}\\b/

// Extra refund rules added at the end of the prompt only when a message mentions "refund".
const billingParts = promptParts(
  definePromptPart({
    id: "refund-checklist",
    summary: "Token and status checks before calling issueRefund.",
    instructions:
      "Always verify the customer's ch_tok_ token and paid status with lookupCharge before calling issueRefund.",
    match: ({ request }) => /\\brefund\\b/i.test(request),
  }),
)

// A capability bundles settings, prompt parts and tool wrappers into one reusable piece.
export const pciGuard = defineCapability({
  id: "billing.pci-guard",
  description: "Blocks raw card numbers in tool calls and attaches the refund checklist.",
  schema: Schema.Struct({ blockCardDigits: Schema.Boolean }),
  build: (config) => ({
    meta: config,
    promptParts: billingParts,
    aroundTool: function* (call, next, ctx) {
${GUARD_CHECK}      return yield* next()
    },
  }),
})`

/** The whole file as the learner reads it. */
export const capabilityDocumentOf = (capability: string): string => `${CAPABILITY_HEADER}${capability}\n`

/** The same file as a module a test can compile: nothing in it needs a type. */
export const capabilityModuleOf = (capability: string): string => `${CAPABILITY_HEADER}${capability}\n`

/** The editable part as the page runs it: statements, without `export`. */
export const capabilityBodyOf = (capability: string): string => capability.replace(/^export /gm, "")
