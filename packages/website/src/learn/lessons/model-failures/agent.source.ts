// The one source of truth for lesson 14's agent.ts: the base program (lesson
// 2's, on the SDK's reactLoop) with every model call run under a plan. Three
// pieces change: a `plan` is declared above the agent, Effect's `ExecutionPlan`,
// whose steps provide the model you picked and a spare; `main` replaces
// `nativeStepBackend` with `streamStepBackend((stream) => stream.pipe(planned(plan)))`;
// and `main` provides no model at the bottom, since the plan gives one to each
// call. The page shows IMPORTS (read-only, folded) above the code the learner
// edits; program.test.ts compiles and runs this exact text.
import { BASE_AGENT, IMPORTS as BASE_IMPORTS, replaced, typedModule } from "../base/agent.source.ts"

/** What this lesson replaces in the base's imports, as `[from, to]`: Effect's plan and schedule, and the SDK's names for a planned backend. */
export const REPLACED_IMPORTS: ReadonlyArray<readonly [string, string]> = [
  ['import { Effect, Stream } from "effect"', 'import { Effect, ExecutionPlan, Schedule, Stream } from "effect"'],
  [
    `import {
  agent,
  inProcessJournal,
  interpretAgent,
  nativeStepBackend,
  reactLoop,
  sessions,
} from "@xandreed/sdk"`,
    `import {
  agent,
  inProcessJournal,
  interpretAgent,
  planned,
  reactLoop,
  retryable,
  sessions,
  streamStepBackend,
} from "@xandreed/sdk"`,
  ],
]

/** Where the plan goes: after the step limit, above the agent that uses it. */
const STEP_LIMIT = "const MAX_STEPS = 5\n\n"

/** The plan: the lesson's subject, one comment per field. */
export const PLAN = `// The plan for every model call: a list of steps. Each step provides a model and says how often
// to try it. When a step gives up, the call goes to the next step.
const plan = ExecutionPlan.make(
  {
    // The model you picked. The page makes it fail as failures.ts says.
    provide: model,
    // Up to three tries on this step, the first one included.
    attempts: 3,
    // How long to wait before the next try.
    schedule: Schedule.spaced("1 second"),
    // Which failures are worth another try: a rate limit, a provider's own error, a lost
    // connection. Any other failure goes to the next step at once.
    while: retryable,
  },
  // The spare: a second Echo, given by the page, tried once.
  { provide: spare },
)

`

/** The base's backend line in main. */
export const BACKEND_LINE = "  Effect.provide(nativeStepBackend), // runs each step of the agent on the kernel below\n"

/** The backend that runs every model call's stream under the plan. */
export const PLANNED_BACKEND = `  // Run every model call's stream under the plan: the model is whichever the plan's step provides.
  // planned holds one rule of its own: once a word of an answer was shown, a failure is final.
  Effect.provide(streamStepBackend((stream) => stream.pipe(planned(plan)))),
`

/** The base's comment on what the page gives. */
const PAGE_COMMENT = "// `pane` and `model` come from the page: the chat on the right, and the model you picked.\n"

/** This lesson's: the page gives a spare too. */
export const SPARE_COMMENT = `// \`pane\`, \`model\` and \`spare\` come from the page: the chat on the right, the model you picked,
// and a second Echo.
`

/** The base's last line of main: the model you picked. */
const PROVIDE_MODEL = "  Effect.provide(model), // the model you picked\n"

/** This lesson's: no model is given to the program, the plan gives one to each call. */
export const NO_MODEL = "  // No model here: the plan provides one to each model call.\n"

/** What this lesson replaces in the base's program, as `[from, to]`. program.test.ts fails when the base no longer holds one. */
export const REPLACED: ReadonlyArray<readonly [string, string]> = [
  [STEP_LIMIT, `${STEP_LIMIT}${PLAN}`],
  [BACKEND_LINE, PLANNED_BACKEND],
  [PAGE_COMMENT, SPARE_COMMENT],
  [PROVIDE_MODEL, NO_MODEL],
]

/** Read-only: what the program imports. */
export const IMPORTS = replaced(BASE_IMPORTS, REPLACED_IMPORTS)

/** What the learner edits: the base program, its model calls asked for under a plan. */
export const DEFAULT_AGENT = replaced(BASE_AGENT, REPLACED)

/** Everything before the editable program. */
export const HEADER = `${IMPORTS}\n\n`

/** The whole file as the learner reads it. */
export const documentOf = (agent: string): string => `${HEADER}${agent}\n`

/**
 * The same file as a module a test can compile and run, as the base's: `spare` is a parameter of `run` beside
 * `pane` and `model`, a model as `model` is. `run` still states that its program needs nothing more, so a plan
 * whose steps provide no model, or a backend that is not planned while main provides none, does not compile.
 */
export const moduleOf = (agent: string): string =>
  typedModule(IMPORTS, agent).replace(
    "model: Layer.Layer<LanguageModel.LanguageModel>)",
    "model: Layer.Layer<LanguageModel.LanguageModel>, spare: Layer.Layer<LanguageModel.LanguageModel>)",
  )
