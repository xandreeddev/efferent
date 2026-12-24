import { Schema } from "effect"
import type { Effect, Option } from "effect"
import type { Tool } from "effect/ai"
import type { StoredEvent } from "@xandreed/core"
import type { RunningTurn } from "../turn/current-turn.port.js"
import type { ModelToolCall, ToolExecution } from "../turn/tool-call.entity.functions.js"

/**
 * A prompt part's name: lower-case words joined by hyphens (`socratic-hints`), at most 64 characters. The model writes
 * it to load the part on demand with `loadPromptPart`, and a journal keeps it in the call's stored result.
 *
 * @public
 */
export const PromptPartId = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/),
  Schema.isMaxLength(64),
).pipe(Schema.brand("PromptPartId"))
export type PromptPartId = typeof PromptPartId.Type

/**
 * The name of the tool that loads a prompt part on demand during a turn.
 *
 * @public
 */
export const LOAD_PROMPT_PART = "loadPromptPart"

/**
 * What `loadPromptPart` answers: the prompt part it loaded and that part's instructions, as the host wrote them.
 * Stored as the tool call's result (`SentWhole`) so `loadedPromptPartsOf` folds it from the journal.
 *
 * @public
 */
export const LoadedPromptPart = Schema.Struct({
  part: PromptPartId,
  instructions: Schema.String,
})
export type LoadedPromptPart = typeof LoadedPromptPart.Type

/**
 * Maximum characters of a prompt part's one-line summary in `promptPartCatalogue`.
 *
 * @public
 */
export const PROMPT_PART_SUMMARY_LIMIT = 200

/**
 * Conversation state handed to a `PromptPart`'s optional `match` predicate so partial prompts can auto-load from
 * conversation `history` and the current user `request` without mutating the cached base system prompt.
 *
 * @public
 */
export interface PromptPartMatchInput {
  readonly history: ReadonlyArray<StoredEvent>
  readonly request: string
}

/**
 * One modular section of a host's prompt (`ADR 0053`): `summary` is its fixed one-line entry in the loop's system
 * catalogue; `instructions` reach the model automatically at the prompt tail when `match` returns `true` for
 * `{ history, request }`, or on demand mid-turn when the model calls `loadPromptPart`.
 *
 * @public
 */
export interface PromptPart {
  readonly id: PromptPartId
  readonly summary: string
  readonly instructions: string
  readonly match: Option.Option<(input: PromptPartMatchInput) => boolean>
}

/**
 * Options for `definePromptPart` (`ADR 0053`).
 *
 * @public
 */
export interface PromptPartOptions {
  readonly id: string
  readonly summary: string
  readonly instructions: string
  readonly match?: (input: PromptPartMatchInput) => boolean
}

/**
 * Engine-ready descriptor and runner (`R = never, E = never`) for `loadPromptPart`, carried by `PromptPartSource` so
 * `contracts/engine` can execute `loadPromptPart` under `CurrentTurn` without importing `plugins/engine`.
 *
 * @public
 */
export interface PromptPartLoaderTool {
  readonly name: string
  readonly description: string
  readonly parametersJsonSchema: unknown
  readonly tool?: Tool.Any
  readonly run: (call: ModelToolCall, turn: RunningTurn) => Effect.Effect<ToolExecution>
}

/**
 * Structural prompt-part bundle accepted by `kernelEngine({ promptParts })` and `bridgeAgent(agent, { promptParts })`:
 * any `PromptPartSet` built by `promptParts(...)` satisfies this shape without coupling `contracts/engine` to
 * `plugins/engine`.
 *
 * @public
 */
export interface PromptPartSource {
  readonly parts: ReadonlyArray<PromptPart>
  readonly catalogue: string
  readonly loaderTool: PromptPartLoaderTool
}
