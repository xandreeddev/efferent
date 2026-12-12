// A host's model, as `docs/kernel.md` shows it: the gateway's model, its key from the host's configuration, every
// call charging one ledger capped at five cents. Run here over a fake `fetch` shaped like the gateway's stream.
import { describe, expect, test } from "bun:test"
import { Config, ConfigProvider, Effect, ExecutionPlan, Layer, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import { FetchHttpClient } from "effect/http"
import { ModelSpend, modelSpendMemory } from "@xandreed/core"
import { planned, retryable } from "../index.js"
import { isSpendRefusal, openAiCompatibleModel } from "./index.js"

// #region gateway
const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1017"

/**
 * DeepSeek V4.1 Flash through the Vercel AI Gateway, asked of Baseten first. The key is the host's configuration's,
 * read as a secret (`Config.Redacted`), never written in the code. Each call holds its worst case (its request's
 * size and its 1,024 tokens of output, at the price given) in the ledger before it is sent, and is settled at what
 * the gateway billed.
 */
const gateway = Layer.unwrap(Effect.map(Config.Redacted("VERCEL_API_KEY"), (apiKey) => openAiCompatibleModel({
  model: DEEPSEEK,
  baseUrl: "https://ai-gateway.vercel.sh/v1",
  apiKey,
  maxOutputTokens: 1024,
  extra: { providerOptions: { gateway: { order: ["baseten"] } } },
  spend: { prices: { [DEEPSEEK]: { input: 0.3, output: 1.2, cacheRead: 0.007 } }, caps: { total: 0.05 } },
})))

/** One ledger for every call of the program: what they cost together stays under five cents. */
const stack = gateway.pipe(Layer.provideMerge(modelSpendMemory))

/** A question answered; a call the cap refused is told apart from every other failure. */
const ask = (question: string) => LanguageModel.generateText({ prompt: question }).pipe(
  Effect.map((response) => response.text),
  Effect.catchIf(isSpendRefusal, () => Effect.succeed("The budget is spent.")),
)

const twoQuestions = Effect.gen(function* () {
  const first = yield* ask("What does a ledger do?")
  const second = yield* ask("And a budget?")
  return { first, second, totals: yield* (yield* ModelSpend).totals }
}).pipe(Effect.provide(stack))
// #endregion gateway

/** A gateway that answers each question whole (`generateText` sends no `stream`), billing `cost`, and counts the requests it was sent. */
const gatewayBilling = (cost: number) => {
  let sent = 0
  const fetch = Object.assign(async () => {
    sent++
    return Response.json({ choices: [{ message: { role: "assistant", content: "It keeps what was spent." }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 6, cost } })
  }, { preconnect: () => {} })
  return { fetch, sent: () => sent }
}
const configured = ConfigProvider.fromEnv({ env: { VERCEL_API_KEY: "test-key" } })

describe("a host's model through the gateway", () => {
  test("answers, and settles each call at what the gateway billed", async () => {
    const gate = gatewayBilling(0.0001)
    const run = await Effect.runPromise(twoQuestions.pipe(Effect.provideService(ConfigProvider.ConfigProvider, configured), Effect.provideService(FetchHttpClient.Fetch, gate.fetch)))
    expect(run).toEqual({ first: "It keeps what was spent.", second: "It keeps what was spent.", totals: { settled: 0.0002, reserved: 0 } })
    expect(gate.sent()).toBe(2)
  })

  test("once the ledger is near its cap, the next call is refused before it is sent, and the program says so", async () => {
    const gate = gatewayBilling(0.0495)
    const run = await Effect.runPromise(twoQuestions.pipe(Effect.provideService(ConfigProvider.ConfigProvider, configured), Effect.provideService(FetchHttpClient.Fetch, gate.fetch)))
    expect(run).toEqual({ first: "It keeps what was spent.", second: "The budget is spent.", totals: { settled: 0.0495, reserved: 0 } })
    expect(gate.sent()).toBe(1)
  })
})

// #region local-model
const localLlama = openAiCompatibleModel({
  model: "llama3.2",
  baseUrl: "http://127.0.0.1:11434/v1",
  maxOutputTokens: 2048,
  spend: { prices: {}, uncapped: ["llama3.2"] },
})
// #endregion local-model

test("the README's local model can take over after a rate limit whose error body never finishes", async () => {
  const source = await Bun.file(import.meta.path).text()
  const example = source.split("// #region local-model\n")[1]!.split("\n// #endregion local-model")[0]!
  expect(await Bun.file(`${import.meta.dir}/../../../../README.md`).text()).toContain(example)

  const remote = openAiCompatibleModel({
    model: "remote", baseUrl: "https://gateway.test/v1", maxOutputTokens: 10,
    spend: { prices: { remote: { input: 1, output: 1 } } }, timeouts: { idle: "20 millis" },
  })
  const plan = ExecutionPlan.make({ provide: remote, attempts: 1, while: retryable }, { provide: localLlama })
  const urls: Array<string> = []
  const fetch = Object.assign(async (url: RequestInfo | URL) => {
    urls.push(String(url))
    if (urls.length === 1) return new Response(new ReadableStream(), { status: 429 })
    const chunk = { choices: [{ delta: { content: "Local answer." }, finish_reason: "stop" }] }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  }, { preconnect: () => {} })
  const run = await Effect.runPromise(Effect.gen(function* () {
    const parts = yield* LanguageModel.streamText({ prompt: "Hello" }).pipe(planned(plan), Stream.runCollect)
    return { text: parts.flatMap((part) => part.type === "text-delta" ? [part.delta] : []), totals: yield* (yield* ModelSpend).totals }
  }).pipe(Effect.timeout("2 seconds"), Effect.provide(modelSpendMemory), Effect.provideService(FetchHttpClient.Fetch, fetch)))
  expect(run).toEqual({ text: ["Local answer."], totals: { settled: 0, reserved: 0 } })
  expect(urls).toEqual(["https://gateway.test/v1/chat/completions", "http://127.0.0.1:11434/v1/chat/completions"])
})
