import { Duration, Effect, Layer, Match, Option, Redacted, Result, Stream } from "effect"
import type { Tracer } from "effect"
import { AiError, LanguageModel, OpenAiStructuredOutput, Telemetry } from "effect/ai"
import type { Response } from "effect/ai"
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest } from "effect/http"
import type { HttpClientError, HttpClientResponse } from "effect/http"
import { ModelSpend } from "@xandreed/core"
import { annotateCost, chargedEffect, chargedStream, reaching } from "../model-spend/charge.adapter.js"
import type { Charging } from "../model-spend/charge.adapter.js"
import { chargeOf, outputBoundOf, priceOf, unchargeable } from "../model-spend/model-spend.entity.functions.js"
import { DEFAULT_TIMEOUTS } from "../model-spend/model-spend.entity.js"
import type { Charge, Reported } from "../model-spend/model-spend.entity.js"
import type { Reading } from "./chat-wire.entity.js"
import { chunkOf, completionOf, endReading, errorIn, failureOf, readChunk, reportedOf, requestBody, startReading, streamRefusal, wholeAnswer, wholeFinish } from "./chat-wire.entity.functions.js"
import { OpenAiCompatibleRequest } from "./openai-compatible-request.port.js"
import { CHUNKS_DROPPED, OPENAI_COMPATIBLE, WHOLE_TIMEOUT } from "./openai-compatible.entity.js"
import type { OpenAiCompatibleOptions } from "./openai-compatible.entity.js"

/** The provider's two ways to send a call, which its failures name. */
type Method = "streamText" | "generateText"

const failed = (method: Method, reason: AiError.AiErrorReason): AiError.AiError => AiError.make({ module: OPENAI_COMPATIBLE, method, reason })

/** A connection lost, refused or never answered, worth another try. */
const lost = (method: Method, url: string, description: string) =>
  failed(method, new AiError.NetworkError({ reason: "TransportError", request: { method: "POST", url, urlParams: [], headers: {} }, description }))

/** The transport's failure as the provider's: a bad address or body is final, anything else a lost connection. */
const transportFailure = (method: Method, url: string) => (error: HttpClientError.HttpClientError): AiError.AiError => Match.value(error.reason).pipe(
  Match.tag("InvalidUrlError", (reason) => failed(method, new AiError.NetworkError({ reason: "InvalidUrlError", request: { method: "POST", url, urlParams: [], headers: {} }, description: reason.description ?? "the address is not one a request can be sent to" }))),
  Match.orElse((reason) => lost(method, url, reason.description ?? "the connection failed")),
)

/** What one part of an answer says on its call's span: the model that answered, or how it finished and what it counted. */
const annotated = (span: Tracer.Span, part: Response.StreamPartEncoded | Response.PartEncoded): void => {
  if (part.type === "response-metadata") Telemetry.addGenAIAnnotations(span, { response: { id: part.id, model: part.modelId } })
  if (part.type === "finish") {
    Telemetry.addGenAIAnnotations(span, {
      response: { finishReasons: [part.reason] },
      usage: { inputTokens: part.usage.inputTokens.total, outputTokens: part.usage.outputTokens.total },
    })
    // Cache counts are in `gen_ai.usage.input_tokens` too, as Effect AI's Anthropic provider counts them.
    if (part.usage.inputTokens.cacheRead !== undefined) span.attribute("gen_ai.usage.cache_read.input_tokens", part.usage.inputTokens.cacheRead)
    if (part.usage.inputTokens.cacheWrite !== undefined) span.attribute("gen_ai.usage.cache_write.input_tokens", part.usage.inputTokens.cacheWrite)
    if (part.usage.outputTokens.reasoning !== undefined) span.attribute("gen_ai.usage.reasoning.output_tokens", part.usage.outputTokens.reasoning)
  }
}

