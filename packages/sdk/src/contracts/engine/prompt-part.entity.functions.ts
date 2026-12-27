import { Effect, Option, Predicate, Result, Schema } from "effect"
import { Toolkit } from "effect/ai"
import type { Prompt, Tool } from "effect/ai"
import type { StoredEvent } from "@xandreed/core"
import { hostNote, questionOf } from "../memory/memory.entity.functions.js"
import { runCheckedTool } from "../turn/tool-call.entity.functions.js"
import {
  LOAD_PROMPT_PART,
  LoadedPromptPart,
  PROMPT_PART_SUMMARY_LIMIT,
  PromptPartId,
} from "./prompt-part.entity.js"
import type { PromptPart, PromptPartLoaderTool, PromptPartOptions, PromptPartSource } from "./prompt-part.entity.js"

const decodeId = Schema.decodeUnknownOption(PromptPartId)
const decodeLoaded = Schema.decodeUnknownOption(LoadedPromptPart)

const NAME_SHOWN = 64

const shown = (text: unknown): string => {
  const written = typeof text === "string" ? text : String(text)
  if (written.length <= NAME_SHOWN) return JSON.stringify(written)
  const end = (written.charCodeAt(NAME_SHOWN - 1) & 0xfc00) === 0xd800 ? NAME_SHOWN - 1 : NAME_SHOWN
  return `${JSON.stringify(written.slice(0, end))} [… ${written.length - end} characters clipped]`
}

const checkedPart = (options: PromptPartOptions): Result.Result<PromptPart, string> =>
  Option.match(decodeId(options.id), {
    onNone: () =>
      Result.fail(
        `a prompt part's id is lower-case words joined by hyphens, at most 64 characters, such as "socratic-hints": ${shown(options.id)} is none`,
      ),
    onSome: (id) => {
      const summary = typeof options.summary === "string" ? options.summary.trim() : ""
      if (summary.length === 0 || summary.length > PROMPT_PART_SUMMARY_LIMIT || summary.includes("\n")) {
        return Result.fail(
          `the prompt part ${id} needs a summary of one line, 1 to ${PROMPT_PART_SUMMARY_LIMIT} characters: it is the part's line in the catalogue`,
        )
      }
      if (typeof options.instructions !== "string" || options.instructions.trim().length === 0) {
        return Result.fail(`the prompt part ${id} needs instructions: they are what loading it gives the model`)
      }
      if (options.match !== undefined && typeof options.match !== "function") {
        return Result.fail(`the prompt part ${id} match option, when given, must be a function ({ history, request }) => boolean`)
      }
      return Result.succeed({
        id,
        summary,
        instructions: options.instructions,
        match: Option.fromNullishOr(options.match),
      })
    },
  })

/**
 * Define one modular prompt section (`ADR 0053`): a name, a one-line `summary` shown in the loop's fixed system
 * catalogue, the full `instructions`, and an optional `match({ history, request })` predicate that auto-loads those
 * instructions at the prompt tail on matching turns while leaving the part loadable on demand via `loadPromptPart`.
 *
 * @public
 */
export const definePromptPart = (options: PromptPartOptions): PromptPart =>
  Result.getOrThrowWith(checkedPart(options), (problem) => new Error(problem))

/**
 * Validate a list of `PromptPart`s passed to `promptParts(...)`: requires at least one valid `PromptPart` and unique
 * ids.
 *
 * @public
 */
export const promptPartsProblem = (parts: ReadonlyArray<PromptPart>): Result.Result<void, string> => {
  if (parts.length === 0) {
    return Result.fail("promptParts needs at least one prompt part: promptParts(definePromptPart({ … }))")
  }
  for (const candidate of parts) {
    if (!Predicate.isObject(candidate)) {
      return Result.fail("a prompt part is made with definePromptPart({ id, summary, instructions, match? })")
    }
    const checked = checkedPart({
      id: candidate.id,
      summary: candidate.summary,
      instructions: candidate.instructions,
      ...(Option.isSome(candidate.match) ? { match: candidate.match.value } : {}),
    })
    if (Result.isFailure(checked)) return Result.fail(checked.failure)
  }
  const twice = parts.find((part, at) => parts.findIndex((other) => other.id === part.id) !== at)
  if (twice !== undefined) {
    return Result.fail(`two prompt parts are named ${twice.id}: a prompt part is loaded by its name`)
  }
  return Result.void
}

