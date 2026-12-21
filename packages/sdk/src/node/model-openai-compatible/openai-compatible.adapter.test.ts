// The OpenAI-compatible provider over a fake `fetch` that answers as the gateway's chat-completions stream did on
// 2026-11-16 (DeepSeek V4.1 Flash on Baseten): reasoning deltas, a call's arguments in pieces, two calls by index,
// the usage and the billed cost in the last chunk. No network.
import { describe, expect, test } from "bun:test"
import { Deferred, Effect, ExecutionPlan, Fiber, Layer, Match, Metric, Option, Predicate, Redacted, Result, Schema, Stream, Tracer } from "effect"
import { AiError, LanguageModel, Prompt, Tool, Toolkit } from "effect/ai"
import { FetchHttpClient } from "effect/http"
import { kernel, ModelSpend, modelSpendMemory, Sessions, userMessage } from "@xandreed/core"
import { callTool, Embedder, flatMemory, inProcessJournal, Memory, modelAnswer, planned, retryable, sessions } from "../../index.js"
import type { ToolParamsPiece } from "../../index.js"
import { openAiCompatibleEmbedder } from "../embedder-openai-compatible/openai-compatible-embedder.adapter.js"
import { isSpendRefusal } from "../model-spend/model-spend.entity.functions.js"
import { modelCalls, modelCost, modelTokens } from "../model-spend/model-spend.entity.js"
import type { SpendOptions } from "../model-spend/model-spend.entity.js"
import { requestBody } from "./chat-wire.entity.functions.js"
import { OpenAiCompatibleRequest } from "./openai-compatible-request.port.js"
import { openAiCompatibleModel } from "./openai-compatible.adapter.js"
import { OPENAI_COMPATIBLE_FILE_LIMIT } from "./openai-compatible.entity.js"
import type { OpenAiCompatibleOptions } from "./openai-compatible.entity.js"

const MODEL = "deepseek/deepseek-v4.1-flash-1017"
const BASE = "https://gateway.test/v1"
const price = { input: 1, output: 4, cacheRead: 0.25 }

const sse = (chunks: ReadonlyArray<unknown>, done = true) => `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}${done ? "data: [DONE]\n\n" : ""}`
const delta = (d: unknown, finish: string | null = null) => ({ choices: [{ delta: d, finish_reason: finish }] })
const usage = { prompt_tokens: 411, completion_tokens: 81, cost: "0.0002205", prompt_tokens_details: { cached_tokens: 256 }, completion_tokens_details: { reasoning_tokens: 11 } }
const words = sse([delta({ role: "assistant", content: "", reasoning: "Twelve threes." }), delta({ content: "12 × 3" }), delta({ content: " = 36." }, "stop"), { choices: [], usage }])
const twoCalls = sse([
  delta({ role: "assistant", reasoning: "We need two sums." }),
  delta({ tool_calls: [{ index: 0, id: "call-a", type: "function", function: { name: "add", arguments: "" } }] }),
  delta({ tool_calls: [{ index: 0, function: { arguments: "{\"a\": 2, \"b\": 3}" } }] }),
  delta({ tool_calls: [{ index: 1, id: "call-b", type: "function", function: { name: "add", arguments: "{\"a\": 4," } }] }),
  delta({ tool_calls: [{ index: 1, function: { arguments: " \"b\": 5}" } }] }, "tool_calls"),
  { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } },
])

interface Sent { readonly url: string; readonly headers: Headers; readonly body: Record<string, unknown> }
type Answer = (sent: Sent, signal: AbortSignal) => Response | Promise<Response>

/** A `fetch` that answers each request with `answer` and keeps what it was sent. */
const fakeFetch = (answer: Answer) => {
  const sent: Array<Sent> = []
  const fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const text = await new Response(init?.body ?? "").text()
    const one: Sent = { url: String(input), headers: new Headers(init?.headers), body: JSON.parse(text) }
    sent.push(one)
    return answer(one, init?.signal ?? new AbortController().signal)
  }, { preconnect: () => {} })
  return { fetch, sent }
}
const stream = (body: string, status = 200) => () => new Response(body, { status, headers: { "content-type": "text/event-stream" } })
/** An answer asked for whole, as the wire's `chat.completion` object. */
const whole = (body: unknown, status = 200) => () => Response.json(body, { status })

const options = (spend: SpendOptions, more: Partial<OpenAiCompatibleOptions> = {}, bounded = true): OpenAiCompatibleOptions => ({
  model: MODEL, baseUrl: BASE, apiKey: Redacted.make("test-key"), ...(bounded ? { maxOutputTokens: 1000 } : {}), spend, ...more,
})
const priced: SpendOptions = { prices: { [MODEL]: price } }

const Add = Tool.make("add", { description: "Add two numbers.", parameters: Schema.Struct({ a: Schema.Number, b: Schema.Number }), success: Schema.Number })
const tools = Toolkit.make(Add)
const prompt = Prompt.make([{ role: "system", content: "Use a tool when it helps." }, { role: "user", content: [{ type: "text", text: "What is 12 * 3?" }] }])

/** Run `body` over the provider and a fresh ledger, with `fetch` as the transport; give its outcome and the ledger's totals. */
const over = <A, E>(fetch: ReturnType<typeof fakeFetch>["fetch"], provider: OpenAiCompatibleOptions, body: Effect.Effect<A, E, LanguageModel.LanguageModel | ModelSpend>) =>
  Effect.runPromise(Effect.gen(function* () {
    const outcome = yield* Effect.result(body)
    return { outcome, totals: yield* (yield* ModelSpend).totals }
  }).pipe(Effect.provide(openAiCompatibleModel(provider).pipe(Layer.provideMerge(modelSpendMemory))), Effect.provideService(FetchHttpClient.Fetch, fetch)))

const streamed = LanguageModel.streamText({ prompt, toolkit: tools, disableToolCallResolution: true }).pipe(Stream.runCollect)

/** The failure a call ended with: its reason's tag, whether it is worth another try. */
const failureOf = (outcome: { readonly _tag: string; readonly failure?: unknown }) =>
  outcome._tag === "Failure" && AiError.isAiError(outcome.failure) ? [outcome.failure.reason._tag, outcome.failure.isRetryable] : ["none"]

/** The words of the failure a call ended with. */
const descriptionOf = (outcome: { readonly _tag: string; readonly failure?: unknown }) =>
  outcome._tag === "Failure" && AiError.isAiError(outcome.failure) && Predicate.hasProperty(outcome.failure.reason, "description") ? outcome.failure.reason.description : ""