/**
 * The answer's stream read from the response's body: text and a call's parameters handed on as they come, each call
 * whole at the end, the usage reported to the charge once the answer is whole. A provider that fails part way, a
 * connection that ends before the answer's finish, a wait between two pieces longer than `idle`, and an answer cut
 * before any word each fail the call: an empty or half answer never ends as if it were whole. A `data:` line that is no
 * chunk the wire's schema reads (a piece of a call with no index makes its whole chunk one) is passed over and counted
 * on the call's span (`CHUNKS_DROPPED`), from 0, never silently.
 */
const answerOf = (body: Stream.Stream<Uint8Array, unknown>, url: string, idle: Duration.Duration, span: Tracer.Span, report: (reported: Reported) => Effect.Effect<void>): Stream.Stream<Response.StreamPartEncoded, AiError.AiError> =>
  Stream.suspend(() => {
    let reading: Reading = startReading
    let dropped = 0
    span.attribute(CHUNKS_DROPPED, dropped)
    // What the provider reported is reported to the charge first, however the answer then ends.
    const end = Stream.unwrap(Effect.suspend(() => Option.match(reportedOf(reading.usage), { onNone: () => Effect.void, onSome: report }).pipe(
      Effect.map((): Stream.Stream<Response.StreamPartEncoded, AiError.AiError> => {
        if (reading.finish === undefined) return Stream.fail(lost("streamText", url, "the answer stopped before it was finished: the connection ended early"))
        return Option.match(streamRefusal(reading), {
          onSome: (reason) => Stream.fail(failed("streamText", reason)),
          onNone: () => Stream.fromIterable(endReading(reading)),
        })
      }),
    )))
    return body.pipe(
      Stream.timeoutOrElse({ duration: idle, orElse: () => Stream.fail(lost("streamText", url, `no piece of the answer came within ${Duration.format(idle)}`)) }),
      Stream.mapError((error) => (AiError.isAiError(error) ? error : lost("streamText", url, "the connection was lost part way through the answer"))),
      Stream.decodeText,
      Stream.splitLines,
      Stream.flatMap((line): Stream.Stream<Response.StreamPartEncoded, AiError.AiError> => {
        const data = line.startsWith("data:") ? line.slice(5).trim() : ""
        if (data.length === 0 || data === "[DONE]") return Stream.empty
        return Option.match(errorIn(data), {
          onSome: (words) => Stream.fail(failed("streamText", new AiError.InternalProviderError({ description: `the provider failed part way through the answer: ${words}` }))),
          onNone: () => Option.match(chunkOf(data), {
            onNone: () => {
              dropped += 1
              span.attribute(CHUNKS_DROPPED, dropped)
              return Stream.empty
            },
            onSome: (chunk) => {
              const read = readChunk(reading, chunk)
              reading = read.reading
              return Stream.fromIterable(read.parts)
            },
          }),
        })
      }),
      Stream.concat(end),
    )
  })

/**
 * An answer asked for whole, read from the response's body: the usage reported to the charge and the finish told to
 * the call's span first, however the answer then ends, then its parts. A body the provider failed in (`{ error }`),
 * one that is no answer, one with no choice, a refusal, and an answer cut at its cap each fail the call
 * (`wholeAnswer`).
 */
const wholeOf = (response: HttpClientResponse.HttpClientResponse, url: string, span: Tracer.Span, report: (reported: Reported) => Effect.Effect<void>): Effect.Effect<ReadonlyArray<Response.PartEncoded>, AiError.AiError> =>
  response.text.pipe(
    Effect.mapError(() => lost("generateText", url, "the connection was lost while the answer was read")),
    Effect.flatMap((text) => Option.match(errorIn(text), {
      onSome: (words) => Effect.fail(failed("generateText", new AiError.InternalProviderError({ description: `the provider failed in its answer: ${words}` }))),
      onNone: () => Option.match(completionOf(text), {
        onNone: () => Effect.fail(failed("generateText", new AiError.InternalProviderError({ description: "the provider's answer could not be read as a chat completion" }))),
        onSome: (completion) => Option.match(reportedOf(completion.usage ?? undefined), { onNone: () => Effect.void, onSome: report }).pipe(
          Effect.andThen(Effect.sync(() => annotated(span, wholeFinish(completion)))),
          Effect.andThen(Result.match(wholeAnswer(completion), { onFailure: (reason) => Effect.fail(failed("generateText", reason)), onSuccess: Effect.succeed })),
        ),
      }),
    })),
  )

