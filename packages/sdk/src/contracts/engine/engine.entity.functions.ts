import { Option } from "effect"
import type { Usage } from "@xandreed/core"
import { hostNote } from "../memory/memory.entity.functions.js"

/**
 * Assemble the fixed, cache-stable `system` prompt from the agent's base `system` text, optional skill `catalogue`,
 * and any `promptParts` `catalogue`, avoiding duplicate sections and returning `Option.none()` when none is present.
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
