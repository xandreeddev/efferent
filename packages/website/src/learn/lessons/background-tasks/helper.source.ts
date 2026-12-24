// Lesson 17's helper.ts: the work of one background task, a `TaskRun` (ADR
// 0018). The kernel's tasks plugin runs it in a session of its own, a child of
// the chat's, on a fiber of the plugin's, while the conversation goes on. It
// is lesson 4's helper agent: an agent over tools.ts's tools, on `reactLoop`
// with three steps at most, interpreted inside the pre-opened task session
// (`openSession: session`). Its model is sent only the task's text, the first
// message of its own session; its tools share tools.ts's notes with the chat.
// Its answer is the task's report. As it starts it takes a few seconds first,
// so a report never lands right behind the turn that started it on Echo, which
// answers at once; the `instant` experiment takes the wait out. The page runs
// the editable text as JavaScript; program.test.ts compiles and runs it.

/** Read-only: what the file imports. */
export const HELPER_IMPORTS = `import { Effect } from "effect"
import { agent, interpretAgent, reactLoop } from "@xandreed/sdk"
import { tools } from "./tools.ts"`

/** Everything before the editable part. */
export const HELPER_HEADER = `${HELPER_IMPORTS}\n\n`

/** The line that declares the helper: the one line its typed module gives types. */
export const DECLARATION = "export const helper = (session, task) =>"

/** The helper's wait, with its comment: the two lines the `instant` experiment takes out. */
export const WAIT = `    // It takes its time, so you can go on chatting while it works.
    yield* Effect.sleep("3 seconds")
`

/** What the learner edits: the helper's system text, its agent and its work. Plain JavaScript, so the page runs it as written. */
export const DEFAULT_HELPER = `// The helper's system text: code, sent first in every prompt, never stored.
const helperSystem =
  "You are a helper. Do the task you are given, using a tool when it helps, then answer in one short sentence."

// How many times the helper may call the model for one task before it gives up.
const HELPER_STEPS = 3

// The helper agent: tools.ts's tools, its own prompt, and a short loop of at most three steps.
// It uses the same tools as the chat's agent, so it shares their notes with the chat.
const helperAgent = agent("helper")
  .init({ tools, prompts: { system: helperSystem } })
  .loop(reactLoop({ maxSteps: HELPER_STEPS }))

// The work of one task. The tasks plugin runs it in a session of its own, a child of the chat's,
// while the conversation goes on. Its model is sent only the task's text, never the conversation:
// the task is the first message of its own session. Its answer is the task's report.
${DECLARATION}
  Effect.gen(function* () {
${WAIT}    const result = yield* interpretAgent(helperAgent, {
      message: task,
      openSession: session,
    })
    return result.outcome === "step-cap" ? \`I stopped after \${HELPER_STEPS} steps.\` : result.text
  })`

/** The whole file as the learner reads it. */
export const helperDocumentOf = (helper: string): string => `${HELPER_HEADER}${helper}\n`

/** The same file as a module a test can compile: the task's session and text typed as a `TaskRun`'s are. */
export const helperModuleOf = (helper: string): string =>
  `${HELPER_IMPORTS}\nimport type { OpenSession } from "@xandreed/core"\n\n${helper.replace(DECLARATION, "export const helper = (session: OpenSession, task: string) =>")}\n`

/** The editable part as the page runs it: statements, without `export`. */
export const helperBodyOf = (helper: string): string => helper.replace(/^export /gm, "")
