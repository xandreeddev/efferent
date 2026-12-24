// The one source of truth for lesson 21's agent.ts: derived from the base
// program by replacing the inline system text, step limit and hand-wired turn
// loop with `AgentEngine.run(assistant, …)` over definition.ts's capability
// definition and engine.ts's configured loop module (`engineLive`).
import { BASE_AGENT, IMPORTS as BASE_IMPORTS, replaced, typedModule } from "../base/agent.source.ts"

/** What this lesson replaces in the base's imports, as `[from, to]`. */
export const REPLACED_IMPORTS: ReadonlyArray<readonly [string, string]> = [
  [
    'import { LanguageModel, Prompt } from "effect/ai"\n',
    "",
  ],
  [
    'import { Core, kernel, Sessions, turnStartedEvent, userMessage } from "@xandreed/core"',
    'import { Core, kernel, turnStartedEvent } from "@xandreed/core"',
  ],
  [
    'import { callTool, inProcessJournal, Memory, modelAnswer, sessions } from "@xandreed/sdk"',
    'import { AgentEngine, inProcessJournal, sessions } from "@xandreed/sdk"',
  ],
  [
    'import { tools, toolsLive } from "./tools.ts"',
    'import { assistant } from "./definition.ts"\nimport { engineLive } from "./engine.ts"\nimport { skillSet, unitsLive } from "./skills.ts"\nimport { toolsLive } from "./tools.ts"',
  ],
]

const BASE_TURN_SECTION = `// The system text: code, sent first in every prompt, never stored.
const system =
  "You are a helpful assistant. Use a tool when it helps, then answer in one short sentence."

// How many times one turn may call the model before it gives up.
const MAX_STEPS = 5

// One turn: a loop. The model answers, or asks for tools; their results are stored,
// and the model is asked again.
const turn = (message) =>
  Effect.scoped(
    Effect.gen(function* () {
      const chat = yield* Chat
      const sessions = yield* Sessions
      const memory = yield* Memory
      const model = yield* LanguageModel.LanguageModel
      const toolkit = yield* tools

      const session = yield* sessions.open(chat.session)
      // Store your message, and every one that waited behind it: this turn answers them all.
      const waiting = yield* chat.drain
      for (const text of [message, ...waiting]) {
        yield* session.append(userMessage(text))
      }

      for (let step = 1; step <= MAX_STEPS; step++) {
        const history = yield* memory.context(session)
        const prompt = Prompt.make([{ role: "system", content: system }, ...history])

        // Ask the model, with the tools offered but not run: this loop runs the calls. A call the
        // model got wrong comes through as it is ("deferred"), so it can be answered as a failure.
        // modelAnswer reads the stream for this turn: it shows each piece as it arrives, and stores
        // the answer with the calls it made and what it cost.
        const answer = yield* modelAnswer(
          model.streamText({
            prompt,
            toolkit,
            disableToolCallResolution: true,
            toolCallValidation: "deferred",
          }),
          session,
          { onText: (piece) => chat.stream(piece) },
        )
        // No call: the turn is done.
        if (answer.toolCalls.length === 0) return answer.text

        // callTool runs each call in this turn and stores its result. A tool that fails, or a call
        // the model got wrong, is an answer too: the model reads it and goes on.
        for (const call of answer.toolCalls) {
          yield* chat.status(\`step \${step}: \${call.name}\`)
          yield* callTool(toolkit, call, session)
        }

        // Messages you sent while it worked steer it: they join this turn before the model is asked again.
        // At the last step there is no next call to see them: they wait for a turn of their own.
        if (step < MAX_STEPS) {
          const steers = yield* chat.drain
          for (const steer of steers) {
            yield* session.append(userMessage(steer))
          }
        }
      }
      return \`I stopped after \${MAX_STEPS} steps.\`
    }),
  )`

const ENGINE_TURN_SECTION = `// One turn: hand the agent's definition and the user's message to the configured loop module.
const turn = (message) =>
  Effect.gen(function* () {
    const chat = yield* Chat
    const engine = yield* AgentEngine
    const waiting = yield* chat.drain
    const text = [message, ...waiting].join("\\n")
    const result = yield* engine.run(assistant, {
      message: text,
      session: chat.session,
      onText: (piece) => chat.stream(piece),
      around: (run, call) => Effect.andThen(chat.status(\`tool: \${call.name}\`), run),
    })
    return result.text
  })`

const TOOLS_LINE = "  Effect.provide(toolsLive), // what each tool does when it is called\n"

const PORTABLE_LAYERS = `  Effect.provide(engineLive), // the loop module: swap engine.ts without changing definition.ts
  Effect.provide(toolsLive), // what each tool does when it is called
  Effect.provide(unitsLive), // what the units skill's tool does, loaded or not
  Effect.provide(skillSet.handlers), // what loadSkill does: it answers a skill's instructions
`

/** What this lesson replaces in the base's program, as `[from, to]`. */
export const REPLACED: ReadonlyArray<readonly [string, string]> = [
  [BASE_TURN_SECTION, ENGINE_TURN_SECTION],
  [TOOLS_LINE, PORTABLE_LAYERS],
]

/** Read-only: what the program imports. */
export const IMPORTS = replaced(BASE_IMPORTS, REPLACED_IMPORTS)

/** What the learner edits: the turn over AgentEngine and main's layer composition. */
export const DEFAULT_AGENT = replaced(BASE_AGENT, REPLACED)

/** Everything before the editable program. */
export const HEADER = `${IMPORTS}\n\n`

/** The whole file as the learner reads it. */
export const documentOf = (agent: string): string => `${HEADER}${agent}\n`

/** The same file as a module a test can compile and run. */
export const moduleOf = (agent: string): string =>
  typedModule(`import type { LanguageModel } from "effect/ai"\n${IMPORTS}`, agent)
