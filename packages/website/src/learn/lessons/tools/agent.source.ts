// The one source of truth for lesson 2's agent.ts: lesson 1's program, with an
// agent whose turn is a loop over steps. The page shows IMPORTS (read-only,
// folded) above the code the learner edits, and runs that text as written;
// program.test.ts compiles and runs this exact text on the kernel.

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
import { flatMemory } from "./memory.ts"
import { tools } from "./tools.ts"`

/** What the learner edits: the system text, the step limit, the agent, one turn, the program and main. */
export const DEFAULT_AGENT = `// The system text: code, sent first in every prompt, never stored.
const system =
  "You are a helpful assistant. Use a tool when it helps, then answer in one short sentence."

// How many times one turn may call the model before it gives up.
const MAX_STEPS = 5

// The agent: its tools, its prompt, a hook for each tool call, and the loop of one turn.
const assistant = agent("assistant")
  .system(system)
  .tools(tools)
  .on("ToolStarted", ({ step, toolName }) =>
    Effect.flatMap(Chat, (chat) => chat.status(\`step \${step}: \${toolName}\`)),
  )
  .use(
    // One turn as a loop over steps: build the prompt, call the model, run any calls, take any steers.
    customLoop({ maxSteps: MAX_STEPS }, function* (step) {
      for (let n = 1; n <= MAX_STEPS; n++) {
        const prompt = yield* step.assemblePrompt()
        const reply = yield* step.infer(prompt)
        if (reply.calls.length === 0) return yield* step.finish("completed", reply.text)

        // Run each tool call and store its result. A failure is an answer the model reads.
        yield* step.executeTools(reply.calls)

        // Messages you sent while it worked steer it: they join this turn before the model is asked again.
        // At the last step there is no next call to see them: they wait for a turn of their own.
        if (n < MAX_STEPS) yield* step.drainSteers()
      }
      return yield* step.finish("step-cap", \`I stopped after \${MAX_STEPS} steps.\`)
    }),
  )

// One turn: run the agent on your message, and every one that waited behind it.
const turn = (message) =>
  Effect.gen(function* () {
    const chat = yield* Chat
    const waiting = yield* chat.drain
    const result = yield* interpretAgent(assistant, {
      message,
      messages: waiting,
      session: chat.session,
      drainSteers: chat.drain,
      onText: (piece) => chat.stream(piece),
    })
    return result.text
  })

// The program: it runs as long as the page is open.
const program = Effect.scoped(
  Effect.gen(function* () {
    const chat = yield* Chat
    const core = yield* Core

    // On boot: hook an event, to run code when it fires. Here, the chat's status line names each turn.
    yield* core.on(turnStartedEvent, ({ data }) => chat.status(\`turn \${data.turn}\`), {
      name: "boot",
      wait: true,
    })

    // Then, on each message you send: one turn, in order.
    yield* Stream.runForEach(chat.messages, (message) =>
      turn(message).pipe(
        Effect.flatMap((text) => chat.reply(text)),
        Effect.catch((error) => chat.fail(error)),
      ),
    )
  }),
)

// Run it: give the program the modules it asks for. Each can use the ones given after it.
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

/** Everything before the editable program. */
export const HEADER = `${IMPORTS}\n\n`

/** The whole file as the learner reads it. */
export const documentOf = (agent: string): string => `${HEADER}${agent}\n`

/**
 * The same file as a module a test can compile and run: the turn's message is
 * typed, and `pane` and `model` are the parameters of `run`, which returns
 * `main`. No cast is needed: `defineTool` and `agent` carry every tool's type.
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