describe("the OpenAI-compatible provider", () => {
  test("streams an answer as text, named for the model; the key goes in a header alone; settled at what the gateway billed", async () => {
    const { fetch, sent } = fakeFetch(stream(words))
    const run = await over(fetch, options(priced, { extra: { providerOptions: { gateway: { order: ["baseten"] } } } }), streamed)
    const parts = run.outcome._tag === "Success" ? run.outcome.success : []
    expect(parts.map((part) => part.type)).toEqual(["response-metadata", "text-start", "text-delta", "text-delta", "text-end", "finish"])
    expect(parts[0]).toMatchObject({ modelId: MODEL })
    expect(parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")).toBe("12 × 3 = 36.")
    expect(sent.map((one) => [one.url, one.headers.get("authorization")])).toEqual([[`${BASE}/chat/completions`, "Bearer test-key"]])
    expect(JSON.stringify(sent[0]!.body)).not.toContain("test-key")
    const body = sent[0]!.body
    expect([body["model"], body["stream"], body["max_tokens"], body["providerOptions"], body["stream_options"]]).toEqual([MODEL, true, 1000, { gateway: { order: ["baseten"] } }, { include_usage: true }])
    expect(run.totals).toEqual({ settled: 0.0002205, reserved: 0 })
  })

  test("sends the tools and the conversation by the wire's ids, and hands on two calls in one answer whole, in the order asked", async () => {
    const { fetch, sent } = fakeFetch(stream(twoCalls))
    const history = Prompt.make([
      { role: "user", content: [{ type: "text", text: "Add 2 and 3." }] },
      { role: "assistant", content: [{ type: "tool-call", id: "call-1", name: "add", params: { a: 2, b: 3 }, providerExecuted: false }] },
      { role: "tool", content: [{ type: "tool-result", id: "call-1", name: "add", isFailure: false, result: 5, providerExecuted: false }] },
    ])
    const run = await over(fetch, options(priced), LanguageModel.streamText({ prompt: history, toolkit: tools, disableToolCallResolution: true }).pipe(Stream.runCollect))
    const parts = run.outcome._tag === "Success" ? run.outcome.success : []
    expect(parts.flatMap((part) => (part.type === "tool-call" ? [[part.id, part.name, part.params]] : []))).toEqual([["call-a", "add", { a: 2, b: 3 }], ["call-b", "add", { a: 4, b: 5 }]])
    expect(parts.at(-1)).toMatchObject({ type: "finish", reason: "tool-calls" })
    expect(sent[0]!.body["messages"]).toEqual([
      { role: "user", content: "Add 2 and 3." },
      { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "add", arguments: "{\"a\":2,\"b\":3}" } }] },
      { role: "tool", tool_call_id: "call-1", content: "5" },
    ])
    expect(sent[0]!.body["tools"]).toMatchObject([{ type: "function", function: { name: "add", description: "Add two numbers." } }])
    expect(sent[0]!.body["tool_choice"]).toBe("auto")
    // No bill in the usage: the call is settled at its usage, at the model's price.
    expect(run.totals).toEqual({ settled: (100 * 1 + 20 * 4) / 1_000_000, reserved: 0 })
  })

  test("reads the cache's share of the input at its own price", async () => {
    const { fetch } = fakeFetch(stream(sse([delta({ content: "Hi." }, "stop"), { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 800 } } }])))
    const run = await over(fetch, options(priced), streamed)
    expect(run.totals).toEqual({ settled: (200 * 1 + 800 * 0.25 + 10 * 4) / 1_000_000, reserved: 0 })
  })

  test("invalid bills and token counts preserve the answer and settle at the hold for whole and streamed calls", async () => {
    const invalid = [
      { cost: "-1" }, { cost: -1 }, { cost: "1e9999" }, { cost: " " }, { prompt_tokens: -1 }, { completion_tokens: 0.25 },
      { prompt_tokens_details: { cached_tokens: -1 } }, { completion_tokens_details: { reasoning_tokens: 0.5 } },
      { prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 } }, { completion_tokens_details: { reasoning_tokens: 2 } },
    ]
    for (const fields of invalid) {
      const bad = { prompt_tokens: 5, completion_tokens: 1, ...fields }
      const single = fakeFetch(whole({ choices: [{ message: { content: "Hi." }, finish_reason: "stop" }], usage: bad }))
      const generated = await over(single.fetch, options(priced), Effect.map(LanguageModel.generateText({ prompt }), (response) => response.text))
      expect(generated.outcome).toMatchObject({ _tag: "Success", success: "Hi." })
      const pieces = fakeFetch(stream(sse([
        { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } },
        { ...delta({ content: "Hi." }, "stop"), usage: bad },
      ])))
      const read = await over(pieces.fetch, options(priced), streamed)
      expect(read.outcome._tag).toBe("Success")
      for (const [sent, totals] of [[single.sent, generated.totals], [pieces.sent, read.totals]] as const) {
        const bytes = new TextEncoder().encode(JSON.stringify(sent[0]!.body)).length
        expect(totals).toEqual({ settled: (bytes * price.input + 1000 * price.output) / 1_000_000, reserved: 0 })
      }
    }
  })

  test("invalid bills from a whole answer, a stream and an embedding cannot buy another call under a shared cap", async () => {
    // Each chat call holds 25 cents. The embedding consumes part of the last 25 cents.
    const spend = { prices: { [MODEL]: { input: 0, output: 250_000 }, embedding: { input: 1, output: 0 } }, caps: { total: 0.75 } }
    const stack = Layer.merge(
      openAiCompatibleModel(options(spend, { maxOutputTokens: 1 })),
      openAiCompatibleEmbedder({ model: "embedding", baseUrl: BASE, spend }),
    ).pipe(Layer.provideMerge(modelSpendMemory))
    const usage = { cost: "-1" }
    const { fetch, sent } = fakeFetch(({ url, body }) => {
      if (url.endsWith("/embeddings")) return Response.json({ data: [{ index: 0, embedding: [1, 0] }], usage })
      if (body["stream"] === true) return stream(sse([{ ...delta({ content: "Hi." }, "stop"), usage }]))()
      return whole({ choices: [{ message: { content: "Hi." }, finish_reason: "stop" }], usage })()
    })
    const run = await Effect.runPromise(Effect.gen(function* () {
      yield* LanguageModel.generateText({ prompt })
      yield* streamed
      yield* (yield* Embedder).embed(["hello"], "query")
      const last = yield* Effect.result(LanguageModel.generateText({ prompt }))
      return { refused: Result.isFailure(last) && isSpendRefusal(last.failure), totals: yield* (yield* ModelSpend).totals }
    }).pipe(Effect.provide(stack), Effect.provideService(FetchHttpClient.Fetch, fetch)))
    expect(sent).toHaveLength(3)
    const bytes = new TextEncoder().encode(JSON.stringify(sent[2]!.body)).length
    expect(run).toEqual({ refused: true, totals: { settled: 0.5 + bytes / 1_000_000, reserved: 0 } })
  })

  test("says in each failure's reason whether another try is worth it; a refusal releases its hold, a 5xx settles at it", async () => {
    const statuses = [401, 403, 402, 400, 429, 503]
    const runs = await Promise.all(statuses.map((status) => over(fakeFetch(stream("{\"error\":{\"message\":\"no\"}}", status)).fetch, options(priced), streamed)))
    expect(runs.map((run) => failureOf(run.outcome))).toEqual([
      ["AuthenticationError", false], ["AuthenticationError", false], ["QuotaExhaustedError", false], ["InvalidRequestError", false], ["RateLimitError", true], ["InternalProviderError", true],
    ])
    expect(runs.map((run) => run.totals.settled > 0)).toEqual([false, false, false, false, false, true])
    expect(runs.every((run) => run.totals.reserved === 0)).toBe(true)
  })

  test("a stalled or oversized streamed error body is cancelled, preserving the status and the hold decision", async () => {
    for (const status of [429, 503]) {
      let cancelled = false
      const { fetch } = fakeFetch(() => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(1))
          if (status === 503) controller.enqueue(new Uint8Array(16 * 1024))
        },
        cancel() { cancelled = true },
      }), { status }))
      const idle = status === 429 ? "20 millis" : "10 seconds"
      const run = await over(fetch, options(priced, { timeouts: { idle } }), streamed.pipe(Effect.timeout("2 seconds")))
      expect(failureOf(run.outcome)).toEqual([status === 429 ? "RateLimitError" : "InternalProviderError", true])
      expect(cancelled).toBe(true)
      expect(run.totals.reserved).toBe(0)
      expect(run.totals.settled > 0).toBe(status === 503)
    }
  })

  test("a provider that fails part way and a connection that ends early fail, worth another try, settled at the hold", async () => {
    const partWay = `data: ${JSON.stringify(delta({ content: "12" }))}\n\ndata: {"error":{"message":"upstream reset"}}\n\n`
    const early = sse([delta({ content: "12 × 3" })], false)
    const runs = await Promise.all([partWay, early].map((body) => over(fakeFetch(stream(body)).fetch, options(priced), streamed)))
    expect(runs.map((run) => failureOf(run.outcome))).toEqual([["InternalProviderError", true], ["NetworkError", true]])
    const hold = runs[0]!.totals.settled
    expect(hold).toBeGreaterThan(1000 * 4 / 1_000_000)
    expect(runs.map((run) => run.totals)).toEqual([{ settled: hold, reserved: 0 }, { settled: hold, reserved: 0 }])
  })

  test("an answer cut by its output cap before any word fails, not worth another try", async () => {
    const run = await over(fakeFetch(stream(sse([delta({ reasoning: "thinking" }, "length"), { choices: [], usage }]))).fetch, options(priced), streamed)
    expect(failureOf(run.outcome)).toEqual(["UnknownError", false])
    // Its usage came back: it is settled at what was billed.
    expect(run.totals).toEqual({ settled: 0.0002205, reserved: 0 })
  })

  test("an interrupted call is settled at the amount it held", async () => {
    const started = Effect.runSync(Deferred.make<void>())
    const hanging = (_: Sent, signal: AbortSignal) => new Response(new ReadableStream({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta({ content: "12" }))}\n\n`))
        Effect.runSync(Deferred.succeed(started, undefined))
        signal.addEventListener("abort", () => controller.error(new Error("aborted")))
      },
    }), { status: 200 })
    const run = await over(fakeFetch(hanging).fetch, options(priced), Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(streamed)
      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
    }))
    expect(run.outcome._tag).toBe("Success")
    expect(run.totals.reserved).toBe(0)
    expect(run.totals.settled).toBeGreaterThan(1000 * 4 / 1_000_000)
  })

  test("a connection refused before the request left releases the hold, worth another try", async () => {
    const refused = () => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }))
    const run = await over(fakeFetch(refused).fetch, options(priced), streamed)
    expect(failureOf(run.outcome)).toEqual(["NetworkError", true])
    expect(run.totals).toEqual({ settled: 0, reserved: 0 })
  })

  test("headers that do not come in time, and an answer that stops coming, fail as a lost connection and settle at the hold", async () => {
    const never = (_: Sent, signal: AbortSignal) => new Promise<Response>((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("aborted"))) })
    const stalls = () => new Response(new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta({ content: "1" }))}\n\n`)) }), { status: 200 })
    const timeouts = { response: "30 millis", idle: "30 millis" } as const
    const runs = await Promise.all([never, stalls].map((answer) => over(fakeFetch(answer).fetch, options(priced, { timeouts }), streamed)))
    expect(runs.map((run) => failureOf(run.outcome))).toEqual([["NetworkError", true], ["NetworkError", true]])
    expect(runs.map((run) => run.totals.settled > 0 && run.totals.reserved === 0)).toEqual([true, true])
  })

  test("the ledger's cap refuses a call before it is sent: the failure is the ledger's refusal, and nothing is held", async () => {
    const { fetch, sent } = fakeFetch(stream(words))
    const run = await over(fetch, options({ ...priced, caps: { total: 0.001 } }), streamed)
    expect(sent).toEqual([])
    expect(isSpendRefusal(run.outcome._tag === "Failure" ? run.outcome.failure : undefined)).toBe(true)
    expect(failureOf(run.outcome)).toEqual(["InvalidRequestError", false])
    expect(run.totals).toEqual({ settled: 0, reserved: 0 })
  })

  test("a model with no price is refused before it is sent, unless the host marks it uncapped; then nothing is held and the bill settles", async () => {
    const unpriced = callWith({ prices: {} })
    const uncapped = callWith({ prices: {}, uncapped: [MODEL] })
    const [refused, sentUncapped] = await Promise.all([unpriced, uncapped])
    expect([failureOf(refused!.run.outcome), refused!.sent.length, refused!.run.outcome._tag === "Failure" && isSpendRefusal(refused!.run.outcome.failure)]).toEqual([["InvalidRequestError", false], 0, false])
    expect([sentUncapped!.run.outcome._tag, sentUncapped!.sent.length, sentUncapped!.run.totals]).toEqual(["Success", 1, { settled: 0.0002205, reserved: 0 }])
  })

  test("a priced call with no output bound is refused before it is sent; the price's maxOutput bounds it and is sent as its cap", async () => {
    const none = await callWith({ prices: { [MODEL]: price } }, {}, false)
    const fromPrice = await callWith({ prices: { [MODEL]: { ...price, maxOutput: 300 } } }, { outputField: "max_completion_tokens" }, false)
    expect([failureOf(none.run.outcome), none.sent.length]).toEqual([["InvalidRequestError", false], 0])
    expect([fromPrice.run.outcome._tag, fromPrice.sent[0]!.body["max_completion_tokens"], fromPrice.sent[0]!.body["max_tokens"]]).toEqual(["Success", 300, undefined])
  })

  test("a request it cannot send is refused before it leaves, in words: a file of another type, a PDF by its address, a file over the bound, a schema with no object at its root, a field a request is made of", async () => {
    const fileOf = (mediaType: string, data: string | Uint8Array | URL) => Prompt.make([{ role: "user", content: [{ type: "text", text: "Read this." }, { type: "file", mediaType, data }] }])
    const { fetch, sent } = fakeFetch(stream(words))
    const asked = (file: Prompt.Prompt) => over(fetch, options(priced), LanguageModel.streamText({ prompt: file }).pipe(Stream.runCollect))
    const runs = await Promise.all([
      asked(fileOf("text/csv", new Uint8Array([1]))),
      asked(fileOf("application/pdf", "https://doc.test/a.pdf")),
      asked(fileOf("image/png", new Uint8Array(OPENAI_COMPATIBLE_FILE_LIMIT + 1))),
      over(fetch, options(priced), LanguageModel.generateObject({ prompt, schema: Schema.Union([Schema.Struct({ n: Schema.Number }), Schema.Struct({ s: Schema.String })]) })),
      over(fetch, options(priced, { extra: { model: "another" } }), streamed),
    ])
    expect(runs.map((run) => failureOf(run.outcome))).toEqual([
      ["InvalidRequestError", false], ["InvalidRequestError", false], ["InvalidRequestError", false], ["UnsupportedSchemaError", false], ["InvalidRequestError", false],
    ])
    const said = runs.map((run) => (run.outcome._tag === "Failure" && AiError.isAiError(run.outcome.failure) && Predicate.hasProperty(run.outcome.failure.reason, "description") ? run.outcome.failure.reason.description : ""))
    expect(said.slice(0, 3)).toEqual([
      "this provider sends a user's images and PDFs: a file of type text/csv cannot be sent",
      "a PDF given by its address cannot be sent: chat completions take a PDF's bytes alone",
      `a file of ${OPENAI_COMPATIBLE_FILE_LIMIT + 1} bytes cannot be sent: a file may hold at most ${OPENAI_COMPATIBLE_FILE_LIMIT} bytes (20 MiB)`,
    ])
    expect(said[3]).toStartWith("the structured answer's schema cannot be sent as a strict JSON schema: ")
    expect(said[4]).toBe("the extra body fields model are fields a request is made of, and are not sent")
    expect(sent).toEqual([])
    expect(runs.map((run) => run.totals)).toEqual(runs.map(() => ({ settled: 0, reserved: 0 })))
  })

  test("more refused before it leaves, in words: a base64 file over the bound, a data: URL that is not base64, an image/* of no known type, a field that multiplies the answer, a value that is no JSON", async () => {
    const fileOf = (mediaType: string, data: string | Uint8Array) => Prompt.make([{ role: "user", content: [{ type: "file", mediaType, data }] }])
    const asked = (file: Prompt.Prompt) => LanguageModel.streamText({ prompt: file }).pipe(Stream.runCollect)
    const unjson = Prompt.make([
      { role: "user", content: [{ type: "text", text: "Add." }] },
      { role: "assistant", content: [{ type: "tool-call", id: "call-1", name: "add", params: { a: 2, b: 3 }, providerExecuted: false }] },
      { role: "tool", content: [{ type: "tool-result", id: "call-1", name: "add", isFailure: false, result: { big: 10n }, providerExecuted: false }] },
    ])
    // A host's field typed as JSON that holds no JSON when it runs (from untyped code): a bigint.
    const notJson: Schema.JsonObject = {}
    Reflect.set(notJson, "prompt_cache_key", 10n)
    const { fetch, sent } = fakeFetch(stream(words))
    const runs = await Promise.all([
      over(fetch, options(priced), asked(fileOf("image/png", "A".repeat(Math.ceil((OPENAI_COMPATIBLE_FILE_LIMIT + 1) * 4 / 3) + 4)))),
      over(fetch, options(priced), asked(fileOf("image/svg+xml", "data:image/svg+xml,%3Csvg%3E%3C/svg%3E"))),
      over(fetch, options(priced), asked(fileOf("image/*", new Uint8Array([1, 2, 3, 4])))),
      over(fetch, options(priced, { extra: { n: 3 } }), streamed),
      over(fetch, options(priced), LanguageModel.streamText({ prompt: unjson }).pipe(Stream.runCollect)),
      over(fetch, options(priced), LanguageModel.generateText({ prompt }).pipe(Effect.provideService(OpenAiCompatibleRequest, { body: notJson }))),
    ])
    expect(runs.map((run) => failureOf(run.outcome))).toEqual(runs.map(() => ["InvalidRequestError", false]))
    const said = runs.map((run) => descriptionOf(run.outcome))
    expect(said.slice(0, 4)).toEqual([
      `a file of ${Math.floor((Math.ceil((OPENAI_COMPATIBLE_FILE_LIMIT + 1) * 4 / 3) + 4) * 3 / 4)} bytes cannot be sent: a file may hold at most ${OPENAI_COMPATIBLE_FILE_LIMIT} bytes (20 MiB)`,
      "a file given as a data: URL that is not base64 cannot be sent",
      "an image of type image/* whose bytes are no PNG, JPEG, GIF or WebP cannot be sent: name its type",
      "the extra body fields n are fields a request is made of, and are not sent",
    ])
    expect(said[4]).toStartWith("the result of the call call-1 cannot be sent as JSON: ")
    expect(said[5]).toStartWith("the request's body fields are not JSON: ")
    expect(sent).toEqual([])
    expect(runs.map((run) => run.totals)).toEqual(runs.map(() => ({ settled: 0, reserved: 0 })))
  })

  test("a user's image is sent as an image_url part beside the text, its bytes as a data: URL labelled with its type (image/* by its own data: URL or its first bytes) or its address as it is; a PDF's bytes as a file part", async () => {
    const { fetch, sent } = fakeFetch(stream(words))
    const looked = Prompt.make([{ role: "user", content: [
      { type: "text", text: "What is in these?" },
      { type: "file", mediaType: "image/png", data: new Uint8Array([1, 2, 3]) },
      { type: "file", mediaType: "image/*", data: new URL("https://img.test/cat.jpg") },
      { type: "file", mediaType: "image/webp", data: "data:image/webp;base64,AAAA" },
      { type: "file", mediaType: "image/*", data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
      { type: "file", mediaType: "image/*", data: "data:image/gif;base64,R0lGODlh" },
      { type: "file", mediaType: "application/pdf", fileName: "terms.pdf", data: new Uint8Array([37, 80, 68, 70]) },
    ] }])
    const run = await over(fetch, options(priced), LanguageModel.streamText({ prompt: looked }).pipe(Stream.runCollect))
    expect(run.outcome._tag).toBe("Success")
    expect(sent[0]!.body["messages"]).toEqual([{ role: "user", content: [
      { type: "text", text: "What is in these?" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AQID" } },
      { type: "image_url", image_url: { url: "https://img.test/cat.jpg" } },
      { type: "image_url", image_url: { url: "data:image/webp;base64,AAAA" } },
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      { type: "image_url", image_url: { url: "data:image/gif;base64,R0lGODlh" } },
      { type: "file", file: { filename: "terms.pdf", file_data: "data:application/pdf;base64,JVBERg==" } },
    ] }])
  })

  test("an answer asked for whole is one request with no stream: its text and calls read whole, on its span, settled at what was billed", async () => {
    const { fetch, sent } = fakeFetch(whole({
      id: "chatcmpl-1", object: "chat.completion", model: MODEL,
      choices: [{ index: 0, message: { role: "assistant", content: "12 × 3 = 36.", tool_calls: [{ id: "call-a", type: "function", function: { name: "add", arguments: "{\"a\":2,\"b\":3}" } }] }, finish_reason: "tool_calls" }],
      usage,
    }))
    const { spans, tracer } = recording()
    const run = await over(fetch, options(priced), LanguageModel.generateText({ prompt, toolkit: tools, disableToolCallResolution: true }).pipe(
      Effect.map((response) => ({ text: response.text, calls: response.toolCalls.map((call) => [call.id, call.name, call.params]), finish: response.finishReason })),
      Effect.withTracer(tracer),
    ))
    expect(run.outcome).toMatchObject({ _tag: "Success", success: { text: "12 × 3 = 36.", calls: [["call-a", "add", { a: 2, b: 3 }]], finish: "tool-calls" } })
    expect(sent.length).toBe(1)
    expect([sent[0]!.body["stream"], sent[0]!.body["stream_options"], sent[0]!.body["max_tokens"], sent[0]!.headers.get("accept")]).toEqual([undefined, undefined, 1000, "application/json"])
    expect(run.totals).toEqual({ settled: 0.0002205, reserved: 0 })
    const [answered] = spans.filter((span) => span.name === "LanguageModel.generateText")
    expect(Object.fromEntries(answered!.attributes)).toMatchObject({
      "gen_ai.provider.name": "openai", "gen_ai.request.model": MODEL, "gen_ai.response.model": MODEL, "gen_ai.response.finish_reasons": ["tool-calls"],
      "gen_ai.usage.input_tokens": 411, "gen_ai.usage.output_tokens": 81, "gen_ai.usage.cache_read.input_tokens": 256,
    })
  })

  test("an answer asked for whole that the provider failed in, that is no answer or that holds no choice fails, worth another try; what it reported settles it", async () => {
    const bodies = [
      whole({ error: { message: "upstream reset" } }),
      whole({ error: "upstream overloaded" }),
      () => new Response("not json", { status: 200 }),
      whole({ choices: [], usage }),
      whole({ error: { message: "down" } }, 503),
    ]
    const runs = await Promise.all(bodies.map((answer) => over(fakeFetch(answer).fetch, options(priced), LanguageModel.generateText({ prompt }))))
    expect(runs.map((run) => failureOf(run.outcome))).toEqual([
      ["InternalProviderError", true],
      ["InternalProviderError", true],
      ["InternalProviderError", true],
      ["InternalProviderError", true],
      ["InternalProviderError", true],
    ])
    expect(descriptionOf(runs[1]!.outcome)).toBe("the provider failed in its answer: upstream overloaded")
    expect(descriptionOf(runs[3]!.outcome)).toBe("the provider's answer held no choice")
    const hold = runs[0]!.totals.settled
    expect(hold).toBeGreaterThan(1000 * 4 / 1_000_000)
    expect(runs.map((run) => run.totals)).toEqual([{ settled: hold, reserved: 0 }, { settled: hold, reserved: 0 }, { settled: hold, reserved: 0 }, { settled: 0.0002205, reserved: 0 }, { settled: hold, reserved: 0 }])
  })

  test("an answer asked for whole cut at its cap, refused by the model or stopped by a content filter fails, not worth another try, settled at what was billed, its span told how it finished", async () => {
    const choice = (message: unknown, finish: string) => whole({ choices: [{ message, finish_reason: finish }], usage })
    const { spans, tracer } = recording()
    const runs = await Promise.all([
      over(fakeFetch(choice({ content: "12 × 3 = " }, "length")).fetch, options(priced), LanguageModel.generateText({ prompt }).pipe(Effect.withTracer(tracer))),
      over(fakeFetch(choice({ content: "{\"n\":3" }, "length")).fetch, options(priced), LanguageModel.generateObject({ prompt, schema: Schema.Struct({ n: Schema.Finite }) })),
      over(fakeFetch(choice({ content: null, refusal: "I can't help with that." }, "stop")).fetch, options(priced), LanguageModel.generateObject({ prompt, schema: Schema.Struct({ n: Schema.Finite }) })),
      over(fakeFetch(choice({ content: "" }, "content_filter")).fetch, options(priced), LanguageModel.generateText({ prompt })),
    ])
    expect(runs.map((run) => failureOf(run.outcome))).toEqual([["UnknownError", false], ["UnknownError", false], ["ContentPolicyError", false], ["ContentPolicyError", false]])
    expect(runs.map((run) => descriptionOf(run.outcome))).toEqual([
      "the answer was cut at its output cap before it was whole",
      "the answer was cut at its output cap before it was whole",
      "the model refused: I can't help with that.",
      "the provider's content filter stopped the answer",
    ])
    expect(runs.map((run) => run.totals)).toEqual(runs.map(() => ({ settled: 0.0002205, reserved: 0 })))
    const [cut] = spans.filter((span) => span.name === "LanguageModel.generateText")
    expect(Object.fromEntries(cut!.attributes)).toMatchObject({ "gen_ai.response.finish_reasons": ["length"], "gen_ai.usage.input_tokens": 411, "gen_ai.usage.output_tokens": 81 })
  })

  test("a streamed answer the model refused or a content filter stopped fails, not worth another try; one cut at its cap after words ends with them handed on and its finish length", async () => {
    const runs = await Promise.all([
      sse([delta({ refusal: "I can't " }), delta({ refusal: "help." }, "stop"), { choices: [], usage }]),
      sse([delta({ content: "Once upon" }, "content_filter"), { choices: [], usage }]),
      sse([delta({ content: "Once upon" }, "length"), { choices: [], usage }]),
    ].map((body) => over(fakeFetch(stream(body)).fetch, options(priced), streamed)))
    expect(runs.map((run) => failureOf(run.outcome))).toEqual([["ContentPolicyError", false], ["ContentPolicyError", false], ["none"]])
    expect(descriptionOf(runs[0]!.outcome)).toBe("the model refused: I can't help.")
    expect(runs[2]!.outcome._tag === "Success" ? runs[2]!.outcome.success.at(-1) : undefined).toMatchObject({ type: "finish", reason: "length" })
  })

  test("an answer asked for whole waits timeouts.whole for all of it, not response or idle: headers late past response answer; headers or a body that do not come within whole fail as a lost connection, settled at the hold", async () => {
    const answered = { choices: [{ message: { content: "Done." }, finish_reason: "stop" }], usage }
    const late = (_: Sent, signal: AbortSignal) => new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json(answered)), 80)
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")) })
    })
    const never = (_: Sent, signal: AbortSignal) => new Promise<Response>((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("aborted"))) })
    const stalls = () => new Response(new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode("{\"choices\":[")) }), { status: 200 })
    const asked = (answer: Answer, timeouts: NonNullable<OpenAiCompatibleOptions["timeouts"]>) => over(fakeFetch(answer).fetch, options(priced, { timeouts }), Effect.map(LanguageModel.generateText({ prompt }), (response) => response.text))
    const [patient, ...runs] = await Promise.all([
      asked(late, { response: "20 millis", idle: "20 millis", whole: "5 seconds" }),
      asked(never, { response: "5 seconds", whole: "40 millis" }),
      asked(stalls, { idle: "5 seconds", whole: "40 millis" }),
    ])
    expect(patient!.outcome).toMatchObject({ _tag: "Success", success: "Done." })
    expect(runs.map((run) => failureOf(run.outcome))).toEqual([["NetworkError", true], ["NetworkError", true]])
    expect(runs.map((run) => descriptionOf(run.outcome))).toEqual(["the answer did not come whole within 40ms", "the answer did not come whole within 40ms"])
    expect(runs.map((run) => run.totals.settled > 0 && run.totals.reserved === 0)).toEqual([true, true])
  })

  test("an answer asked for whole: a connection refused before it left releases the hold; an interruption after it left settles at the hold", async () => {
    const refused = () => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }))
    const unsent = await over(fakeFetch(refused).fetch, options(priced), LanguageModel.generateText({ prompt }))
    expect([failureOf(unsent.outcome), unsent.totals]).toEqual([["NetworkError", true], { settled: 0, reserved: 0 }])
    const started = Effect.runSync(Deferred.make<void>())
    const hanging = (_: Sent, signal: AbortSignal) => new Promise<Response>((_resolve, reject) => {
      Effect.runSync(Deferred.succeed(started, undefined))
      signal.addEventListener("abort", () => reject(new Error("aborted")))
    })
    const cut = await over(fakeFetch(hanging).fetch, options(priced), Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(LanguageModel.generateText({ prompt }))
      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
    }))
    expect(cut.outcome._tag).toBe("Success")
    expect([cut.totals.reserved, cut.totals.settled > 1000 * 4 / 1_000_000]).toEqual([0, true])
  })

  test("a structured answer is asked for by its schema as a strict JSON schema, in one request with no stream, and decoded by the same rules", async () => {
    const { fetch, sent } = fakeFetch(whole({ choices: [{ message: { role: "assistant", content: "{\"n\":36,\"note\":null}" }, finish_reason: "stop" }], usage }))
    const Sum = Schema.Struct({ n: Schema.Finite, note: Schema.optional(Schema.String) })
    const run = await over(fetch, options(priced), Effect.map(LanguageModel.generateObject({ prompt, schema: Sum, objectName: "the sum" }), (response) => response.value))
    expect(run.outcome).toMatchObject({ _tag: "Success", success: { n: 36 } })
    expect(run.outcome._tag === "Success" ? Object.keys(run.outcome.success) : []).toEqual(["n"])
    expect(sent[0]!.body["stream"]).toBeUndefined()
    // The schema is Effect AI's for OpenAI's strict mode: every field required, an optional one nullable, no other field.
    expect(sent[0]!.body["response_format"]).toMatchObject({
      type: "json_schema",
      json_schema: {
        name: "the_sum",
        strict: true,
        schema: { type: "object", properties: { n: { type: "number" } }, required: ["n", "note"], additionalProperties: false },
      },
    })
    expect(JSON.stringify(sent[0]!.body["response_format"])).toContain("\"note\":{\"anyOf\":[{\"type\":\"string\"},{\"type\":\"null\"}")
    expect(run.totals).toEqual({ settled: 0.0002205, reserved: 0 })
  })

  test("a call's own body fields go over the layer's extra, one level deep, for that call alone; one a request is made of is refused before it is sent", async () => {
    const { fetch, sent } = fakeFetch((one) => (one.body["stream"] === true ? stream(words)() : whole({ choices: [{ message: { content: "Hi." }, finish_reason: "stop" }], usage })()))
    const layer = options(priced, { extra: { providerOptions: { gateway: { order: ["baseten"] } }, reasoning_effort: "low" } })
    const own = { body: { prompt_cache_key: "conversation-7", providerOptions: { gateway: { order: ["another-provider"] } } } }
    const run = await over(fetch, layer, Effect.gen(function* () {
      yield* LanguageModel.streamText({ prompt }).pipe(Stream.provideService(OpenAiCompatibleRequest, own), Stream.runCollect)
      yield* LanguageModel.generateText({ prompt }).pipe(Effect.provideService(OpenAiCompatibleRequest, own))
      yield* LanguageModel.generateText({ prompt })
      return yield* Effect.result(LanguageModel.generateText({ prompt }).pipe(Effect.provideService(OpenAiCompatibleRequest, { body: { messages: [], prompt_cache_key: "x" } })))
    }))
    expect(sent.map((one) => [one.body["stream"], one.body["prompt_cache_key"], one.body["providerOptions"], one.body["reasoning_effort"]])).toEqual([
      [true, "conversation-7", { gateway: { order: ["another-provider"] } }, "low"],
      [undefined, "conversation-7", { gateway: { order: ["another-provider"] } }, "low"],
      [undefined, undefined, { gateway: { order: ["baseten"] } }, "low"],
    ])
    const refused = run.outcome._tag === "Success" ? run.outcome.success : undefined
    expect(refused?._tag === "Failure" && AiError.isAiError(refused.failure) ? [refused.failure.reason._tag, refused.failure.message] : []).toEqual([
      "InvalidRequestError", "OpenAiCompatible.generateText: Invalid request. the request's body fields messages are fields a request is made of, and are not sent",
    ])
    expect(sent.length).toBe(3)
  })

  test("a call's parameters stream as tool-params parts in the order they come, each call previewed under the id it is handed on with, then whole", async () => {
    const noId = sse([
      delta({ tool_calls: [{ index: 0, function: { name: "add", arguments: "{\"a\":" } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: "1,\"b\":1}" } }] }, "tool_calls"),
      { choices: [], usage },
    ])
    const runs = await Promise.all([twoCalls, noId].map((body) => over(fakeFetch(stream(body)).fetch, options(priced), streamed)))
    const [two, unnamed] = [runs[0]!, runs[1]!]
    const shown = (run: typeof two) => (run.outcome._tag === "Success" ? run.outcome.success : []).flatMap((part) => Match.value(part).pipe(
      Match.discriminator("type")("tool-params-start", (start) => [["start", start.id, start.name]]),
      Match.discriminator("type")("tool-params-delta", (piece) => [["delta", piece.id, piece.delta]]),
      Match.discriminator("type")("tool-params-end", (end) => [["end", end.id]]),
      Match.discriminator("type")("tool-call", (call) => [["call", call.id, call.name, call.params]]),
      Match.orElse(() => []),
    ))
    expect(shown(two)).toEqual([
      ["start", "call-a", "add"],
      ["delta", "call-a", "{\"a\": 2, \"b\": 3}"],
      ["start", "call-b", "add"],
      ["delta", "call-b", "{\"a\": 4,"],
      ["delta", "call-b", " \"b\": 5}"],
      ["end", "call-a"],
      ["call", "call-a", "add", { a: 2, b: 3 }],
      ["end", "call-b"],
      ["call", "call-b", "add", { a: 4, b: 5 }],
    ])
    expect(shown(unnamed)).toEqual([["start", "call_0", "add"], ["delta", "call_0", "{\"a\":"], ["delta", "call_0", "1,\"b\":1}"], ["end", "call_0"], ["call", "call_0", "add", { a: 1, b: 1 }]])
  })

  test("two calls whose pieces interleave by index are previewed as they come and handed on whole in the order asked; an id made for a call never repeats another's", async () => {
    const interleaved = sse([
      delta({ tool_calls: [{ index: 1, id: "call_0", function: { name: "add", arguments: "{\"a\":" } }] }),
      delta({ tool_calls: [{ index: 0, function: { name: "add", arguments: "{\"a\":" } }] }),
      delta({ tool_calls: [{ index: 1, function: { arguments: "4,\"b\":5}" } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: "2,\"b\":3}" } }] }, "tool_calls"),
      { choices: [], usage },
    ])
    const run = await over(fakeFetch(stream(interleaved)).fetch, options(priced), streamed)
    const parts = run.outcome._tag === "Success" ? run.outcome.success : []
    expect(parts.flatMap((part) => Match.value(part).pipe(
      Match.discriminator("type")("tool-params-start", (start) => [["start", start.id]]),
      Match.discriminator("type")("tool-params-delta", (piece) => [["delta", piece.id, piece.delta]]),
      Match.discriminator("type")("tool-params-end", (end) => [["end", end.id]]),
      Match.discriminator("type")("tool-call", (call) => [["call", call.id, call.params]]),
      Match.orElse(() => []),
    ))).toEqual([
      ["start", "call_0"], ["delta", "call_0", "{\"a\":"],
      ["start", "call_0_1"], ["delta", "call_0_1", "{\"a\":"],
      ["delta", "call_0", "4,\"b\":5}"],
      ["delta", "call_0_1", "2,\"b\":3}"],
      ["end", "call_0_1"], ["call", "call_0_1", { a: 2, b: 3 }],
      ["end", "call_0"], ["call", "call_0", { a: 4, b: 5 }],
    ])
    // Asked for whole, a call with no id takes one no other call has.
    const wholeRun = await over(fakeFetch(whole({ choices: [{ message: { tool_calls: [{ function: { name: "add", arguments: "{\"a\":1,\"b\":1}" } }, { id: "call_0", function: { name: "add", arguments: "{\"a\":2,\"b\":2}" } }] }, finish_reason: "tool_calls" }], usage })).fetch,
      options(priced), Effect.map(LanguageModel.generateText({ prompt, toolkit: tools, disableToolCallResolution: true }), (response) => response.toolCalls.map((call) => call.id)))
    expect(wholeRun.outcome).toMatchObject({ _tag: "Success", success: ["call_0_1", "call_0"] })
  })

  test("a call whose arguments are no JSON object is handed on with the text that came as its parameters, whatever the finish: cut mid-string under tool_calls or length, a bare string, a list", async () => {
    const deferred = LanguageModel.streamText({ prompt, toolkit: tools, disableToolCallResolution: true, toolCallValidation: "deferred" }).pipe(Stream.runCollect)
    // As a provider sent it when the call outgrew the output cap: every token used, the finish still tool_calls.
    const cutAt = (finish: string, args: ReadonlyArray<string>) => sse([
      delta({ tool_calls: [{ index: 0, id: "c1", function: { name: "add", arguments: args[0] } }] }),
      ...args.slice(1).map((piece) => delta({ tool_calls: [{ index: 0, function: { arguments: piece } }] })),
      delta({}, finish),
      { choices: [], usage: { prompt_tokens: 40, completion_tokens: 1000 } },
    ])
    const paramsOf = async (body: string) => {
      const run = await over(fakeFetch(stream(body)).fetch, options(priced), deferred)
      return (run.outcome._tag === "Success" ? run.outcome.success : []).flatMap((part): ReadonlyArray<unknown> => Match.value(part).pipe(
        Match.discriminator("type")("tool-call", (call) => [call.params]),
        Match.discriminator("type")("finish", (finish) => [finish.reason]),
        Match.orElse(() => []),
      ))
    }
    expect(await paramsOf(cutAt("tool_calls", ["{\"a\": 2, \"b\"", ": \"three and a ha"]))).toEqual(["{\"a\": 2, \"b\": \"three and a ha", "tool-calls"])
    expect(await paramsOf(cutAt("length", ["{\"a\": 2, \"b\"", ": \"three and a ha"]))).toEqual(["{\"a\": 2, \"b\": \"three and a ha", "length"])
    expect(await paramsOf(cutAt("tool_calls", ["\"two and three\""]))).toEqual(["\"two and three\"", "tool-calls"])
    expect(await paramsOf(cutAt("tool_calls", ["[2, 3]"]))).toEqual(["[2, 3]", "tool-calls"])
    // A call with no arguments at all is still an empty object, and whole arguments are the object they are.
    expect(await paramsOf(cutAt("tool_calls", [""]))).toEqual([{}, "tool-calls"])
    expect(await paramsOf(cutAt("tool_calls", ["{\"a\": 2, \"b\": 3}"]))).toEqual([{ a: 2, b: 3 }, "tool-calls"])
  })

  test("an answer asked for whole whose call's arguments are no JSON object hands the call on with the text that came", async () => {
    const asked = (args: string) => over(fakeFetch(whole({ choices: [{ message: { tool_calls: [{ id: "c1", function: { name: "add", arguments: args } }] }, finish_reason: "tool_calls" }], usage })).fetch,
      options(priced), Effect.map(LanguageModel.generateText({ prompt, toolkit: tools, disableToolCallResolution: true, toolCallValidation: "deferred" }), (response) => response.toolCalls.map((call) => call.params)))
    expect((await asked("{\"a\": 2, \"b\": \"three and a ha")).outcome).toMatchObject({ _tag: "Success", success: ["{\"a\": 2, \"b\": \"three and a ha"] })
    expect((await asked("\"two and three\"")).outcome).toMatchObject({ _tag: "Success", success: ["\"two and three\""] })
    expect((await asked("{\"a\": 2, \"b\": 3}")).outcome).toMatchObject({ _tag: "Success", success: [{ a: 2, b: 3 }] })
  })

  test("a kernel host's turn over it: a call cut at the output cap is a failed result saying it arrived incomplete, and the model, asked again in the same turn, answers", async () => {
    const cut = "{\"a\":2,\"b\":\"three and a ha"
    const { fetch, sent } = fakeFetch((sent) => stream(Array.isArray(sent.body["messages"]) && sent.body["messages"].length > 2
      ? sse([delta({ content: "I will send it in smaller calls." }, "stop"), { choices: [], usage: { prompt_tokens: 60, completion_tokens: 8 } }])
      : sse([
        delta({ tool_calls: [{ index: 0, id: "c1", function: { name: "add", arguments: cut } }] }, "tool_calls"),
        { choices: [], usage: { prompt_tokens: 40, completion_tokens: 1000 } },
      ]))())
    const added: Array<unknown> = []
    const turn = Effect.gen(function* () {
      const all = yield* Sessions
      const conversation = yield* all.create({ owner: "host" })
      return yield* Effect.scoped(Effect.gen(function* () {
        const session = yield* all.open(conversation)
        const toolkit = yield* tools
        yield* session.append(userMessage("What is 2 + 3?"))
        for (let step = 1; step <= 3; step++) {
          const history = yield* (yield* Memory).context(session)
          const answer = yield* modelAnswer((yield* LanguageModel.LanguageModel).streamText({ prompt: Prompt.make([{ role: "system", content: "Use a tool." }, ...history]), toolkit: tools, disableToolCallResolution: true, toolCallValidation: "deferred" }), session)
          if (answer.toolCalls.length === 0) return answer.text
          for (const call of answer.toolCalls) yield* callTool(toolkit, call, session)
        }
        return "stopped"
      }))
    })
    const host = flatMemory.pipe(Layer.provideMerge(sessions()), Layer.provideMerge(inProcessJournal()), Layer.provideMerge(kernel()), Layer.provideMerge(tools.toLayer({ add: (params) => Effect.sync(() => {
      added.push(params)
      return 0
    }) })))
    const run = await over(fetch, options(priced), turn.pipe(Effect.provide(host)))
    expect(run.outcome).toMatchObject({ _tag: "Success", success: "I will send it in smaller calls." })
    expect(added).toEqual([])
    // The second request sends the call as it came and, under its id, why it did not run.
    expect((sent[1]?.body["messages"] as ReadonlyArray<unknown>).slice(2)).toEqual([
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "add", arguments: JSON.stringify(cut) } }] },
      { role: "tool", tool_call_id: "c1", content: JSON.stringify({
        error: "IncompleteArguments",
        message: `The call to add arrived incomplete, so it did not run: its arguments stop after ${cut.length} characters, before they are whole JSON. They were most likely cut off because the call was larger than one answer's output allows. Send the work in smaller calls.`,
      }) },
    ])
  })

  test("a kernel host's turn over it: the model asks for a tool, its parameters shown as they stream, the call runs, the model answers; both calls charged", async () => {
    const { fetch } = fakeFetch((sent) => stream(Array.isArray(sent.body["messages"]) && sent.body["messages"].length > 2
      ? sse([delta({ content: "It is 5." }, "stop"), { choices: [], usage: { prompt_tokens: 50, completion_tokens: 5, cost: 0.0001 } }])
      : sse([
        delta({ tool_calls: [{ index: 0, id: "c1", function: { name: "add", arguments: "{\"a\":2," } }] }),
        delta({ tool_calls: [{ index: 0, function: { arguments: "\"b\":3}" } }] }, "tool_calls"),
        { choices: [], usage: { prompt_tokens: 40, completion_tokens: 8, cost: 0.0002 } },
      ]))())
    const shown: Array<ToolParamsPiece> = []
    const turn = Effect.gen(function* () {
      const all = yield* Sessions
      const conversation = yield* all.create({ owner: "host" })
      const reply = yield* Effect.scoped(Effect.gen(function* () {
        const session = yield* all.open(conversation)
        const toolkit = yield* tools
        yield* session.append(userMessage("What is 2 + 3?"))
        for (let step = 1; step <= 3; step++) {
          const history = yield* (yield* Memory).context(session)
          const answer = yield* modelAnswer((yield* LanguageModel.LanguageModel).streamText({ prompt: Prompt.make([{ role: "system", content: "Use a tool." }, ...history]), toolkit: tools, disableToolCallResolution: true, toolCallValidation: "deferred" }), session, {
            onToolParams: (piece) => Effect.sync(() => { shown.push(piece) }),
          })
          if (answer.toolCalls.length === 0) return answer.text
          for (const call of answer.toolCalls) yield* callTool(toolkit, call, session)
        }
        return "stopped"
      }))
      const journal = yield* all.read(conversation)
      return { reply, names: journal.events.map((event): string => event.name) }
    })
    const host = flatMemory.pipe(Layer.provideMerge(sessions()), Layer.provideMerge(inProcessJournal()), Layer.provideMerge(kernel()), Layer.provideMerge(tools.toLayer({ add: ({ a, b }) => Effect.succeed(a + b) })))
    const run = await over(fetch, options(priced), turn.pipe(Effect.provide(host)))
    expect(run.outcome).toMatchObject({ _tag: "Success", success: { reply: "It is 5." } })
    expect(run.outcome._tag === "Success" ? run.outcome.success.names : []).toEqual([
      "core.session.turn.started", "conversation.user.message", "conversation.assistant.message", "conversation.tool.result", "conversation.assistant.message", "core.session.turn.ended",
    ])
    expect(run.totals.reserved).toBe(0)
    expect(run.totals.settled).toBeCloseTo(0.0003, 12)
    expect(shown).toEqual([{ id: "c1", name: "add", delta: "{\"a\":2," }, { id: "c1", name: "add", delta: "\"b\":3}" }])
  })
})

