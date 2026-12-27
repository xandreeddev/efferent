// The one source of truth for lesson 1's agent.ts. The page shows IMPORTS
// (read-only, folded) above the code the learner edits: the system text, the
// agent's definition, one turn, the program, and main, which gives the program
// its modules. The page runs that text as written; program.test.ts compiles
// and runs this exact text on the kernel, so what is shown cannot drift.

/** Read-only: what the program imports. */
export const IMPORTS = `import { Effect, Stream } from "effect"
import { Core, kernel, turnStartedEvent } from "@xandreed/core"
import {
  agent,
  customLoop,
  inProcessJournal,
  interpretAgent,
  nativeStepBackend,
  sessions,
} from "@xandreed/sdk"
import { Chat, chatOn } from "./chat.ts"
import { flatMemory } from "./memory.ts"`

/** What the learner edits: the system text, the agent, one turn, and the program. Plain JavaScript, so the page runs it as written. */
export const DEFAULT_PROGRAM = `// The system text: code, sent first in every prompt, never stored.
const system = "You are a friendly tutor. Keep answers short."

// The agent's definition: its prompt and the steps of one turn, apart from how each step is run.
const tutor = agent("tutor")
  .system(system)
  .use(
    customLoop({ maxSteps: 1 }, function* (step) {
      // Ask for the prompt: the system text first, then the context memory built from the journal.
      const prompt = yield* step.assemblePrompt()
      // Call the model with that prompt, and finish the turn with its answer.
      const reply = yield* step.infer(prompt)
      return yield* step.finish("completed", reply.text)
    }),
  )

// One turn: run the agent on your message, and every one that waited behind it.
// Under nativeStepBackend, this opens a turn, stores the messages, runs the loop and closes the turn.
const turn = (message) =>
  Effect.gen(function* () {
    const chat = yield* Chat
    const waiting = yield* chat.drain
    const result = yield* interpretAgent(tutor, {
      message,
      messages: waiting,
      session: chat.session,
      onText: (piece) => chat.stream(piece),
    })
    return result.text
  })

// The program: it runs as long as the page is open.
// Its scope holds what it sets up on boot, the hook below, until the program stops.
const program = Effect.scoped(
  Effect.gen(function* () {
    const chat = yield* Chat
    const core = yield* Core

    // On boot: hook an event, to run code when it fires. Here, the chat's status line names each turn.
    // \`wait\` holds the turn until the hook is done, so the status is set before the answer comes.
    yield* core.on(turnStartedEvent, ({ data }) => chat.status(\`turn \${data.turn}\`), {
      name: "boot",
      wait: true,
    })

    // Then, for each message you send: a turn, in order. Those sent meanwhile wait, and the next turn takes them all.
    yield* Stream.runForEach(chat.messages, (message) =>
      turn(message).pipe(
        Effect.flatMap((text) => chat.reply(text)),
        Effect.catch((error) => chat.fail(error)),
      ),
    )
  }),
)`

/** How the program is run, with the modules it asks for. \`pane\` and \`model\` come from the page. */
export const RUN = `// Run it: give the program the modules it asks for. Each can use the ones given after it.
// \`pane\` and \`model\` come from the page: the chat on the right, and the model you picked.
const main = program.pipe(
  Effect.provide(nativeStepBackend), // runs each step of the agent on the kernel below
  Effect.provide(flatMemory), // what of the journal the model sees
  Effect.provide(chatOn(pane)), // the chat pane: your messages in, answers out
  Effect.provide(sessions()), // conversations and their turns
  Effect.provide(inProcessJournal()), // where every record is kept
  Effect.provide(kernel()), // events every module can hook
  Effect.provide(model), // the model you picked
)`

/** The first text of the read-only run section (the editor finds the section by it). */
export const RUN_START_MARK = "// Run it:"

/** Everything before the editable program. */
export const HEADER = `${IMPORTS}\n\n`

/** What the learner edits as the lesson starts: the program, then main. */
export const DEFAULT_AGENT = `${DEFAULT_PROGRAM}\n\n${RUN}`

/** The whole file as the learner reads it. */
export const documentOf = (agent: string): string => `${HEADER}${agent}\n`

/**
 * The same file as a module a test can compile and run: the turn's message
 * typed, and `pane` and `model` the parameters of `run`, which returns `main`.
 */
export const moduleOf = (agent: string): string => `${IMPORTS.replace('import { Chat, chatOn } from "./chat.ts"', 'import { Chat, chatOn } from "./chat.ts"\nimport type { ChatPane } from "./chat.ts"')}
import type { Layer } from "effect"
import type { LanguageModel } from "effect/ai"
import type { StepDsl } from "@xandreed/sdk"

export const run = (pane: ChatPane, model: Layer.Layer<LanguageModel.LanguageModel>): Effect.Effect<unknown, unknown> => {
${agent
  .replace("function* (step) {", "function* (step: StepDsl<void>) {")
  .replace("const turn = (message) =>", "const turn = (message: string) =>")}
  return main
}
`
