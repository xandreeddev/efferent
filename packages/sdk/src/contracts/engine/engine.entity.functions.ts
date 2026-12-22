import { Option, Predicate, Result } from "effect"
import { Tool, Toolkit } from "effect/ai"
import type { Usage } from "@xandreed/core"
import { hostNote } from "../memory/memory.entity.functions.js"
import { DEFAULT_MAX_STEPS } from "./engine.entity.js"
import type {
  AgentDefinition,
  DefineAgentWithoutTools,
  DefineAgentWithSkills,
  DefineAgentWithTools,
} from "./engine.entity.js"

const checkedMaxSteps = (maxSteps: number | undefined): Result.Result<number, string> => {
  const steps = maxSteps ?? DEFAULT_MAX_STEPS
  return Number.isInteger(steps) && steps >= 1
    ? Result.succeed(steps)
    : Result.fail(`defineAgent requires maxSteps to be a whole number of 1 or more; it was given ${String(maxSteps)}`)
}

const checkedName = (name: string | undefined): Result.Result<Option.Option<string>, string> => {
  if (name === undefined) return Result.succeed(Option.none())
  const trimmed = name.trim()
  return trimmed.length > 0 && trimmed.length <= 120
    ? Result.succeed(Option.some(trimmed))
    : Result.fail("defineAgent name, when given, must be 1 to 120 non-whitespace characters")
}

/**
 * Format an optional host `stepCapNote` as a user-role `[Host note: …]` message without double-wrapping a note already
 * framed with `hostNote`.
 *
 * @public
 */
export const stepCapNoteText = (note: string): string =>
  note.startsWith("[Host note:") ? note : hostNote(note)

/**
 * Accumulate reported token `Usage` across multiple model steps in one turn.
 *
 * @public
 */
export const mergeUsage = (
  prior: Option.Option<Usage>,
  next: Option.Option<Usage>,
): Option.Option<Usage> =>
  Option.match(next, {
    onNone: () => prior,
    onSome: (reported) => Option.match(prior, {
      onNone: () => Option.some(reported),
      onSome: (sum) => {
        const cached = (sum.cachedInputTokens ?? 0) + (reported.cachedInputTokens ?? 0)
        return Option.some({
          inputTokens: sum.inputTokens + reported.inputTokens,
          outputTokens: sum.outputTokens + reported.outputTokens,
          ...(sum.cachedInputTokens === undefined && reported.cachedInputTokens === undefined
            ? {}
            : { cachedInputTokens: cached }),
        })
      },
    }),
  })

/**
 * Define an engine-independent agent (`ADR 0053`): its instructions, typed `Toolkit` or progressive `SkillSet`,
 * `maxSteps` bound, and optional `stepCapNote`. Returns a pure `AgentDefinition` value that can run unchanged on
 * `kernelEngine`, a custom host loop, or an external framework adapter via `bridgeAgent` / `promiseToolsOf`.
 *
 * @public
 */
export function defineAgent<Tools extends Record<string, Tool.Any>>(
  options: DefineAgentWithTools<Tools>,
): AgentDefinition<Tools>
export function defineAgent<Tools extends Record<string, Tool.Any>>(
  options: DefineAgentWithSkills<Tools>,
): AgentDefinition<Tools>
export function defineAgent(
  options: DefineAgentWithoutTools,
): AgentDefinition<Toolkit.Tools<typeof Toolkit.empty>>
export function defineAgent<Tools extends Record<string, Tool.Any>>(
  options: DefineAgentWithTools<Tools> | DefineAgentWithSkills<Tools> | DefineAgentWithoutTools,
): AgentDefinition<Tools> | AgentDefinition<Toolkit.Tools<typeof Toolkit.empty>> {
  if (!Predicate.isString(options.instructions)) {
    return Result.getOrThrowWith(Result.fail("defineAgent requires instructions as a string"), (msg) => new Error(msg))
  }
  if (options.tools !== undefined && options.skills !== undefined) {
    return Result.getOrThrowWith(
      Result.fail("defineAgent accepts either tools or skills, never both: pass base tools as skills(baseTools, ...)"),
      (msg) => new Error(msg),
    )
  }
  const name = Result.getOrThrowWith(checkedName(options.name), (msg) => new Error(msg))
  const maxSteps = Result.getOrThrowWith(checkedMaxSteps(options.maxSteps), (msg) => new Error(msg))
  const stepCapNote = options.stepCapNote === undefined || options.stepCapNote.trim().length === 0
    ? Option.none<string>()
    : Option.some(options.stepCapNote.trim())

  if (options.skills !== undefined) {
    const skillSource = options.skills
    const systemPrompt = options.instructions.length === 0
      ? skillSource.catalogue
      : `${options.instructions}\n\n${skillSource.catalogue}`
    return {
      name,
      instructions: options.instructions,
      systemPrompt,
      offered: (records) => skillSource.offered(records),
      maxSteps,
      stepCapNote,
    }
  }

  if (options.tools !== undefined) {
    const toolkit = options.tools
    return {
      name,
      instructions: options.instructions,
      systemPrompt: options.instructions,
      offered: () => toolkit,
      maxSteps,
      stepCapNote,
    }
  }

  return {
    name,
    instructions: options.instructions,
    systemPrompt: options.instructions,
    offered: () => Toolkit.empty,
    maxSteps,
    stepCapNote,
  }
}
