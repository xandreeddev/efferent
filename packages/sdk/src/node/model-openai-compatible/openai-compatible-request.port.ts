import { Context } from "effect"
import type { OpenAiCompatibleRequestOptions } from "./openai-compatible.entity.js"

/**
 * What the calls of an `openAiCompatibleModel` made in its scope add to their requests, read as each call is sent:
 * Effect AI's `LanguageModel` hands a provider no options of its own per call, so a host that sets a body field for
 * one call (a `prompt_cache_key`, a gateway's routing order, a reasoning effort) provides this around that call, with
 * no new layer: `Effect.provideService(OpenAiCompatibleRequest, { body })` around `generateText` or
 * `generateObject`, `Stream.provideService` around `streamText`'s stream. Its fields go over the layer's `extra`; a
 * field a request is made of is refused before anything is sent. None by default.
 *
 * @public
 */
export const OpenAiCompatibleRequest = Context.Reference<OpenAiCompatibleRequestOptions>("@xandreed/sdk/node/OpenAiCompatibleRequest", { defaultValue: () => ({}) })
