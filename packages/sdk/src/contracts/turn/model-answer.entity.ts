import { Schema } from "effect"

/**
 * A piece of a tool call's parameters as the model writes them (`modelAnswer`'s `onToolParams`): the call's id and the
 * tool's name, as the call will be stored, and the text that came, a piece of its JSON. A host may show a call
 * while it streams; what is stored is the call whole.
 *
 * @public
 */
export interface ToolParamsPiece {
  readonly id: string
  readonly name: string
  readonly delta: string
}

/**
 * A tool call as the model begins streaming its arguments (`modelAnswer`'s `onToolStart`): the call's id and the
 * tool's name, announced on `tool-params-start` before the first parameter delta arrives.
 *
 * @public
 */
export interface ToolCallStart {
  readonly id: string
  readonly name: string
}

/**
 * A model's stream reported an error part-way: an answer cut by one is no
 * answer, and nothing of it is stored. `message` is the error's own.
 *
 * @public
 */
export class ModelAnswerFailed extends Schema.TaggedError<ModelAnswerFailed>()("ModelAnswerFailed", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
