import { Context, Duration, Effect, Layer, Match, Option, Predicate, Queue, Result, Schema, Stream, Tracer } from "effect"
import { AiError, LanguageModel } from "effect/ai"
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http"
import { AnthropicClient, AnthropicLanguageModel } from "@effect/ai-anthropic"
import { ModelSpend } from "@xandreed/core"
import { annotateCost, chargedEffect, chargedSend, reaching } from "../model-spend/charge.adapter.js"
import type { Charging, Held } from "../model-spend/charge.adapter.js"
import { chargeOf, outputBoundOf, priceOf, unchargeable } from "../model-spend/model-spend.entity.functions.js"
import { DEFAULT_TIMEOUTS } from "../model-spend/model-spend.entity.js"
import type { Reported } from "../model-spend/model-spend.entity.js"
import { ANTHROPIC } from "./anthropic.entity.js"
import type { AnthropicOptions } from "./anthropic.entity.js"

/** What Anthropic counts for one message: its input without the cache's shares, which it counts apart. */
interface MessageUsage {
  readonly input_tokens?: number | null
  readonly output_tokens?: number | null
  readonly cache_read_input_tokens?: number | null
  readonly cache_creation_input_tokens?: number | null
}

/** A message's usage in the charge's counts: the input with the cache's shares in it, as Effect AI counts it. */
const reportedOf = (usage: MessageUsage): Reported => {
  const cacheRead = usage.cache_read_input_tokens ?? 0
  const cacheWrite = usage.cache_creation_input_tokens ?? 0
  return { input: (usage.input_tokens ?? 0) + cacheRead + cacheWrite, output: usage.output_tokens ?? 0, cacheRead, cacheWrite, billed: undefined }
}

const json = Schema.fromJsonString(Schema.Json)

const isPlainObject = (value: unknown): value is { readonly [key: string]: unknown } =>
  Predicate.isObject(value) && !Array.isArray(value)

type MessagesPayload = Parameters<AnthropicClient.Service["createMessage"]>[0]["payload"]

/**
 * Anthropic's Messages API requires every tool-use block's `input` to be a JSON object. When a prior turn kept refused
 * tool-call arguments (cut short as text, or whole JSON that was no object), Effect AI forwards `params` untouched
 * onto `input`; send `{}` there so the refused call and its paired failed `tool_result` replay cleanly.
 */
const withObjectToolInputs = <P extends Omit<MessagesPayload, "stream">>(payload: P): P => ({
  ...payload,
  messages: payload.messages.map((message) =>
    typeof message.content === "string"
      ? message
      : {
          ...message,
          content: message.content.map((block) =>
            "input" in block && !isPlainObject(block.input) ? { ...block, input: {} } : block,
          ),
        }),
})

/**
 * One line of a Messages stream, as Effect AI's client can read it: the start of a thinking block gets the `signature`
 * key, empty, when it has none. Anthropic's own API sends it empty there and fills it in a later delta; an
 * Anthropic-compatible endpoint (Vercel's gateway, measured 2026-11-22) leaves it out, and Effect AI's schema, which
 * requires it, would refuse the whole answer. Every other line is kept as it came.
 */
const signedStart = (line: string): string => {
  if (!line.startsWith("data: ") || !line.includes("content_block_start")) return line
  return Option.match(Schema.decodeUnknownOption(json)(line.slice("data: ".length)), {
    onNone: () => line,
    onSome: (event) => {
      if (!isPlainObject(event) || event["type"] !== "content_block_start") return line
      const block = event["content_block"]
      if (!isPlainObject(block) || block["type"] !== "thinking" || "signature" in block) return line
      return `data: ${JSON.stringify(Object.assign({}, event, { content_block: Object.assign({}, block, { signature: "" }) }))}`
    },
  })
}

/** Whether one SSE line is Anthropic's `ping` keepalive, which Effect AI filters out before `watched` sees events. */
const isPingLine = (line: string): boolean =>
  line === "event: ping" || (line.startsWith("data: ") && line.includes('"ping"') && Option.match(Schema.decodeUnknownOption(json)(line.slice("data: ".length)), {
    onNone: () => false,
    onSome: (event) => isPlainObject(event) && event["type"] === "ping",
  }))

const responsePings = new WeakMap<HttpClientResponse.HttpClientResponse, Queue.Dequeue<"ping">>()