/**
 * A model behind an OpenAI-compatible chat-completions endpoint, as Effect AI's `LanguageModel`: OpenAI, Gemini's
 * OpenAI-compatible endpoint, the Vercel AI Gateway. `streamText` streams (text and each call's parameters as they
 * come, `tool-params-start`, `-delta` and `-end`, then each call whole, in the order the model asked); `generateText`
 * and `generateObject` send one request that is not streamed and read the answer whole, a structured answer asked
 * for by its schema (`response_format`, a strict JSON schema). A user's image (bytes or an address) and PDF (bytes)
 * are sent as the wire's parts, any other file refused before anything is sent. A call's own body fields come from
 * `OpenAiCompatibleRequest`, over the layer's `extra`. Every call charges the `ModelSpend` ledger in context (ADR
 * 0026): its worst case is held before it is sent, refused over the ledger's caps or for a model with no price, and
 * settled at what the provider reported, or at the hold once the request left. A failure is an `AiError` whose reason
 * says whether another try is worth it (`retryable`). It sends over `fetch` (`FetchHttpClient`), on Node and on Bun;
 * a host or a test gives its own with `FetchHttpClient.Fetch`.
 *
 * @public
 */
export const openAiCompatibleModel = (options: OpenAiCompatibleOptions): Layer.Layer<LanguageModel.LanguageModel, never, ModelSpend> =>
  Layer.effect(LanguageModel.LanguageModel, Effect.gen(function* () {
    const spend = yield* ModelSpend
    const http = yield* HttpClient.HttpClient
    // A stream waits `response` for its headers; an answer asked for whole has them once it is made, so its client
    // sets no wait of its own, and `whole` bounds all of it, from the request sent to the body read.
    const clients: Readonly<Record<Method, HttpClient.HttpClient>> = {
      streamText: reaching(options.timeouts ?? {})(http),
      generateText: reaching({ response: Duration.infinity, idle: Duration.infinity })(http),
    }
    const charging: Charging = { spend, options: options.spend, model: options.model, operation: "chat", module: OPENAI_COMPATIBLE }
    const url = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`
    const idle = Duration.fromInputUnsafe(options.timeouts?.idle ?? DEFAULT_TIMEOUTS.idle)
    const whole = Duration.fromInputUnsafe(options.timeouts?.whole ?? WHOLE_TIMEOUT)
    const bound = outputBoundOf(Option.fromNullishOr(options.maxOutputTokens), priceOf(options.spend, options.model))
    const headers = options.apiKey === undefined ? {} : { authorization: `Bearer ${Redacted.value(options.apiKey)}` }
    /** The request sent, its response checked: a refusal or failure the provider answered with fails the call. */
    const post = (method: Method, body: string) => clients[method].execute(HttpClientRequest.post(url, { headers, body: HttpBody.text(body, "application/json"), acceptJson: method === "generateText" })).pipe(
      Effect.mapError(transportFailure(method, url)),
      Effect.flatMap((response) => response.status >= 400
        ? Effect.flatMap(Effect.option(response.text), (text) => Effect.fail(failureOf(OPENAI_COMPATIBLE, method, response.status, Option.getOrElse(text, () => ""))))
        : Effect.succeed(response)),
    )
    /** What every call is said with on its span (Effect AI's own) before it is sent. */
    const asked = (span: Tracer.Span) => Telemetry.addGenAIAnnotations(span, {
      provider: { name: options.provider ?? "openai" },
      operation: { name: "chat" },
      request: { model: options.model, maxTokens: Option.getOrUndefined(bound) },
    })
    /**
     * One call's body, read with this call's `OpenAiCompatibleRequest` at the moment it is sent, and the charge its
     * size holds; or why it is not sent.
     */
    const prepared = (method: Method, provider: LanguageModel.ProviderOptions) => Effect.gen(function* () {
      const request = yield* OpenAiCompatibleRequest
      return Result.match(requestBody(options, provider, bound, request, method === "streamText"), {
        onFailure: (reason): Result.Result<{ readonly body: string; readonly charge: Charge }, AiError.AiError> => Result.fail(failed(method, reason)),
        onSuccess: (fields) => {
          const body = JSON.stringify(fields)
          return Result.match(chargeOf(options.spend, options.model, new TextEncoder().encode(body).length, bound), {
            onFailure: (why) => Result.fail(unchargeable(why, options.model, OPENAI_COMPATIBLE, method)),
            onSuccess: (charge) => Result.succeed({ body, charge }),
          })
        },
      })
    })
    /**
     * A streamed call, on its span (Effect AI's `LanguageModel.streamText`, which ends with the stream): given the
     * attributes OpenTelemetry names for a model call, the keys Effect AI's Anthropic provider sets, what was asked
     * before it is sent, then the model that answered, why it stopped and what it counted as each part arrives, so all
     * of them are on the span before it ends, however the stream ends.
     */
    const streamText = (provider: LanguageModel.ProviderOptions): Stream.Stream<Response.StreamPartEncoded, AiError.AiError> =>
      Stream.unwrap(Effect.map(prepared("streamText", provider), (ready) => Result.match(ready, {
        onFailure: (error): Stream.Stream<Response.StreamPartEncoded, AiError.AiError> => Stream.fail(error),
        onSuccess: ({ body, charge }) => Stream.suspend(() => {
          asked(provider.span)
          return chargedStream(charging, "streamText", charge, (report) => Stream.unwrap(Effect.map(post("streamText", body), (response) => Stream.concat(
            Stream.succeed<Response.StreamPartEncoded>({ type: "response-metadata", modelId: options.model }),
            answerOf(response.stream, url, idle, provider.span, report),
          ))), annotateCost(provider.span)).pipe(Stream.tap((part) => Effect.sync(() => annotated(provider.span, part))))
        }),
      })))
    /**
     * A call answered whole (`generateText`, and `generateObject` through it), one request with no `stream`, on its
     * span (Effect AI's `LanguageModel.generateText` or `generateObject`), said as a streamed call's is. Its headers
     * come once the answer is made, so `timeouts.whole` bounds it all, sent to read, a lost connection when it runs
     * out.
     */
    const generateText = (provider: LanguageModel.ProviderOptions): Effect.Effect<Array<Response.PartEncoded>, AiError.AiError> =>
      Effect.flatMap(prepared("generateText", provider), (ready) => Result.match(ready, {
        onFailure: (error): Effect.Effect<Array<Response.PartEncoded>, AiError.AiError> => Effect.fail(error),
        onSuccess: ({ body, charge }) => Effect.suspend(() => {
          asked(provider.span)
          return chargedEffect(charging, "generateText", charge, (report) => Effect.flatMap(post("generateText", body), (response) => wholeOf(response, url, provider.span, report)).pipe(
            Effect.timeoutOrElse({ duration: whole, orElse: () => Effect.fail(lost("generateText", url, `the answer did not come whole within ${Duration.format(whole)}`)) }),
          ), annotateCost(provider.span)).pipe(
            Effect.map((parts): Array<Response.PartEncoded> => [{ type: "response-metadata", modelId: options.model }, ...parts]),
            Effect.tap((parts) => Effect.sync(() => parts.forEach((part) => annotated(provider.span, part)))),
          )
        }),
      }))
    return yield* LanguageModel.make({
      // A structured answer's schema is sent as OpenAI's strict JSON schema, and its answer decoded by the same rules.
      codecTransformer: OpenAiStructuredOutput.toCodecOpenAI,
      generateText,
      streamText,
    })
  })).pipe(Layer.provide(FetchHttpClient.layer))
