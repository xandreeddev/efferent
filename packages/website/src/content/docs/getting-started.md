---
title: Getting started
description: Install the Efferent kernel and write a first agent in Node, its loop your own program.
---

Efferent is an Effect-native agent framework for Node 24, Bun, and the browser.
A small kernel holds what every agent has (a journal, sessions, events, and a
spend ledger), and every other part is a plain Effect layer you can replace.
There is no loop to configure: your program is the loop.

## Install

```sh
npm install effect @xandreed/core @xandreed/sdk
```

Install `effect` (4.0.7 or a later 4.x) and `@xandreed/core` beside the sdk:
the packages and your code share one copy of each. `@xandreed/core` and
`@xandreed/sdk` run anywhere, a browser included; the parts that need Node or
Bun (journals on disk or in Postgres, model providers and embedders, a disk
workspace and a shell, a media folder, SSE peers, OTLP export) are on
`@xandreed/sdk/node`.

This guide follows version `0.28.0`.

## A first program

This agent keeps its conversation in a folder, sends the whole conversation
to the model, and runs tools on request. Each reservation must fit within
ten cents of total spend for this run. A provider bill above the estimate
can take the final spend over that limit.

```ts
import { Config, Effect, Layer, Schema } from "effect"
import { LanguageModel, Prompt, Tool, Toolkit } from "effect/ai"
import { kernel, modelSpendMemory, Sessions, userMessage } from "@xandreed/core"
import type { SessionId } from "@xandreed/core"
import { callTool, flatMemory, Memory, modelAnswer, recoverTurns, sessions } from "@xandreed/sdk"
import { directoryJournal, openAiCompatibleModel } from "@xandreed/sdk/node"

// A tool: what it does, what it takes and what it gives. It is code, offered with every call and never stored.
const Add = Tool.make("add", {
  description: "Add two numbers.",
  parameters: Schema.Struct({ a: Schema.Number, b: Schema.Number }),
  success: Schema.Number,
})
const tools = Toolkit.make(Add)
const toolsLive = tools.toLayer({ add: ({ a, b }) => Effect.succeed(a + b) })

// The provider reserves each call's estimated maximum before sending it.
// A sent call with no usable bill or token counts settles at that reservation.
const MODEL = "gpt-5-mini"
const model = Layer.unwrap(Effect.map(Config.Redacted("OPENAI_API_KEY"), (apiKey) => openAiCompatibleModel({
  model: MODEL,
  baseUrl: "https://api.openai.com/v1",
  apiKey,
  maxOutputTokens: 1024,
  // OpenAI's reasoning models take the cap as max_completion_tokens and refuse the older max_tokens.
  outputField: "max_completion_tokens",
  spend: { prices: { [MODEL]: { input: 0.25, output: 2 } }, caps: { total: 0.1 } },
})))

// One turn, the host's own loop: the message is stored, then the model answers or asks for tools, whose results are
// stored before it is asked again. `modelAnswer` and `callTool` each store what they produce.
const turn = (conversation: SessionId, message: string) => Effect.scoped(Effect.gen(function* () {
  const memory = yield* Memory
  const toolkit = yield* tools
  const session = yield* (yield* Sessions).open(conversation)
  yield* session.append(userMessage(message))
  for (let step = 1; step <= 4; step++) {
    const prompt = Prompt.make([{ role: "system", content: "Use a tool when it helps." }, ...(yield* memory.context(session))])
    const stream = LanguageModel.streamText({ prompt, toolkit: tools, disableToolCallResolution: true, toolCallValidation: "deferred" })
    const answer = yield* modelAnswer(stream, session)
    if (answer.toolCalls.length === 0) return answer.text
    for (const call of answer.toolCalls) yield* callTool(toolkit, call, session)
  }
  return "I stopped after 4 steps."
}))

// The program: close a turn a killed run left open, then go on with the conversation the folder holds, or start one.
const program = (message: string) => Effect.gen(function* () {
  yield* recoverTurns
  const conversations = yield* Sessions
  const [first] = yield* conversations.list
  const conversation = first === undefined ? yield* conversations.create({ owner: "first-program" }) : first.id
  return yield* turn(conversation, message)
})

// The parts, each a layer whose type says what it needs. The journal is a folder, so the next run remembers.
const agent = (directory: string) => Layer.mergeAll(flatMemory, toolsLive, model).pipe(
  Layer.provideMerge(sessions()),
  Layer.provideMerge(directoryJournal({ directory })),
  Layer.provideMerge(Layer.merge(kernel(), modelSpendMemory)),
)
```

