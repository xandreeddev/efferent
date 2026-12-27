// Lesson 22's sdk.ts: `createAgentSdk` (`ADR 0054`) packages a team's
// capabilities, tools and flows into one governed catalog with compile-time
// `requiredFacets` (`"billing.pci-guard"`) and a non-bypassable `enforced`
// floor (`hardMaxSteps: 6`, `criticalToolApproval: true`, and `system` rules).

/** Read-only: what the SDK file imports. */
export const SDK_IMPORTS = `import { createAgentSdk } from "@xandreed/sdk"
import { pciGuard } from "./capability.ts"
import { triageFlow } from "./flow.ts"
import { issueRefund, lookupCharge } from "./tools.ts"`

/** Everything before the editable part. */
export const SDK_HEADER = `${SDK_IMPORTS}\n\n`

/** What the learner edits: the governed billing SDK catalog and its enforced floor. */
export const DEFAULT_SDK = `// One shared SDK for billing agents: catalog items, required capabilities, and an enforced floor.
export const billingSdk = createAgentSdk({
  namespace: "billing-sdk",
  capabilities: { pciGuard },
  tools: { lookupCharge, issueRefund },
  flows: { triageFlow },
  // TypeScript refuses to seal any agent on billingSdk that forgets to attach billing.pci-guard.
  requiredFacets: ["billing.pci-guard"],
  // An enforced floor wraps outside every agent built here and cannot be cleared by an app.
  enforced: {
    policyId: "billing-floor",
    hardMaxSteps: 6,
    criticalToolApproval: true,
    system: "Never repeat raw card numbers in answers. Refer to charges only by ch_tok_ tokens.",
  },
})`

/** The whole file as the learner reads it. */
export const sdkDocumentOf = (sdkSource: string): string => `${SDK_HEADER}${sdkSource}\n`

/** The same file as a module a test can compile: nothing in it needs a type. */
export const sdkModuleOf = (sdkSource: string): string => `${SDK_HEADER}${sdkSource}\n`

/** The editable part as the page runs it: statements, without `export`. */
export const sdkBodyOf = (sdkSource: string): string => sdkSource.replace(/^export /gm, "")