describe("the OpenAI-compatible provider's body", () => {
  /** The options Effect AI hands a provider for a structured answer, as `generateObject` prepares them. */
  const structuredAsked = Effect.runPromise(Effect.gen(function* () {
    let asked: LanguageModel.ProviderOptions | undefined
    const model = yield* LanguageModel.make({
      generateText: (provider) => Effect.sync(() => {
        asked = provider
        return [{ type: "text" as const, text: "{\"n\":1}" }]
      }),
      streamText: () => Stream.empty,
    })
    yield* LanguageModel.generateObject({ prompt: "Sum it.", schema: Schema.Struct({ n: Schema.Finite }), objectName: "sum/v1" }).pipe(Effect.provideService(LanguageModel.LanguageModel, model))
    return Option.fromNullishOr(asked)
  }))

  test("a structured answer streamed is asked for as one asked whole is, with the stream's fields: the wire carries it, though Effect AI's streamText never asks it", async () => {
    const asked = Option.getOrThrow(await structuredAsked)
    const body = (stream: boolean) => Result.getOrThrow(requestBody(options(priced), asked, Option.some(100), {}, stream))
    const format = { type: "json_schema", json_schema: { name: "sum_v1", strict: true, schema: { type: "object", properties: { n: { type: "number" } }, required: ["n"], additionalProperties: false } } }
    expect([body(true)["response_format"], body(true)["stream"], body(true)["stream_options"]]).toEqual([format, true, { include_usage: true }])
    expect([body(false)["response_format"], body(false)["stream"]]).toEqual([format, undefined])
  })
})