/**
 * Fixed system-prompt catalogue of modular prompt parts (`ADR 0053`): names every part once without depending on which
 * parts are currently active, so the loop's `system` message stays byte-identical across every turn for prompt caching.
 *
 * @public
 */
export const promptPartCatalogue = (parts: ReadonlyArray<PromptPart>): string =>
  [
    `You have prompt parts: detailed instructions you are not given until needed. Parts matching this request may appear in a host note; call ${LOAD_PROMPT_PART} with a part's name whenever you need another part's instructions.`,
    ...parts.map((part) => `- ${part.id}: ${part.summary}`),
  ].join("\n")

/**
 * Prompt parts loaded via `loadPromptPart` in `journal`, in the order first loaded, each once.
 *
 * @public
 */
export const loadedPromptPartsOf = (journal: ReadonlyArray<StoredEvent>): ReadonlyArray<PromptPartId> =>
  Array.from(
    new Set(
      journal.flatMap((event) => {
        const message = event.message
        if (message === undefined || message._tag !== "ToolResult" || message.name !== LOAD_PROMPT_PART || message.isFailure) {
          return []
        }
        return Option.match(decodeLoaded(message.result), {
          onNone: () => [],
          onSome: (result) => [result.part],
        })
      }),
    ),
  )

/**
 * Prompt parts whose `loadPromptPart` result is still present inside `context`.
 *
 * @public
 */
export const promptPartInstructionsIn = (context: ReadonlyArray<Prompt.MessageEncoded>): ReadonlyArray<PromptPartId> =>
  context
    .flatMap((message) => (message.role === "tool" ? message.content : []))
    .flatMap((part) =>
      part.type === "tool-result" && part.name === LOAD_PROMPT_PART && !part.isFailure
        ? Option.match(decodeLoaded(part.result), { onNone: () => [], onSome: (result) => [result.part] })
        : [])

/**
 * Prompt parts whose `match({ history, request })` predicate selects them for the current conversation `history` and
 * latest user `request`.
 *
 * @public
 */
export const matchedPromptPartsOf = (
  parts: ReadonlyArray<PromptPart>,
  history: ReadonlyArray<StoredEvent>,
): ReadonlyArray<PromptPart> => {
  const request = questionOf(history)
  return parts.filter((part) =>
    Option.match(part.match, {
      onNone: () => false,
      onSome: (predicate) => Boolean(predicate({ history, request })),
    }))
}

/**
 * Transient user-role `[Host note: …]` delivering prompt parts auto-selected from `(history, request)`. Placed at the
 * prompt tail so prior turns remain byte-identical in the provider's prompt cache.
 *
 * @public
 */
export const activePromptPartsNote = (parts: ReadonlyArray<PromptPart>): string =>
  [
    hostNote(`these prompt parts apply to this request: ${parts.map((part) => part.id).join(", ")}. Follow their instructions.`),
    ...parts.map((part) => `## ${part.id}\n${part.instructions}`),
  ].join("\n\n")

/**
 * Transient user-role `[Host note: …]` reminding the model of prompt parts it loaded earlier via `loadPromptPart` whose
 * tool results were compacted out of `context`.
 *
 * @public
 */
export const promptPartsReloadNote = (parts: ReadonlyArray<PromptPartId>): string =>
  hostNote(
    `these prompt parts were loaded earlier, and their instructions are no longer in this conversation: ${parts.join(", ")}. Call ${LOAD_PROMPT_PART} again with a part's name to read its instructions.`,
  )

/**
 * Failed tool result returned by `loadPromptPart` when `name` matches no configured `PromptPart`.
 *
 * @public
 */
