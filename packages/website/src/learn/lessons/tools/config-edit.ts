// Lesson 2's controls and experiments edit the learner's code in place, so
// the code and the controls never disagree. A line the learner rewrote
// beyond recognition is left alone (None) rather than guessed at.
import { Option } from "effect"

const stepsLine = /(const MAX_STEPS = )(\d+)/

/** How many times one turn may call the model. */
export const readMaxSteps = (agent: string): Option.Option<number> =>
  Option.map(Option.fromNullishOr(stepsLine.exec(agent)?.[2]), Number)

export const writeMaxSteps = (agent: string, steps: number): Option.Option<string> =>
  stepsLine.test(agent) && Number.isInteger(steps) && steps >= 1
    ? Option.some(agent.replace(stepsLine, (_all, head: string) => `${head}${steps}`))
    : Option.none()

/** Replace one exact piece of code, or None when it is not there. */
const swap = (from: string | RegExp, to: string) => (source: string): Option.Option<string> =>
  (typeof from === "string" ? source.includes(from) : from.test(source)) ? Option.some(source.replace(from, to)) : Option.none()

/** The calculator's answer, as tools.ts computes it. */
const ANSWER = `    return { "+": a + b, "-": a - b, "*": a * b, "/": a / b }[op]`

/** The calculator fails, whatever it is asked: the model reads the failure as its answer. */
export const brokenCalculator = swap(
  /  execute: function\* \(\{ a, op, b \}, ctx\) \{[\s\S]*?\}\[op\]\n  \},\n/,
  `  execute: function* (_params, ctx) {\n    return yield* ctx.fail("the calculator is out of order")\n  },\n`,
)

/** The calculator takes four seconds: time to send a message while the turn works. */
export const slowCalculator = swap(
  ANSWER,
  `    yield* ctx.effect(Effect.sleep("4 seconds"))\n${ANSWER}`,
)

/** The turn no longer takes the messages sent while it works: they wait for their own turn. */
export const withoutSteering = swap(
  /\n\n\s*\/\/ Messages you sent while it worked steer it[^\n]*\n[^\n]*\n\s*if \(n < MAX_STEPS\) yield\* step\.drainSteers\(\)/,
  "",
)
