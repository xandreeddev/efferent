// Lesson 22's flow.ts: a staged turn flow (`flow.loop`, `ADR 0054`) matching
// every step event exhaustively with `P.*` pattern guards (`P.gt(0)`) so
// refusals get a repair note, ordinary failures get a retry note, and
// `inspectFlow(triageFlow)` extracts the full state diagram with zero IO.

/** Read-only: what the flow imports. */
export const FLOW_IMPORTS = `import { flow, inspectFlow, P } from "@xandreed/sdk"`

/** Everything before the editable part. */
export const FLOW_HEADER = `${FLOW_IMPORTS}\n\n`

/** The arm that runs requested tool calls in `calls[]` order. */
export const RUN_TOOLS_ARM = `    .when({ type: "tools.requested" }, (ev, ctx) => ctx.runTools(ev.calls, { concurrency: 1 }))`

/** What the learner edits: the step limit, the exhaustive staged flow, and its static inspection. */
export const DEFAULT_FLOW = `// How many model calls this stage asks for (clamped by sdk.ts's hardMaxSteps ceiling).
export const MAX_STEPS = 5

// One turn as an exhaustive staged flow: run tools, add a repair note on refusals, and deliver once.
export const triageFlow = flow.loop("billing-triage", { maxSteps: MAX_STEPS }, (stage) =>
  stage
${RUN_TOOLS_ARM}
    .when({ type: "tools.completed", refusedCount: P.gt(0) }, (_ev, ctx) =>
      ctx.continue({
        note: "A tool call was refused. If raw card digits were blocked, look up the customer by name for a ch_tok_ token; if the user refused approval, stop and tell them.",
      }),
    )
    .when({ type: "tools.completed", anyFailed: true }, (_ev, ctx) =>
      ctx.continue({
        note: "A tool call failed. Read the failure message and repair the call, or explain what went wrong.",
      }),
    )
    .when({ type: "tools.completed", anyFailed: false }, (_ev, ctx) => ctx.continue())
    .when({ type: "answer.ready" }, (ev, ctx) => ctx.deliverOnce(ev.text))
    .when({ type: "spend.refused" }, (ev, ctx) => ctx.deliverOnce(\`Stopped: \${ev.message}\`))
    .when({ type: "stage.cap" }, (ev, ctx) =>
      ctx.finishStepCap(ev.lastText || \`I stopped after \${ev.stageStep} steps.\`),
    )
    .exhaustive(),
)

// Read the flow's stages, guard labels, step bound and Mermaid diagram without running a turn.
export const flowReport = inspectFlow(triageFlow)`

/** The whole file as the learner reads it. */
export const flowDocumentOf = (flowSource: string): string => `${FLOW_HEADER}${flowSource}\n`

/** The same file as a module a test can compile: nothing in it needs a type. */
export const flowModuleOf = (flowSource: string): string => `${FLOW_HEADER}${flowSource}\n`

/** The editable part as the page runs it: statements, without `export`. */
export const flowBodyOf = (flowSource: string): string => flowSource.replace(/^export /gm, "")