/** One streamed call with these spend options and provider options, over a fetch that answers `words`. */
const callWith = async (spend: SpendOptions, more: Partial<OpenAiCompatibleOptions> = {}, bounded = true) => {
  const { fetch, sent } = fakeFetch(stream(words))
  return { run: await over(fetch, options(spend, more, bounded), streamed), sent }
}

/** A tracer that keeps every span it opens, as Effect's own native spans. */
const recording = () => {
  const spans: Array<Tracer.Span> = []
  const tracer = Tracer.make({ span: (options) => {
    const span = new Tracer.NativeSpan(options)
    spans.push(span)
    return span
  } })
  return { spans, tracer }
}
const callSpans = (spans: ReadonlyArray<Tracer.Span>) => spans.filter((span) => span.name === "LanguageModel.streamText")

describe("the OpenAI-compatible provider's span", () => {
  test("is the call's own span (Effect AI's), given the gen_ai attributes Anthropic's provider sets, reasoning tokens and settled cost, and ended with the stream: whole, cut and interrupted", async () => {
    const asked = { "gen_ai.provider.name": "openai", "gen_ai.operation.name": "chat", "gen_ai.request.model": MODEL, "gen_ai.request.max_tokens": 1000 }

    const whole = recording()
    await over(fakeFetch(stream(words)).fetch, options(priced), streamed.pipe(Effect.withTracer(whole.tracer)))
    const [answered] = callSpans(whole.spans)
    expect(answered?.status._tag).toBe("Ended")
    expect(Object.fromEntries(answered!.attributes)).toMatchObject({
      ...asked,
      "gen_ai.response.model": MODEL,
      "gen_ai.response.finish_reasons": ["stop"],
      "gen_ai.usage.input_tokens": 411,
      "gen_ai.usage.output_tokens": 81,
      "gen_ai.usage.cache_read.input_tokens": 256,
      "gen_ai.usage.reasoning.output_tokens": 11,
      "efferent.model.cost": 0.0002205,
      "efferent.cost.basis": "billed",
    })

    const cut = recording()
    const early = await over(fakeFetch(stream(sse([delta({ content: "12 × 3" })], false))).fetch, options(priced), streamed.pipe(Effect.withTracer(cut.tracer)))
    expect(failureOf(early.outcome)).toEqual(["NetworkError", true])
    const [lost] = callSpans(cut.spans)
    expect(lost?.status._tag).toBe("Ended")
    expect(Object.fromEntries(lost!.attributes)).toMatchObject({
      ...asked,
      "efferent.model.cost": early.totals.settled,
      "efferent.cost.basis": "held",
    })
    expect(lost!.attributes.has("gen_ai.usage.input_tokens")).toBe(false)

    const stopped = recording()
    const started = Effect.runSync(Deferred.make<void>())
    const hanging = (_: Sent, signal: AbortSignal) => new Response(new ReadableStream({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta({ content: "12" }))}\n\n`))
        Effect.runSync(Deferred.succeed(started, undefined))
        signal.addEventListener("abort", () => controller.error(new Error("aborted")))
      },
    }), { status: 200 })
    const aborted = await over(fakeFetch(hanging).fetch, options(priced), Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(streamed)
      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
    }).pipe(Effect.withTracer(stopped.tracer)))
    const [interrupted] = callSpans(stopped.spans)
    expect(interrupted?.status._tag).toBe("Ended")
    expect(Object.fromEntries(interrupted!.attributes)).toMatchObject({
      ...asked,
      "efferent.model.cost": aborted.totals.settled,
      "efferent.cost.basis": "held",
    })
  })

  test("an answer asked whole sets reasoning tokens and settled cost on generateText's span; an answer with no reasoning tokens or refused before it leaves sets neither", async () => {
    const withReasoning = recording()
    const generated = await over(
      fakeFetch(whole({ choices: [{ message: { content: "36." }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 7 } } })).fetch,
      options(priced),
      LanguageModel.generateText({ prompt }).pipe(Effect.withTracer(withReasoning.tracer)),
    )
    const [genSpan] = withReasoning.spans.filter((span) => span.name === "LanguageModel.generateText")
    expect(Object.fromEntries(genSpan!.attributes)).toMatchObject({
      "gen_ai.usage.input_tokens": 100,
      "gen_ai.usage.output_tokens": 20,
      "gen_ai.usage.reasoning.output_tokens": 7,
      "efferent.model.cost": generated.totals.settled,
      "efferent.cost.basis": "usage",
    })

    const noReasoning = recording()
    await over(fakeFetch(stream(twoCalls)).fetch, options(priced), streamed.pipe(Effect.withTracer(noReasoning.tracer)))
    const [plainSpan] = callSpans(noReasoning.spans)
    expect(plainSpan!.attributes.has("gen_ai.usage.reasoning.output_tokens")).toBe(false)
    expect(plainSpan!.attributes.get("efferent.cost.basis")).toBe("usage")

    const capped = recording()
    await over(fakeFetch(stream(words)).fetch, options({ ...priced, caps: { total: 0.001 } }), streamed.pipe(Effect.withTracer(capped.tracer)))
    const [refusedSpan] = callSpans(capped.spans)
    expect(refusedSpan!.attributes.has("efferent.model.cost")).toBe(false)
    expect(refusedSpan!.attributes.has("efferent.cost.basis")).toBe(false)
  })

  test("counts the stream's chunks it could not read, a piece of a call with no index among them, and none of their text", async () => {
    const { spans, tracer } = recording()
    const body = [
      `data: ${JSON.stringify(delta({ content: "12 × 3" }))}\n\n`,
      "data: {\"choices\": [{\"delta\": \n\n",
      `data: ${JSON.stringify(delta({ tool_calls: [{ id: "c9", function: { name: "add", arguments: "{\"a\":1,\"b\":2}" } }] }))}\n\n`,
      "event: ping\n\n",
      `data: ${JSON.stringify(delta({ content: " = 36." }, "stop"))}\n\n`,
      `data: ${JSON.stringify({ choices: [], usage })}\n\n`,
      "data: [DONE]\n\n",
    ].join("")
    const run = await over(fakeFetch(stream(body)).fetch, options(priced), streamed.pipe(Effect.withTracer(tracer)))
    expect(run.outcome._tag).toBe("Success")
    const [call] = callSpans(spans)
    expect(call?.attributes.get("efferent.model.chunks_dropped")).toBe(2)
    expect([...call!.attributes.values()].some((value) => String(value).includes("c9"))).toBe(false)
    // A stream that dropped nothing says so.
    const clean = recording()
    await over(fakeFetch(stream(words)).fetch, options(priced), streamed.pipe(Effect.withTracer(clean.tracer)))
    expect(callSpans(clean.spans)[0]?.attributes.get("efferent.model.chunks_dropped")).toBe(0)
  })

  test("names the provider it is told: Gemini's endpoint as gcp.gemini", async () => {
    const { spans, tracer } = recording()
    await over(fakeFetch(stream(words)).fetch, options(priced, { provider: "gcp.gemini" }), streamed.pipe(Effect.withTracer(tracer)))
    expect(callSpans(spans).map((span) => span.attributes.get("gen_ai.provider.name"))).toEqual(["gcp.gemini"])
  })
})

describe("the OpenAI-compatible provider's counts", () => {
  test("each call is counted by how it ended with the tokens it reported by kind, and its cost with what the ledger settled it from: a bill, usage at the price, the hold", async () => {
    const registry = new Map()
    const run = (body: string) => Effect.runPromise(Effect.gen(function* () {
      yield* Effect.result(streamed)
      return (yield* (yield* ModelSpend).totals).settled
    }).pipe(
      Effect.provide(openAiCompatibleModel(options(priced)).pipe(Layer.provideMerge(modelSpendMemory))),
      Effect.provideService(FetchHttpClient.Fetch, fakeFetch(stream(body)).fetch),
      Effect.provideService(Metric.MetricRegistry, registry),
    ))
    const billed = await run(words)
    const usage = await run(sse([delta({ content: "Hi." }, "stop"), { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 800 } } }]))
    const held = await run(sse([delta({ content: "12 × 3" })], false))
    const counts = await Effect.runPromise(Effect.gen(function* () {
      const count = (metric: typeof modelCalls, attributes: Record<string, string>) => Effect.map(Metric.value(Metric.withAttributes(metric, attributes)), (state) => state.count)
      return {
        calls: [yield* count(modelCalls, { "efferent.model": MODEL, "gen_ai.operation.name": "chat", "efferent.outcome": "answered" }), yield* count(modelCalls, { "efferent.model": MODEL, "gen_ai.operation.name": "chat", "efferent.outcome": "failed" })],
        tokens: yield* Effect.forEach(["input", "cache_read", "output"], (kind) => count(modelTokens, { "efferent.model": MODEL, "gen_ai.operation.name": "chat", "efferent.token.kind": kind })),
        cost: yield* Effect.forEach(["billed", "usage", "held"], (basis) => count(modelCost, { "efferent.model": MODEL, "gen_ai.operation.name": "chat", "efferent.cost.basis": basis })),
      }
    }).pipe(Effect.provideService(Metric.MetricRegistry, registry)))
    expect(counts.calls).toEqual([2, 1])
    // The cut call reported nothing: the tokens are the two answers' (411 read, 256 of them cached; 1,000, 800 cached).
    expect(counts.tokens).toEqual([(411 - 256) + (1000 - 800), 256 + 800, 81 + 10])
    expect(counts.cost).toEqual([billed, usage, held])
    expect([billed, usage]).toEqual([0.0002205, (200 * 1 + 800 * 0.25 + 10 * 4) / 1_000_000])
    expect(held).toBeGreaterThan(1000 * 4 / 1_000_000)
  })
})

describe("the OpenAI-compatible provider's counts under a plan", () => {
  test("each attempt a plan sends is a call of its own with its own outcome: one that failed on the server, one the provider refused, the one that answered", async () => {
    const registry = new Map()
    // The server fails the first request (retryable), refuses the second as malformed (not), answers the rest.
    let request = 0
    const answers = (_: Sent) => {
      request += 1
      return request === 1 ? new Response("{\"error\":{\"message\":\"down\"}}", { status: 503, headers: { "content-type": "application/json" } })
        : request === 2 ? new Response("{\"error\":{\"message\":\"bad\"}}", { status: 400, headers: { "content-type": "application/json" } })
          : stream(words)()
    }
    const plan = ExecutionPlan.make({ provide: openAiCompatibleModel(options(priced)), attempts: 3, while: retryable })
    const run = Effect.result(LanguageModel.streamText({ prompt, toolkit: tools, disableToolCallResolution: true }).pipe(planned(plan), Stream.runCollect)).pipe(
      Effect.provide(modelSpendMemory),
      Effect.provideService(FetchHttpClient.Fetch, fakeFetch(answers).fetch),
      Effect.provideService(Metric.MetricRegistry, registry),
    )
    // The first run: a 503, retried, then a 400, which no plan retries. The second: it answers.
    const [first, second] = [await Effect.runPromise(run), await Effect.runPromise(run)]
    expect([first._tag, second._tag]).toEqual(["Failure", "Success"])
    const counts = await Effect.runPromise(Effect.forEach(["failed", "refused", "answered", "unsent"], (outcome) =>
      Effect.map(Metric.value(Metric.withAttributes(modelCalls, { "efferent.model": MODEL, "gen_ai.operation.name": "chat", "efferent.outcome": outcome })), (state) => state.count), { concurrency: 1 })
      .pipe(Effect.provideService(Metric.MetricRegistry, registry)))
    expect(counts).toEqual([1, 1, 1, 0])
  })
})
