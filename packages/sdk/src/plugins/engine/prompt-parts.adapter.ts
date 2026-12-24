import { Effect, Layer, Option, Result, Schema } from "effect"
import { Tool, Toolkit } from "effect/ai"
import type { Prompt } from "effect/ai"
import type { StoredEvent } from "@xandreed/core"
import {
  noPromptPartNamed,
  promptPartCatalogue,
  promptPartsProblem,
  promptPartsTailNote,
} from "../../contracts/engine/prompt-part.entity.functions.js"
import { LOAD_PROMPT_PART, LoadedPromptPart } from "../../contracts/engine/prompt-part.entity.js"
import type { PromptPart, PromptPartLoaderTool, PromptPartSource } from "../../contracts/engine/prompt-part.entity.js"
import { Memory } from "../../contracts/memory/memory.port.js"
import { SentWhole } from "../../contracts/turn/sent-whole.port.js"
import { runCheckedTool } from "../../contracts/turn/tool-call.entity.functions.js"

/**
 * The tool that loads a modular prompt part on demand mid-turn (`ADR 0053`). Marked `SentWhole` so pointer-clipping
 * memories (`flatMemoryWith`) keep loaded prompt instructions intact.
 *
 * @public
 */
export const LoadPromptPart = Tool.make(LOAD_PROMPT_PART, {
  description:
    "Load a prompt part: returns that part's instructions so you can follow them in this conversation. Call loadPromptPart before you handle a topic a prompt part covers when its instructions are not already shown. Loading one again returns its instructions again.",
  parameters: Schema.Struct({
    part: Schema.String.annotate({ description: "The prompt part's name." }),
  }),
  success: LoadedPromptPart,
  failure: Schema.String,
  failureMode: "return",
}).annotate(SentWhole, true)

const promptLoaderToolkit = Toolkit.make(LoadPromptPart)

/**
 * Modular progressive prompt bundle (`promptParts(...)`, `ADR 0053`): pass directly to
 * `kernelEngine({ system, promptParts })` or `bridgeAgent(agent, { system, promptParts })`, or compose `catalogue`,
 * `toolkit`, `handlers`, and `withMemory` directly in a custom `modelAnswer` / `callTool` loop.
 *
 * @public
 */
export interface PromptPartSet extends PromptPartSource {
  /** Toolkit containing `LoadPromptPart`, for hosts composing a custom loop by hand. */
  readonly toolkit: typeof promptLoaderToolkit
  /** Handler layer for `LoadPromptPart`, for hosts composing a custom loop by hand. */
  readonly handlers: Layer.Layer<Tool.HandlersFor<typeof promptLoaderToolkit.tools>>
  /** Pure computation of the step's auto-loaded partial prompt + compaction reload note. */
  readonly tailNote: (
    history: ReadonlyArray<StoredEvent>,
    context?: ReadonlyArray<Prompt.MessageEncoded>,
  ) => Option.Option<string>
  /**
   * `Memory` wrapper (`ADR 0005`, passing `memoryWrapperConformance`) for custom loops: appends matching partial
   * prompts (and any reload note for compacted `loadPromptPart` results) at the end of `memory.context(session)`
   * without storing them or disturbing cached prefixes.
   */
  readonly withMemory: <E, R>(memory: Layer.Layer<Memory, E, R>) => Layer.Layer<Memory, E, R>
}

/**
 * Bundle modular `PromptPart`s (`ADR 0053`) so a loop keeps a small, cache-stable base `system` prompt, auto-loads
 * partial prompts matching `(history, request)` at the prompt tail, and offers `loadPromptPart` so the agent can pull
 * deeper prompt sections mid-turn whenever needed.
 *
 * @public
 */
export const promptParts = (...list: ReadonlyArray<PromptPart>): PromptPartSet => {
  Result.getOrThrowWith(promptPartsProblem(list), (problem) => new Error(problem))
  const handlers = promptLoaderToolkit.toLayer({
    loadPromptPart: ({ part }) =>
      Option.match(Option.fromNullishOr(list.find((one) => one.id === part)), {
        onNone: () => Effect.fail(noPromptPartNamed(part, list)),
        onSome: (found) => Effect.succeed({ part: found.id, instructions: found.instructions }),
      }),
  })
  const loaderTool: PromptPartLoaderTool = {
    name: LoadPromptPart.name,
    description: Tool.getDescription(LoadPromptPart) ?? "",
    parametersJsonSchema: Tool.getJsonSchema(LoadPromptPart),
    tool: LoadPromptPart,
    run: (call, turn) =>
      Effect.flatMap(
        promptLoaderToolkit.pipe(Effect.provide(handlers)),
        (kit) => runCheckedTool(kit, call, turn),
      ),
  }
  return {
    parts: list,
    catalogue: promptPartCatalogue(list),
    loaderTool,
    toolkit: promptLoaderToolkit,
    handlers,
    tailNote: (history, context) => promptPartsTailNote(list, history, context),
    withMemory: (below) =>
      Layer.effect(
        Memory,
        Effect.map(Memory, (memory) =>
          Memory.of({
            context: Effect.fnUntraced(function* (session) {
              const context = yield* memory.context(session)
              const history = yield* session.journal
              return Option.match(promptPartsTailNote(list, history, context), {
                onNone: () => context,
                onSome: (note) => [...context, { role: "user" as const, content: note }],
              })
            }),
          })),
      ).pipe(Layer.provide(below)),
  }
}
