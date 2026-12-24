// The one source of truth for lesson 4's loop.ts: a reusable turn runner on
// `interpretAgent`, taking any `agent(...)` definition and returning a turn
// function for the session it runs in, so the chat and its helper share one
// runner while differing in their streaming and steering. The page shows the
// imports (read-only) above the code, and runs it as written; program.test.ts
// compiles and runs this exact text.

/** Read-only: what the loop imports. */
export const LOOP_IMPORTS = `import { Effect } from "effect"
import { interpretAgent } from "@xandreed/sdk"`

/** Everything before the editable part. */
export const LOOP_HEADER = `${LOOP_IMPORTS}\n\n`

/** What the learner edits: the turn runner. Plain JavaScript, so the page runs it as written. */
export const DEFAULT_LOOP = `// One turn of any agent definition, in the session it is given.
// The chat passes onText and drainSteers; a helper omits both so its words stay out of the chat.
export const runAgent =
  (spec) =>
  ({ session, message, messages = [], drainSteers, onText }) =>
    Effect.gen(function* () {
      const result = yield* interpretAgent(spec, {
        session,
        message,
        messages,
        ...(drainSteers === undefined ? {} : { drainSteers }),
        ...(onText === undefined ? {} : { onText }),
      })
      return result.outcome === "step-cap" ? \`I stopped after \${result.steps} steps.\` : result.text
    })`

/** The whole file as the learner reads it. */
export const loopDocumentOf = (loop: string): string => `${LOOP_HEADER}${loop}\n`

/** The same file as a module a test can compile: what the page leaves untyped is typed. */
export const loopModuleOf = (loop: string): string => `${LOOP_IMPORTS}
import type { Tool } from "effect/ai"
import type { SessionId } from "@xandreed/core"
import type { AgentSpec } from "@xandreed/sdk"

/** What one turn of an agent is given: its session, its message, and optional steers and streaming. */
export interface TurnInput {
  readonly session: SessionId
  readonly message: string
  readonly messages?: ReadonlyArray<string>
  readonly drainSteers?: Effect.Effect<ReadonlyArray<string>>
  readonly onText?: (piece: string) => Effect.Effect<void>
}

${loop.replace(
  "export const runAgent =\n  (spec) =>\n  ({ session, message, messages = [], drainSteers, onText }) =>",
  "export const runAgent = <Tools extends Record<string, Tool.Any>, State, Req>(spec: AgentSpec<Tools, State, Req>) => ({ session, message, messages = [], drainSteers, onText }: TurnInput) =>",
)}
`

/** The editable part as the page runs it: statements, without `export`. */
export const loopBodyOf = (loop: string): string => loop.replace(/^export /gm, "")
