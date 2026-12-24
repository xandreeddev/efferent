// The base program: lesson 2's agent.ts with its hand-written `customLoop`
// replaced by the SDK's built-in `reactLoop({ maxSteps: MAX_STEPS })`, which
// lowers into the exact same five step operations (`assemblePrompt`, `infer`,
// `executeTools`, `drainSteers`, `finish`). It is no lesson and has no page:
// later lessons derive their agent.ts from this text by replacing named
// pieces, so each shows its own idea over the same short agent definition.
// program.test.ts checks that lesson 2's text still holds every piece replaced
// here, compiles this text, and runs it beside lesson 2's.
import { DEFAULT_AGENT as TOOLS_AGENT, IMPORTS as TOOLS_IMPORTS } from "../tools/agent.source.ts"

/** Lesson 2's hand-written `customLoop` over the five step operations. */
const CUSTOM_LOOP = `  .loop(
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
  )`

/** The same loop as the SDK's built-in topology. */
const REACT_LOOP = `  .loop(reactLoop({ maxSteps: MAX_STEPS }))`

/** Lesson 2's `return result.text` at the end of `turn`. */
const RETURN_TEXT = `    return result.text`

/** When `reactLoop` hits `MAX_STEPS`, say so in the same words lesson 2's `customLoop` used. */
const RETURN_WITH_STEP_CAP = `    return result.outcome === "step-cap" ? \`I stopped after \${MAX_STEPS} steps.\` : result.text`

/** What `reactLoop` replaces in lesson 2's program, as `[from, to]`: each `from` is in lesson 2's text once. */
export const KERNEL_FUNCTIONS: ReadonlyArray<readonly [string, string]> = [
  [CUSTOM_LOOP, REACT_LOOP],
  [RETURN_TEXT, RETURN_WITH_STEP_CAP],
]

/** What changes in lesson 2's imports, as `[from, to]`: `customLoop` goes, `reactLoop` comes. */
export const KERNEL_IMPORTS: ReadonlyArray<readonly [string, string]> = [
  [
    `import {
  agent,
  customLoop,
  inProcessJournal,
  interpretAgent,
  nativeStepBackend,
  sessions,
} from "@xandreed/sdk"`,
    `import {
  agent,
  inProcessJournal,
  interpretAgent,
  nativeStepBackend,
  reactLoop,
  sessions,
} from "@xandreed/sdk"`,
  ],
]

/**
 * A text with named pieces replaced, each `from` by its `to`, in order. A lesson that derives its text with this
 * has a test that the text it starts from holds every `from`: a piece that is missing would be left as it was,
 * and the lesson would show the wrong program.
 */
export const replaced = (text: string, pairs: ReadonlyArray<readonly [string, string]>): string =>
  pairs.reduce((all, [from, to]) => all.replace(from, to), text)

/** Lesson 2's program on `reactLoop`. */
export const withKernelFunctions = (agent: string): string => replaced(agent, KERNEL_FUNCTIONS)

/** Read-only: what the base program imports. */
export const IMPORTS = replaced(TOOLS_IMPORTS, KERNEL_IMPORTS)

/** The base program: what later lessons start from. */
export const BASE_AGENT = withKernelFunctions(TOOLS_AGENT)

/** Everything before the editable program. */
export const HEADER = `${IMPORTS}\n\n`

/** The whole file as a learner would read it. */
export const documentOf = (agent: string): string => `${HEADER}${agent}\n`

/**
 * A program on the base as a module a test can compile and run, under the imports given: the turn's message is
 * typed, and `pane` and `model` are the parameters of `run`, which returns `main` and states that the program
 * needs nothing more: a module `main` was not given is a compile error. Nothing else needs a type or cast.
 */
export const typedModule = (imports: string, agent: string): string => `${imports.replace('import { Chat, chatOn } from "./chat.ts"', 'import { Chat, chatOn } from "./chat.ts"\nimport type { ChatPane } from "./chat.ts"')}
import type { Layer } from "effect"
import type { LanguageModel } from "effect/ai"

export const run = (pane: ChatPane, model: Layer.Layer<LanguageModel.LanguageModel>): Effect.Effect<unknown, unknown> => {
${agent.replace("const turn = (message) =>", "const turn = (message: string) =>")}
  return main
}
`

/** The base program as a module a test can compile and run. */
export const moduleOf = (agent: string): string => typedModule(IMPORTS, agent)
