// The wire of an OpenAI-compatible chat-completions endpoint (OpenAI, Gemini's OpenAI-compatible endpoint, the Vercel
// AI Gateway's `/v1/chat/completions`), the fields read of it. The learn track's gateway wire
// (`packages/website/src/learn/models/gateway-wire.ts`) is the shape this follows, read from DeepSeek V4.1 Flash on
// Baseten through the gateway on 2026-11-16: each chunk is `{ choices: [{ delta, finish_reason }], usage? }`; a delta
// holds `content` (text), `tool_calls` (a call's id and name in its first piece, its arguments as text across pieces,
// by `index`) and `reasoning` (the model's own thinking, not read); the last chunk holds `usage`, with `cost` and the
// cached input tokens when the gateway answers.
//
// An answer asked for whole (no `stream`) is one `chat.completion` object: `{ choices: [{ message, finish_reason }],
// usage }`, its message's `content` the text and its `tool_calls` each call whole. A user's message is its text, or,
// when it holds a file, a list of parts: `text`, `image_url` (`{ url }`: the image's address, or its bytes as a
// `data:` URL) and `file` (`{ filename, file_data }`: a PDF's bytes as a `data:` URL, the one file type chat
// completions take).
import { Effect, Option, Schema } from "effect"
import { WireCost, WireCount } from "../model-spend/model-spend.entity.js"

/** One part of a user's message that holds a file. */
export type WireContentPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image_url"; readonly image_url: { readonly url: string } }
  | { readonly type: "file"; readonly file: { readonly filename: string; readonly file_data: string } }

/** One message of the wire. */
export type WireMessage =
  | { readonly role: "system"; readonly content: string }
  | { readonly role: "user"; readonly content: string | ReadonlyArray<WireContentPart> }
  | { readonly role: "assistant"; readonly content: string | null; readonly tool_calls?: ReadonlyArray<WireCall> }
  | { readonly role: "tool"; readonly tool_call_id: string; readonly content: string }

/** A tool call the model made, as the wire sends it back in the assistant's message. */
export interface WireCall {
  readonly id: string
  readonly type: "function"
  readonly function: { readonly name: string; readonly arguments: string }
}

/** A tool offered, as the wire declares it. */
export interface WireTool {
  readonly type: "function"
  readonly function: { readonly name: string; readonly description: string; readonly parameters: unknown }
}

/** A tool call's id as the provider gave it: the id the call's result answers. */
export const WireCallId = Schema.String.pipe(Schema.brand("WireCallId"))

const Delta = Schema.Struct({
  content: Schema.optional(Schema.NullOr(Schema.String)),
  // A model that declines under a strict schema says why here, in place of the answer.
  refusal: Schema.optional(Schema.NullOr(Schema.String)),
  tool_calls: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({
    index: Schema.Finite,
    id: Schema.optional(Schema.NullOr(WireCallId)),
    function: Schema.optional(Schema.NullOr(Schema.Struct({
      name: Schema.optional(Schema.NullOr(Schema.String)),
      arguments: Schema.optional(Schema.NullOr(Schema.String)),
    }))),
  })))),
})

/** What a provider counted for one answer, and what it billed when it says (the gateway's `cost`, in USD). */
export const WireUsage = Schema.Struct({
  prompt_tokens: WireCount,
  completion_tokens: WireCount,
  cost: WireCost,
  prompt_tokens_details: Schema.optional(Schema.NullOr(Schema.Struct({ cached_tokens: WireCount, cache_write_tokens: WireCount }))),
  completion_tokens_details: Schema.optional(Schema.NullOr(Schema.Struct({ reasoning_tokens: WireCount }))),
}).check(Schema.makeFilter((usage) => {
  const cached = (usage.prompt_tokens_details?.cached_tokens ?? 0) + (usage.prompt_tokens_details?.cache_write_tokens ?? 0)
  const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? 0
  if (usage.prompt_tokens != null && cached > usage.prompt_tokens) return "cached tokens exceed the input"
  if (usage.completion_tokens != null && reasoning > usage.completion_tokens) return "reasoning tokens exceed the output"
  return true
}))
export type WireUsage = typeof WireUsage.Type

// Keep a valid answer when its usage is malformed. An empty report replaces any earlier partial counts so that
// the charge settles at the hold, even when the last chunk carries both the finish and the invalid usage.
const Usage = Schema.optional(Schema.NullOr(WireUsage.pipe(Schema.catchDecoding(() => Effect.succeed(Option.some({}))))))

/** One chunk of the stream, the fields read; anything else in it is passed over. */
export const WireChunk = Schema.Struct({
  choices: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({
    delta: Schema.optional(Schema.NullOr(Delta)),
    finish_reason: Schema.optional(Schema.NullOr(Schema.String)),
  })))),
  usage: Usage,
})
export type WireChunk = typeof WireChunk.Type

/** One answer asked for whole (`chat.completion`), the fields read; anything else in it is passed over. */
export const WireCompletion = Schema.Struct({
  choices: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({
    message: Schema.optional(Schema.NullOr(Schema.Struct({
      content: Schema.optional(Schema.NullOr(Schema.String)),
      refusal: Schema.optional(Schema.NullOr(Schema.String)),
      tool_calls: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({
        id: Schema.optional(Schema.NullOr(WireCallId)),
        function: Schema.optional(Schema.NullOr(Schema.Struct({
          name: Schema.optional(Schema.NullOr(Schema.String)),
          arguments: Schema.optional(Schema.NullOr(Schema.String)),
        }))),
      })))),
    }))),
    finish_reason: Schema.optional(Schema.NullOr(Schema.String)),
  })))),
  usage: Usage,
})
export type WireCompletion = typeof WireCompletion.Type

/** A chunk sent in place of the answer's next piece when the provider failed part way: `{ error: … }`. */
export const ErrorChunk = Schema.Struct({
  error: Schema.Union([Schema.Struct({ message: Schema.optional(Schema.NullOr(Schema.String)) }), Schema.String]),
})

/**
 * One tool call as its pieces are read: its id, fixed when its parameters' preview starts (`started`), its name, and
 * its arguments so far.
 */
export interface ReadingCall {
  readonly id: string
  readonly name: string
  readonly args: string
  readonly started: boolean
}

/**
 * What one answer's stream has read so far: whether text started, its calls by index, what the model said in refusal,
 * how it finished and its usage.
 */
export interface Reading {
  readonly text: boolean
  readonly calls: ReadonlyMap<number, ReadingCall>
  readonly refusal: string
  readonly finish: string | undefined
  readonly usage: WireUsage | undefined
}

/**
 * The fields a request is made of, which a host's own body fields (`extra`, a call's `body`) may not replace: those
 * the provider builds, and those that would multiply what one call writes past the output cap it is held for (`n`,
 * `best_of`: several answers billed for one).
 */
export const REQUEST_FIELDS: ReadonlyArray<string> = [
  "model", "messages", "tools", "tool_choice", "stream", "stream_options", "max_tokens", "max_completion_tokens", "response_format", "n", "best_of",
]
