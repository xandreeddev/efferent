// The one source of truth for lesson 4's agent.ts: the chat's agent and its
// helper, each an `agent(...)` definition run through loop.ts's `runAgent`
// with its own system text, tools and `.on("ToolStarted", ...)` status line,
// the helper in a session of its own created under the session that asked for
// it (ADR 0006). The page shows the imports (read-only, folded) above the
// code the learner edits, and runs it as written; program.test.ts compiles
// and runs this exact text.

/** Read-only: what the program imports. */
export const IMPORTS = `import { Effect, Layer, Stream } from "effect"
import { Core, kernel, Sessions, turnStartedEvent } from "@xandreed/core"
import {
  agent,
  inProcessJournal,
  nativeStepBackend,
  reactLoop,
  sessions,
  StepBackend,
} from "@xandreed/sdk"
import { Chat, chatOn } from "./chat.ts"
import { runAgent } from "./loop.ts"
import { flatMemory } from "./memory.ts"
import { Helper, helperTools, tools } from "./tools.ts"`

/** What the learner edits. */
export const DEFAULT_AGENT = `// The system texts: the chat's agent and its helper. Code, sent first, never stored.
const system =
  "You are a helpful assistant. Hand a task to a helper with delegate, then answer in one short sentence."
const helperSystem =
  "You are a helper. Do the task you are given, then answer in one short sentence."

// How many times one turn of the chat's agent may call the model before it gives up.
const MAX_STEPS = 5

// The helper's definition: its own tools and prompt, and a status line marked as the helper's.
const helperAgent = agent("helper")
  .init({ tools: helperTools, prompts: { system: helperSystem } })
  .on("ToolStarted", ({ step, toolName }) =>
    Effect.flatMap(Chat, (chat) => chat.status(\`helper: step \${step}: \${toolName}\`)),
  )
  .loop(reactLoop({ maxSteps: 3 }))

// The helper: an agent of its own, in a session of its own whose parent is the session that asked.
// Here that is the chat's: delegate runs in the chat's turn.
const helperLive = Layer.effect(
  Helper,
  Effect.gen(function* () {
    const chat = yield* Chat
    const sessions = yield* Sessions
    const backend = yield* StepBackend
    const runHelper = runAgent(helperAgent)
    return Helper.of({
      ask: (task, parent) =>
        Effect.gen(function* () {
          // A session of its own, a child of the one that asked, and a turn in it while the asker's is open.
          const session = yield* sessions.create({ owner: "helper", parent })
          const answer = yield* runHelper({ session, message: task })
          return { answer, session }
        }).pipe(Effect.provideService(StepBackend, backend), Effect.provideService(Chat, chat)),
    })
  }),
)

// The chat's agent: all tools (delegate included), its prompt, and a status line for each tool call.
const assistant = agent("assistant")
  .init({ tools, prompts: { system } })
  .on("ToolStarted", ({ step, toolName }) =>
    Effect.flatMap(Chat, (chat) => chat.status(\`step \${step}: \${toolName}\`)),
  )
  .loop(reactLoop({ maxSteps: MAX_STEPS }))

// The program: each message you send is one turn of the chat's agent, in the chat's session.
const program = Effect.scoped(
  Effect.gen(function* () {
    const chat = yield* Chat
    const core = yield* Core
    const runChat = runAgent(assistant)

    // Name each turn of the chat's conversation; pass over turns the helper opens in its own session.
    yield* core.on(
      turnStartedEvent,
      (event) =>
        event.session === chat.session ? chat.status(\`turn \${event.data.turn}\`) : Effect.void,
      { name: "boot", wait: true },
    )

    yield* Stream.runForEach(chat.messages, (message) =>
      Effect.gen(function* () {
        const waiting = yield* chat.drain
        return yield* runChat({
          session: chat.session,
          message,
          messages: waiting,
          drainSteers: chat.drain,
          onText: (piece) => chat.stream(piece),
        })
      }).pipe(
        Effect.flatMap((text) => chat.reply(text)),
        Effect.catch((error) => chat.fail(error)),
      ),
    )
  }),
)

// Run it: give the program the modules it asks for. Each can use the ones given after it.
// \`pane\` and \`model\` come from the page: the chat on the right, and the model you picked.
const main = program.pipe(
  Effect.provide(helperLive), // the helper: an agent of its own
  Effect.provide(nativeStepBackend), // runs each step of both agents on the kernel below
  Effect.provide(flatMemory), // what of a session's journal its model sees
  Effect.provide(chatOn(pane)), // the chat pane: your messages in, answers out
  Effect.provide(sessions()), // sessions and their turns: the chat's, and the helper's
  Effect.provide(inProcessJournal()), // where every record is kept
  Effect.provide(kernel()), // events every module can hook
  Effect.provide(model), // the model you picked, for both agents
)`

/** Everything before the editable program. */
export const HEADER = `${IMPORTS}\n\n`

/** The whole file as the learner reads it. */
export const documentOf = (agent: string): string => `${HEADER}${agent}\n`

/**
 * The same file as a module a test can compile and run: `pane` and `model` are the parameters of `run`, which
 * returns `main`. No cast or replacement is needed: `defineTool`, `agent` and `runAgent` carry every type.
 */
export const moduleOf = (agent: string): string => `${IMPORTS.replace('import { Chat, chatOn } from "./chat.ts"', 'import { Chat, chatOn } from "./chat.ts"\nimport type { ChatPane } from "./chat.ts"')}
import type { LanguageModel } from "effect/ai"

export const run = (pane: ChatPane, model: Layer.Layer<LanguageModel.LanguageModel>): Effect.Effect<unknown, unknown> => {
${agent}
  return main
}
`
