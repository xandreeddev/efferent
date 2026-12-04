/**
 * Why a call's arguments never reach its tool: the failed result the model reads, a code a host can match beside the
 * words. `IncompleteArguments`: the text stops before it is whole JSON, as when the model's answer was cut mid-call.
 * `ArgumentsNotAnObject`: whole JSON that is no object, which no tool takes.
 */
export interface ArgumentsRefused {
  readonly error: "IncompleteArguments" | "ArgumentsNotAnObject"
  readonly message: string
}
