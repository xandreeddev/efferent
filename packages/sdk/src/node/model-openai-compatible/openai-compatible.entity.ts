import { Duration } from "effect"
import type { Redacted, Schema } from "effect"
import type { SpendOptions, Timeouts } from "../model-spend/model-spend.entity.js"

/**
 * What an OpenAI-compatible chat-completions model is (`openAiCompatibleModel`): one adapter for OpenAI, Gemini's
 * OpenAI-compatible endpoint and the Vercel AI Gateway, which differ by their address and the body fields they take.
 *
 * - `model`: the model id the endpoint takes (`gpt-5-mini`, `gemini-2.5-flash`, `deepseek/deepseek-v4.1-flash-1017`),
 *   and the key of its price in `spend.prices`.
 * - `baseUrl`: the API's base, to which `/chat/completions` is added (`https://api.openai.com/v1`,
 *   `https://generativelanguage.googleapis.com/v1beta/openai`, `https://ai-gateway.vercel.sh/v1`).
 * - `apiKey`: sent as a bearer token, read from `Config` by the host (`Config.redacted`); none for an endpoint that
 *   takes no key (a local server).
 * - `maxOutputTokens`: the output each call is reserved for and sent with as its cap; else the price's `maxOutput`.
 * - `outputField`: the body field that cap is sent in: `max_tokens`, the default, which the gateway and Gemini take,
 *   or `max_completion_tokens`, which OpenAI's reasoning models ask for.
 * - `extra`: body fields sent as given, opaque: the gateway's `providerOptions`, a `prompt_cache_key`, a
 *   `reasoning_effort`. A field a request is made of (`model`, `messages`, `tools`…) is refused, never replaced.
 * - `timeouts`: how long to wait. A streamed answer (`streamText`) waits `response` (a minute by default) for its
 *   headers and `idle` (two minutes) between two of its pieces. An answer asked for whole (`generateText`,
 *   `generateObject`) has its headers only once the model has written it, so it waits `whole` (five minutes by
 *   default) for all of it, from the request sent to the body read; `response` and `idle` do not bound it.
 * - `spend`: how each call charges the `ModelSpend` ledger in context (ADR 0026).
 * - `provider`: the name a call's span gives the provider (`gen_ai.provider.name`, ADR 0030): `openai` by default;
 *   OpenTelemetry's names for the others are `gcp.gemini` and `deepseek`, and a gateway takes its own.
 *
 * @public
 */
export interface OpenAiCompatibleOptions {
  readonly model: string
  readonly baseUrl: string
  readonly apiKey?: Redacted.Redacted<string>
  readonly maxOutputTokens?: number
  readonly outputField?: "max_tokens" | "max_completion_tokens"
  readonly extra?: Schema.JsonObject
  readonly timeouts?: OpenAiCompatibleTimeouts
  readonly spend: SpendOptions
  readonly provider?: string
}

/**
 * The waits of an `openAiCompatibleModel`: the providers' (`response`, `idle`) for a streamed answer, and `whole`, the
 * most an answer asked for whole may take, sent to read.
 *
 * @public
 */
export interface OpenAiCompatibleTimeouts extends Timeouts {
  readonly whole?: Duration.Input
}

/** The most an answer asked for whole may take when the host names no `whole`: five minutes. */
export const WHOLE_TIMEOUT = Duration.minutes(5)

/**
 * What one call of an `openAiCompatibleModel` adds to its request (`OpenAiCompatibleRequest`):
 *
 * - `body`: body fields sent as given, opaque, over the layer's `extra` (a field both name is this call's, whole:
 *   the merge is one level deep): a `prompt_cache_key`, the gateway's `providerOptions`, a `reasoning_effort`. A field
 *   a request is made of is refused, never replaced.
 *
 * @public
 */
export interface OpenAiCompatibleRequestOptions {
  readonly body?: Schema.JsonObject
}

/**
 * The most bytes one file of a user's message may hold (20 MiB, OpenAI's bound for an image): a file over it is
 * refused before anything is sent. An image given by its address is not counted: the provider fetches it.
 *
 * @public
 */
export const OPENAI_COMPATIBLE_FILE_LIMIT = 20 * 1024 * 1024

/** The `AiError` module this provider's failures name. */
export const OPENAI_COMPATIBLE = "OpenAiCompatible"

/**
 * The attribute a streamed call's span counts the stream's chunks under that it could not read and passed over (a
 * line that is no chunk, a piece of a call with no index): the count alone, never their text.
 */
export const CHUNKS_DROPPED = "efferent.model.chunks_dropped"