export const noPromptPartNamed = (name: string, parts: ReadonlyArray<PromptPart>): string =>
  `No prompt part is named ${shown(name)}. The prompt parts are: ${parts.map((part) => part.id).join(", ")}.`

/**
 * Compute the combined transient tail note for `parts` given `history` and optional `context`:
 * 1. Auto-loads any `PromptPart` whose `match({ history, request })` returns `true` and whose instructions are not
 *    already in `context` via an earlier `loadPromptPart` call;
 * 2. Appends a compact reload reminder for any earlier `loadPromptPart` calls that memory compaction removed from
 *    `context` and that are not already auto-loaded on this step.
 *
 * @public
 */
export const promptPartsTailNote = (
  parts: ReadonlyArray<PromptPart>,
  history: ReadonlyArray<StoredEvent>,
  context?: ReadonlyArray<Prompt.MessageEncoded>,
): Option.Option<string> => {
  const held = context === undefined ? loadedPromptPartsOf(history) : promptPartInstructionsIn(context)
  const matched = matchedPromptPartsOf(parts, history).filter((part) => !held.includes(part.id))
  const matchedIds = new Set(matched.map((part) => part.id))
  const known = (id: PromptPartId) => parts.some((part) => part.id === id)
  const compacted = context === undefined
    ? []
    : loadedPromptPartsOf(history).filter((id) => known(id) && !held.includes(id) && !matchedIds.has(id))

  const notes: Array<string> = []
  if (matched.length > 0) notes.push(activePromptPartsNote(matched))
  if (compacted.length > 0) notes.push(promptPartsReloadNote(compacted))
  return notes.length === 0 ? Option.none() : Option.some(notes.join("\n\n"))
}

/**
 * Merge zero or more `PromptPartSource` bundles into a single deduplicated `PromptPartSource` without constructing any
 * `Layer` (`contracts/engine` stays pure), preserving `LoadPromptPart` validation and listing all merged part ids on
 * unknown part lookups.
 *
 * @public
 */
export const mergePromptPartSources = (
  sources: ReadonlyArray<PromptPartSource>,
): Option.Option<PromptPartSource> => {
  if (sources.length === 0) return Option.none()
  if (sources.length === 1) return Option.some(sources[0]!)

  const seen = new Set<PromptPartId>()
  const allParts: Array<PromptPart> = []
  for (const src of sources) {
    for (const part of src.parts) {
      if (!seen.has(part.id)) {
        seen.add(part.id)
        allParts.push(part)
      }
    }
  }
  Result.getOrThrowWith(promptPartsProblem(allParts), (problem) => new Error(problem))
  const template = sources[0]!.loaderTool
  const rawTool = template.tool

  const loaderTool: PromptPartLoaderTool = {
    name: template.name,
    description: template.description,
    parametersJsonSchema: template.parametersJsonSchema,
    ...(rawTool === undefined ? {} : { tool: rawTool }),
    run: (call, turn) => {
      if (rawTool === undefined) {
        return template.run(call, turn)
      }
      const typedTool = rawTool as Tool.Tool<
        typeof LOAD_PROMPT_PART,
        {
          readonly parameters: Schema.Struct<{ readonly part: typeof Schema.String }>
          readonly success: typeof LoadedPromptPart
          readonly failure: typeof Schema.String
          readonly failureMode: "return"
        }
      >
      const kit = Toolkit.make(typedTool)
      return Effect.flatMap(
        kit.toHandlers({
          loadPromptPart: ({ part }) =>
            Option.match(Option.fromNullishOr(allParts.find((one) => one.id === part)), {
              onNone: () => Effect.fail(noPromptPartNamed(part, allParts)),
              onSome: (found) => Effect.succeed({ part: found.id, instructions: found.instructions }),
            }),
        }),
        (handlersCtx) => Effect.flatMap(Effect.provide(kit, handlersCtx), (resolved) => runCheckedTool(resolved, call, turn)),
      )
    },
  }

  return Option.some({
    parts: allParts,
    catalogue: promptPartCatalogue(allParts),
    loaderTool,
  })
}
