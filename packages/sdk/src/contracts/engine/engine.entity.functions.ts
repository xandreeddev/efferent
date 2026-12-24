import { Option, Predicate, Result } from "effect"
import { Tool, Toolkit } from "effect/ai"
import type { Usage } from "@xandreed/core"
import { hostNote } from "../memory/memory.entity.functions.js"
import { DEFAULT_MAX_STEPS } from "./engine.entity.js"
import type {
  AgentDefinition,
  CheckedLoopOptions,
  DefineAgentWithoutTools,
  DefineAgentWithSkills,
  DefineAgentWithTools,
  LoopOptions,
} from "./engine.entity.js"

const checkedMaxSteps = (maxSteps: number | undefined): Result.Result<number, string> => {
  const steps = maxSteps ?? DEFAULT_MAX_STEPS
  return Number.isInteger(steps) && steps >= 1
    ? Result.succeed(steps)
    : Result.fail(`loop maxSteps must be a whole number of 1 or more; it was given ${String(maxSteps)}`)
}

const checkedName = (name: string | undefined): Result.Result<Option.Option<string>, string> => {
  if (name === undefined) return Result.succeed(Option.none())
  const trimmed = name.trim()
  return trimmed.length > 0 && trimmed.length <= 120
    ? Result.succeed(Option.some(trimmed))
    : Result.fail("defineAgent name, when given, must be 1 to 120 non-whitespace characters")
}

/**
 * Validate `LoopOptions` where a loop module (`kernelEngine(options)` or `bridgeAgent(agent, options)`) is constructed.
 *
 * @public
 */
export const checkedLoopOptions = (options: LoopOptions = {}): CheckedLoopOptions => {
  if (options.system !== undefined && !Predicate.isString(options.system)) {
    return Result.getOrThrowWith(Result.fail("loop system option, when given, must be a string"), (msg) => new Error(msg))
  }
  const maxSteps = Result.getOrThrowWith(checkedMaxSteps(options.maxSteps), (msg) => new Error(msg))
  const trimmedSys = options.system === undefined ? "" : options.system.trim()
  const system = trimmedSys.length === 0 ? Option.none<string>() : Option.some(trimmedSys)
  const stepCapNote = options.stepCapNote === undefined || options.stepCapNote.trim().length === 0
    ? Option.none<string>()
    : Option.some(options.stepCapNote.trim())
  const promptParts = options.promptParts === undefined ? Option.none() : Option.some(options.promptParts)
  return { system, promptParts, maxSteps, stepCapNote }
}

/**
 * Assemble the loop's fixed, cache-stable `system` prompt from the loop's base `system` text, the agent's optional
 * skill `catalogue`, and any `promptParts` `catalogue`, avoiding duplicate sections and returning `Option.none()` when
 * none is present.
 *
 * @public
 */
export const composeSystemPrompt = (parts: {
  readonly system?: Option.Option<string> | string
  readonly skillCatalogue?: Option.Option<string>
  readonly promptCatalogue?: Option.Option<string>
}): Option.Option<string> => {
  const base = typeof parts.system === "string"
    ? parts.system.trim()
    : parts.system === undefined
      ? ""
      : Option.getOrElse(parts.system, () => "").trim()
  const sections: Array<string> = []
  if (base.length > 0) sections.push(base)
  for (const extra of [parts.skillCatalogue, parts.promptCatalogue]) {
    if (extra !== undefined && Option.isSome(extra)) {
      const trimmed = extra.value.trim()
      if (trimmed.length > 0 && !sections.some((existing) => existing.includes(trimmed))) {
        sections.push(extra.value)
      }
    }
  }
  return sections.length === 0 ? Option.none() : Option.some(sections.join("\n\n"))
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
 * Define a pure, portable agent harness (`ADR 0053`): only its optional `name` and its typed `Toolkit` or progressive
 * `SkillSet`. Prompts (`system` and progressive `promptParts`) and loop bounds (`maxSteps`, `stepCapNote`) belong to
 * the loop module (`kernelEngine(options)`).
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
  options?: DefineAgentWithoutTools,
): AgentDefinition<Toolkit.Tools<typeof Toolkit.empty>>
export function defineAgent<Tools extends Record<string, Tool.Any>>(
  options: DefineAgentWithTools<Tools> | DefineAgentWithSkills<Tools> | DefineAgentWithoutTools = {},
): AgentDefinition<Tools> | AgentDefinition<Toolkit.Tools<typeof Toolkit.empty>> {
  if (options.tools !== undefined && options.skills !== undefined) {
    return Result.getOrThrowWith(
      Result.fail("defineAgent accepts either tools or skills, never both: pass base tools as skills(baseTools, ...)"),
      (msg) => new Error(msg),
    )
  }
  const name = Result.getOrThrowWith(checkedName(options.name), (msg) => new Error(msg))

  if (options.skills !== undefined) {
    const skillSource = options.skills
    const catalogue = skillSource.catalogue.trim().length === 0
      ? Option.none<string>()
      : Option.some(skillSource.catalogue)
    return {
      name,
      toolkit: skillSource.toolkit ?? skillSource.offered([]),
      catalogue,
      offered: (records) => skillSource.offered(records),
    }
  }

  if (options.tools !== undefined) {
    const toolkit = options.tools
    return {
      name,
      toolkit,
      catalogue: Option.none(),
      offered: () => toolkit,
    }
  }

  return {
    name,
    toolkit: Toolkit.empty,
    catalogue: Option.none(),
    offered: () => Toolkit.empty,
  }
}