/** A client whose streamed answers (`text/event-stream`) are read line by line through `signedStart`, noting `ping` frames. */
const signedStarts = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  client.pipe(HttpClient.transformResponse(Effect.flatMap((response) => {
    if (!(response.headers["content-type"] ?? "").startsWith("text/event-stream")) return Effect.succeed(response)
    return Effect.map(Queue.sliding<"ping">(1), (pings) => {
      const lines = response.stream.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.tap((line) => (isPingLine(line) ? Effect.asVoid(Queue.offer(pings, "ping")) : Effect.void)),
        Stream.map((line) => `${signedStart(line)}\n`),
        Stream.encodeText,
      )
      const wrapped = HttpClientResponse.fromWeb(response.request, new Response(Stream.toReadableStream(lines), { status: response.status, headers: response.headers }))
      responsePings.set(wrapped, pings)
      return wrapped
    })
  })))

const lostPartWay = (description: string) =>
  AiError.make({ module: ANTHROPIC, method: "streamText", reason: new AiError.InternalProviderError({ description }) })

/**
 * Holds the `LanguageModel.streamText` span Effect AI opens for one streamed call (`makeSpanScoped` passes it on
 * `ProviderOptions` without setting `ParentSpan`), so `createMessageStream` inside that pull can hand it to `holdIn`.
 */
interface SpanHolder {
  current: Option.Option<Tracer.Span>
}

const StreamCallSpan = Context.Reference<Option.Option<SpanHolder>>(
  "@xandreed/sdk/node/AnthropicStreamCallSpan",
  { defaultValue: () => Option.none() },
)

type WatchedStep =
  | { readonly _tag: "Event"; readonly event: AnthropicClient.MessageStreamEvent }
  | { readonly _tag: "Ping" }

/**
 * The events of a streamed message, watched for its usage: the input counted as it starts (`message_start`), and
 * the whole once its last delta comes (`message_delta`, whose counts are the message's so far), reported to the
 * charge then. A stream that ends before its `message_stop` fails the call, worth another try (Effect AI's provider
 * would end the answer there as if it were whole), and so does a wait between two events (SSE `ping` keepalives
 * included) longer than `idle`.
 */
const watched = <E, R>(
  events: Stream.Stream<AnthropicClient.MessageStreamEvent, E, R>,
  pings: Option.Option<Queue.Dequeue<"ping">>,
  report: Held["report"],
  idle: Duration.Duration,
) =>
  Stream.suspend(() => {
    let started: MessageUsage = {}
    let stopped = false
    const tagged = Stream.map(events, (event): WatchedStep => ({ _tag: "Event", event }))
    const live = Option.match(pings, {
      onNone: () => tagged,
      onSome: (queue) => Stream.merge(tagged, Stream.as(Stream.fromQueue(queue), { _tag: "Ping" } as WatchedStep), { haltStrategy: "left" }),
    })
    return live.pipe(
      Stream.timeoutOrElse({ duration: idle, orElse: () => Stream.fail(lostPartWay(`no event of the answer came within ${Duration.format(idle)}`)) }),
      Stream.flatMap((step) => Match.valueTags(step, {
        Event: ({ event }) => Stream.succeed(event),
        Ping: () => Stream.empty,
      })),
      Stream.tap((event) => Match.value(event).pipe(
        Match.discriminators("type")({
          message_start: (start) => Effect.sync(() => { started = start.message.usage }),
          message_delta: (delta) => report(reportedOf({ ...started, ...Object.fromEntries(Object.entries(delta.usage).filter(([, value]) => value !== null && value !== undefined)) })),
          message_stop: () => Effect.sync(() => { stopped = true }),
        }),
        Match.orElse(() => Effect.void),
      )),
      Stream.concat(Stream.suspend(() => (stopped ? Stream.empty : Stream.fail(lostPartWay("the answer stopped before it was finished: the connection ended early"))))),
    )
  })

/**
 * A Claude model on Anthropic's own Messages API, as Effect AI's `LanguageModel`: Effect AI's Anthropic provider
 * (streaming, tool calls, the provider's errors as `AiError`s whose reasons say whether another try is worth it),
 * with prompt caching (`cache`) and every call charging the `ModelSpend` ledger in context (ADR 0026): the client's
 * two sends are wrapped, so a call's worst case (its body's size, its `max_tokens`) is held before the request
 * leaves, refused over the ledger's caps or for a model with no price, and settled at the usage Anthropic reported,
 * or at the hold once the request left. It sends over `fetch` (`FetchHttpClient`), on Node and on Bun; a host or a
 * test gives its own with `FetchHttpClient.Fetch`.
 *
 * @public
 */