Run it with the model's key in the environment (`OPENAI_API_KEY`), on Node 24
or Bun, from a file of your own that ends with:

```ts
const reply = await Effect.runPromise(program(process.argv[2] ?? "What is 2 + 3?").pipe(Effect.provide(agent(".agent"))))
console.log(reply)
```

What each part does:

- **The journal** (`directoryJournal`) keeps every session in the folder, a
  line per record, durable when an append returns. Its layer takes the folder
  as it is built and refuses it while another live process holds it.
- **Sessions** (`sessions()`) own turns: `open` starts one in the caller's
  scope and closes it with the scope's outcome. `recoverTurns` closes a turn a
  killed run left open, so the conversation goes on.
- **The model** (`openAiCompatibleModel`) is Effect AI's `LanguageModel`. It
  needs `ModelSpend`, the ledger, which `modelSpendMemory` provides: a call
  over the cap, or of a model with no price, is refused before it is sent.
- **The memory** (`flatMemory`) builds each request's messages from the
  journal: the whole conversation, unbounded, oldest first. It stores
  nothing, and each request starts with the one before it, so a provider's
  prompt cache reuses all of it.
- **The loop** is `turn`: `modelAnswer` reads the model's stream and stores
  its answer with the tool calls it made; `callTool` runs one call and stores
  its result, a failure included, which the model reads and goes on from.

Each part is replaced by providing another layer: `sqliteJournal` or
multi-writer `postgresJournal` for the folder, `anthropicModel` for the
endpoint, `flatMemoryWith({ pointers })` for oversized tool outputs,
`summaryMemory` when a conversation must keep to a token budget (folding old
turns in one batch so the cached prefix holds between folds), `withFacts` or
`withOwnedKnowledgeByMeaning` around either, `autoApprove` before a tool that
asks with `approve`, and `otlpTelemetryFromEnv` around the program for traces
and metrics. A test runs the same program over `scriptedModel`, which calls no
provider, and reads what it did back with `turnsOf`.

## Where to go next

- **[Production multi-tenant host](/docs/concepts/production-host/)**: end-to-end
  Postgres, `pgvector`, SSE feeds, `withSpendCap`, `withMedia`, `modelCurator`,
  and GDPR erasure blueprint.
- **[Philosophy & extensibility](/docs/concepts/philosophy/)**: why Efferent
  follows a modal-editor kernel design and the four ways plugins compose.
- **[Lessons learned](/docs/concepts/lessons/)**: ten engineering takeaways
  from ADRs 0001–0053, paired with interactive lessons.
- **[The learn track](/learn/)**: 21 hands-on browser lessons across 7 arcs,
  runnable on Echo, local WebGPU/CPU models, or AI Gateway.
- **[The guide](/docs/guide/)**: how a host writes its turn, every contract
  and stock plugin, and why each is shaped as it is. Its examples are tests
  that run.
- **[The decisions](/docs/decisions/)**: one record per architectural decision.
- **[The PR reviewer](/review/)** & **[Evals](/docs/concepts/evals/)**: how
  `@xandreed/review` and `@xandreed/evals` put the kernel and calibrated graders
  to work.

Coming from 0.22.0? The engine of earlier releases (`Agent.define`, the
runtime, the process host and the `@xandreed/plugin-*` packages) is no longer
published: [Packages no longer published](/docs/no-longer-published/) says what
replaces each.
