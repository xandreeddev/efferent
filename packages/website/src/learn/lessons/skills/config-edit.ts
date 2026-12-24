// Lesson 10's experiments edit the learner's code in place, so the code and
// the buttons never disagree. A line the learner rewrote beyond recognition
// is left alone (None) rather than guessed at.
import { Option } from "effect"
import { INIT_SKILLS, UNITS_LINE } from "./agent.source.ts"

/** Replace one exact piece of code, or None when it is not there. */
const swap = (from: string, to: string) => (source: string): Option.Option<string> =>
  source.includes(from) ? Option.some(source.replace(from, () => to)) : Option.none()

/** `.init` when every tool is offered at every step and both skills' instructions are in the system text. */
export const INIT_ALWAYS_ON = `  // Every tool is offered at every step, and every skill's instructions go in the system text.
  .init({
    toolkit: skillSet.toolkit,
    prompts: { system: \`\${system}\\n\\n\${units.instructions}\\n\\n\${haiku.instructions}\` },
  })
`

/** agent.ts with everything always on: the instructions in the system text, and every tool offered from the first step. */
export const alwaysOn = swap(INIT_SKILLS, INIT_ALWAYS_ON)

/** `.init` when the catalogue is left out of the prompt. */
export const INIT_NO_CATALOGUE = `  // The catalogue is left out: nothing tells the model that it has skills, or what they are.
  .init({ skills: { ...skillSet, catalogue: "" }, prompts: { system } })
`

/** agent.ts whose system text has no catalogue: the skills are there, and the model is not told. */
export const noCatalogue = swap(INIT_SKILLS, INIT_NO_CATALOGUE)

/** What main says where the units skill's handlers were. */
export const NO_UNITS_LINE = "  // The units skill's handlers are not given here: nothing can run its tool.\n"

/** agent.ts whose main leaves out the units skill's handlers: the page runs it, and TypeScript would refuse it. */
export const noHandlers = swap(UNITS_LINE, NO_UNITS_LINE)