export const anthropicModel = (options: AnthropicOptions): Layer.Layer<LanguageModel.LanguageModel, never, ModelSpend> =>
  Layer.effect(LanguageModel.LanguageModel, Effect.gen(function* () {
    const spend = yield* ModelSpend
    const client = yield* AnthropicClient.make({
      apiKey: options.apiKey,
      ...(options.baseUrl === undefined ? {} : { apiUrl: options.baseUrl.replace(/\/+$/, "") }),
      transformClient: (client) => signedStarts(reaching(options.timeouts ?? {})(client)),
    })
    const charging: Charging = { spend, options: options.spend, model: options.model, operation: "chat", module: ANTHROPIC }
    const idle = Duration.fromInputUnsafe(options.timeouts?.idle ?? DEFAULT_TIMEOUTS.idle)
    const bound = outputBoundOf(Option.fromNullishOr(options.maxOutputTokens), priceOf(options.spend, options.model))
    // What a request holds: its body's size, and the output cap it is sent with (the bound, which the model's config
    // sets; a call that gives none has the cap Effect AI gives the model), or a refusal before it is sent.
    const chargeFor = (payload: { readonly max_tokens: number }, method: string) =>
      Result.mapError(
        chargeOf(options.spend, options.model, new TextEncoder().encode(JSON.stringify(payload)).length, Option.map(bound, () => payload.max_tokens)),
        (why) => unchargeable(why, options.model, ANTHROPIC, method),
      )
    const charged = AnthropicClient.AnthropicClient.of({
      ...client,
      createMessage: (incoming) => {
        const request = { ...incoming, payload: withObjectToolInputs(incoming.payload) }
        return Result.match(chargeFor(request.payload, "generateText"), {
          onFailure: Effect.fail,
          onSuccess: (charge) => Effect.flatMap(Effect.option(Effect.currentSpan), (span) => chargedEffect(charging, "generateText", charge, (report) =>
            client.createMessage(request).pipe(Effect.tap(([body]) => report(reportedOf(body.usage)))), Option.getOrUndefined(Option.map(span, annotateCost)))),
        })
      },
      createMessageStream: (incoming) => {
        const request = { ...incoming, payload: withObjectToolInputs(incoming.payload) }
        return Result.match(chargeFor(request.payload, "streamText"), {
          onFailure: Effect.fail,
          onSuccess: (charge) => Effect.gen(function* () {
            const held = Option.flatten(Option.map(yield* StreamCallSpan, (holder) => holder.current))
            const span = Option.isSome(held) ? held : yield* Effect.option(Effect.currentSpan)
            return yield* chargedSend(charging, "streamText", charge, (report) =>
              Effect.map(client.createMessageStream(request), ([response, events]) => [
                response,
                watched(events, Option.fromNullishOr(responsePings.get(response)), report, idle),
              ]), Option.getOrUndefined(Option.map(span, annotateCost)))
          }),
        })
      },
    })
    const inner = yield* AnthropicLanguageModel.make({
      model: options.model,
      config: {
        ...Option.match(bound, { onNone: () => ({}), onSome: (cap) => ({ max_tokens: cap }) }),
        ...(options.cache === "off" ? {} : { cache_control: { type: "ephemeral", ...(options.cache === "1h" ? { ttl: "1h" } : {}) } }),
        ...(options.effort === undefined ? {} : { thinking: { type: "adaptive" }, output_config: { effort: options.effort } }),
      },
    }).pipe(Effect.provideService(AnthropicClient.AnthropicClient, charged))
    const streamText = ((callOptions: Parameters<typeof inner.streamText>[0]) => Stream.unwrap(Effect.map(Effect.tracer, (underlying) => {
      const holder: SpanHolder = { current: Option.none() }
      const tracer = Tracer.make({
        ...(underlying.context === undefined ? {} : { context: underlying.context }),
        span: (spanOptions) => {
          const opened = underlying.span(spanOptions)
          if (spanOptions.name === "LanguageModel.streamText" && Option.isNone(holder.current)) {
            holder.current = Option.some(opened)
          }
          return opened
        },
      })
      return inner.streamText(callOptions).pipe(
        Stream.provideService(Tracer.Tracer, tracer),
        Stream.provideService(StreamCallSpan, Option.some(holder)),
      )
    }))) as typeof inner.streamText
    return { ...inner, streamText }
  })).pipe(Layer.provide(FetchHttpClient.layer))
