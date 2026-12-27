import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Layer, Option, Ref, Schema, Stream } from "effect"
import { assistantMessageEvent, Core, kernel, live, liveEvent, messageOf, modelSpendMemory, originOf, userMessageEvent } from "@xandreed/core"
import { defineTool } from "./contracts/engine/freer.entity.functions.js"
import { interpretAgent } from "./contracts/engine/interpret-agent.usecase.js"
import { agent, inspectAgent, reactLoop } from "./contracts/engine/step-algebra.entity.functions.js"
import { messageText, promptMessage } from "./contracts/memory/memory.entity.functions.js"
import { Memory } from "./contracts/memory/memory.port.js"
import { promiseForeignStepBackend } from "./plugins/engine/foreign-step-backend.adapter.js"
import { nativeStepBackend } from "./plugins/engine/native-step-backend.adapter.js"
import { inProcessJournal } from "./plugins/journal-in-process/journal.adapter.js"
import { flatMemory } from "./plugins/memory-flat/flat.adapter.js"
import { scriptedModel } from "./plugins/model-scripted/scripted-model.adapter.js"
import { sessions } from "./plugins/session/sessions.adapter.js"
import { answering, open, recording, stack } from "./testing.js"

/*
 * The code `docs/kernel.md` shows, as tests that run. Each region between
 * `#region <name>` and `#endregion` is quoted there word for word, and the
 * tests at the end of this file fail when the document and the source differ.
 */

describe("the kernel guide's code", () => {
  test("a host follows the conversation as it is stored", async () => {
    const answers = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { model } = yield* answering("Hel", "lo!")
      const { core, send, createSession } = yield* open(stack(model))
      const session = yield* createSession({ owner: "learner" })
      // #region follow
      const answered = yield* core.events.pipe(
        Stream.filter((event) => event.name === assistantMessageEvent.name),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),      // reading before the turn starts: the stream has no replay
      )
      yield* send(session, "Hello")
      const shown = yield* Fiber.join(answered)
      // #endregion follow
      return shown.flatMap((event) => Option.toArray(Option.map(messageOf(event), messageText)))
    })))
    expect(answers).toEqual(["Hello!"])
  })

  test("a plugin defines an event of its own, and another reacts to it", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { model } = yield* answering("Hi.")
      // #region own-event
      // An event of the plugin's own, defined in the plugin's folder: its name, what it is for, the schema of its data, live or stored.
      const answerCounted = liveEvent("meter", "answer.counted", { tags: ["trace"], data: Schema.Struct({ answers: Schema.Int, outputTokens: Schema.Int }) })

      // A plugin that provides no contract and only listens: a layer that registers its listener in its own scope.
      const meter = Layer.effectDiscard(Effect.gen(function* () {
        const core = yield* Core
        const answers = yield* Ref.make(0)
        // React to a record of the conversation, and publish one of its own about the same turn.
        yield* core.on(assistantMessageEvent, (answered) => Effect.flatMap(Ref.updateAndGet(answers, (count) => count + 1), (count) =>
          core.publish(live(answerCounted, originOf(answered), { answers: count, outputTokens: answered.data.usage?.outputTokens ?? 0 }))), { name: "meter", wait: true })
      }))
      // #endregion own-event
      const record = yield* recording([answerCounted])
      const agent = yield* open(stack(model, { extras: Layer.provideMerge(meter, record.layer) }))
      const session = yield* agent.createSession({ owner: "learner" })
      yield* agent.send(session, "Hello")
      yield* agent.send(session, "Again")
      return yield* record.seen
    })))
    expect(result.map((event) => [event.name, event.turn, event.data])).toEqual([
      ["plugin.meter.answer.counted", 1, { answers: 1, outputTokens: 3 }],
      ["plugin.meter.answer.counted", 2, { answers: 2, outputTokens: 3 }],
    ])
  })

  test("a memory plugin written in a few lines runs in place of the stock one", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { model, received } = yield* answering("Hi.")
      // #region memory-plugin
      /** A memory that sends the message the turn answers and nothing before it. */
      const goldfish = Layer.succeed(Memory, Memory.of({
        context: (session) => Effect.map(session.journal, (journal) =>
          journal.filter((event) => event.name === userMessageEvent.name).slice(-1)
            .flatMap((event) => Option.toArray(messageOf(event))).map(promptMessage)),
      }))
      // #endregion memory-plugin
      const agent = yield* open(stack(model, { memory: goldfish }))
      const session = yield* agent.createSession({ owner: "learner" })
      yield* agent.send(session, "Hello")
      const later = yield* agent.send(session, "And now?")
      return { later, received: yield* received }
    })))
    expect(result.later).toEqual("Hi.")
    expect(result.received[1]).toEqual([{ role: "system", text: "You are a friendly tutor." }, { role: "user", text: "And now?" }])
  })

  test("a Tier 1 AgentSpec inspects statically and interprets identically on nativeStepBackend and promiseForeignStepBackend", async () => {
    const compared = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { model } = yield* scriptedModel([
        { _tag: "Calls", pieces: [], calls: [{ name: "double", params: { n: 21 } }] },
        { _tag: "Answers", pieces: ["It is 42."] },
      ])
      // #region portable-agent
      const double = defineTool("double", {
        description: "Double a number.",
        parameters: Schema.Struct({ n: Schema.Number }),
        success: Schema.Number,
        execute: function* ({ n }) {
          return n * 2
        },
      })

      // Disconnected Tier 1 Free-Algebra AgentSpec: pure data + function* generators, statically inspectable with zero IO.
      const tutor = agent("math-tutor")
        .init({
          tools: [double],
          prompts: { system: "Answer concisely using your tools." },
          setup: function* () {
            return { allowedMax: 100 }
          },
        })
        .aroundTool("double", function* (call, next, ctx) {
          const { allowedMax } = yield* ctx.state.get
          if (call.params.n > allowedMax) return ctx.refuse(`Pick a number up to ${allowedMax}.`)
          return yield* next()
        }, { label: "bound-input" })
        .loop(reactLoop({ maxSteps: 4 }))

      const profile = inspectAgent(tutor)

      // 1. Fold on Efferent's native kernel StepBackend (Sessions + Memory + LanguageModel):
      const onNative = yield* interpretAgent(tutor, { message: "Double 21." }).pipe(
        Effect.provide(
          nativeStepBackend.pipe(
            Layer.provide(Layer.mergeAll(flatMemory, model)),
            Layer.provide(sessions()),
            Layer.provide(inProcessJournal()),
            Layer.provide(kernel()),
          ),
        ),
      )

      // 2. Or supply one ~10-line Promise StepBackend (`promiseForeignStepBackend`) and fold the exact same AgentSpec:
      let step = 0
      const foreignBackend = promiseForeignStepBackend(async (req) => {
        step += 1
        return step === 1 && req.toolsCallable
          ? { text: "", toolCalls: [{ id: "c1", name: "double", params: { n: 21 } }] }
          : { text: "It is 42." }
      })
      const onForeign = yield* interpretAgent(tutor, { message: "Double 21." }).pipe(
        Effect.provide(Layer.merge(foreignBackend, modelSpendMemory)),
      )
      // #endregion portable-agent
      return {
        topology: profile.topologyKind,
        interceptors: profile.interceptors.tool,
        nativeText: onNative.text,
        foreignText: onForeign.text,
      }
    })))
    expect(compared).toEqual({
      topology: "react",
      interceptors: ["bound-input"],
      nativeText: "It is 42.",
      foreignText: "It is 42.",
    })
  })
})

/*
 * The document quotes source; this pins the quotes. A marker
 * `<!-- pinned: <file>#<region> -->` is followed by a `ts` fence that holds,
 * after its imports, exactly the named region of the file; a marker with no
 * region is followed by text the file holds word for word. Every fence of
 * the document is pinned.
 */
describe("docs/kernel.md", () => {
  const root = `${import.meta.dir}/../../..`
  const dedent = (lines: ReadonlyArray<string>) => {
    const indent = Math.min(...lines.filter((line) => line.trim().length > 0).map((line) => line.length - line.trimStart().length))
    return lines.map((line) => line.slice(indent)).join("\n")
  }
  const regionOf = (source: string, region: string) => {
    const lines = source.split("\n")
    const start = lines.findIndex((line) => line.trim() === `// #region ${region}`)
    const end = lines.findIndex((line) => line.trim() === `// #endregion ${region}`)
    return start < 0 || end < start ? undefined : dedent(lines.slice(start + 1, end))
  }
  /** A quoted block without the imports the document adds above it. */
  const withoutImports = (block: string) => block.replace(/^(?:import [^\n]*\n)+\n/, "")
  /** The lines of the source a block quotes: from the line its first line matches, as many lines as it has, without their common indent. */
  const quotedFrom = (source: string, block: string) => {
    const lines = source.split("\n")
    const quoted = block.split("\n")
    const start = lines.findIndex((line) => line.trim() === quoted[0]?.trim())
    return start < 0 ? undefined : dedent(lines.slice(start, start + quoted.length))
  }

  test("quotes the lesson's program, a turn with tools, a plugin of your own, the session plugin's functions, the memories, the inbox, a host's resume, a host's test, a host's model calls under a plan, the plugin examples and the shared base exactly as the source has them, and every fence is pinned", async () => {
    const guide = await Bun.file(`${root}/docs/kernel.md`).text()
    const pins = Array.from(guide.matchAll(/<!-- pinned: ([^# ]+)(?:#([a-z-]+))? -->\n\n```ts\n([\s\S]*?)\n```/g))
    expect(pins.map((pin) => `${pin[1]}#${pin[2] ?? ""}`)).toEqual([
      "packages/sdk/src/lesson.test.ts#turn",
      "packages/sdk/src/lesson.test.ts#program",
      "packages/sdk/src/tools.test.ts#tools",
      "packages/sdk/src/tools.test.ts#turn",
      "packages/sdk/src/approvals.test.ts#tool",
      "packages/sdk/src/approvals.test.ts#host",
      "packages/sdk/src/approvals.test.ts#ask",
      "packages/sdk/src/skills.test.ts#skills",
      "packages/sdk/src/skills.test.ts#loop",
      "packages/sdk/src/skills.test.ts#load",
    "packages/sdk/src/own-plugin.test.ts#meter",
    "packages/sdk/src/own-plugin.test.ts#clock",
    "packages/sdk/src/testing.port.ts#helper-contract",
    "packages/sdk/src/sub-agent.test.ts#helper",
    "packages/sdk/src/render.test.ts#show-tool",
    "packages/sdk/src/node/feed-sse/sse-node-peer.adapter.test.ts#serve",
      "packages/sdk/src/guide.test.ts#follow",
      "packages/sdk/src/guide.test.ts#own-event",
      "packages/sdk/src/plugins/session/sessions.adapter.ts#",
      "packages/sdk/src/plugins/session/sessions.adapter.ts#",
      "packages/sdk/src/notes.test.ts#note",
      "packages/sdk/src/plugins/memory-flat/flat.adapter.ts#",
      "packages/sdk/src/guide.test.ts#memory-plugin",
      "packages/sdk/src/plugins/memory-summary/summary.adapter.ts#",
      "packages/sdk/src/pointers.test.ts#memory",
      "packages/sdk/src/plugins/memory-flat/flat.adapter.ts#",
      "packages/sdk/src/pointers.test.ts#tools",
      "packages/sdk/src/pointers.test.ts#read",
      "packages/sdk/src/facts.test.ts#tools",
      "packages/sdk/src/facts.test.ts#memory",
      "packages/sdk/src/facts.test.ts#remember",
      "packages/sdk/src/knowledge.test.ts#curate",
      "packages/sdk/src/knowledge.test.ts#records",
      "packages/sdk/src/knowledge.test.ts#recall",
      "packages/sdk/src/knowledge.test.ts#recalled",
      "packages/sdk/src/knowledge-meaning.test.ts#meaning-memory",
      "packages/sdk/src/knowledge-meaning.test.ts#bird",
      "packages/sdk/src/knowledge-owners.test.ts#owned-curate",
      "packages/sdk/src/contracts/inbox/inbox.port.ts#",
      "packages/sdk/src/durable.test.ts#resume",
      "packages/sdk/src/node/durable.test.ts#durable",
      "packages/sdk/src/node/journal-postgres/postgres-journal.adapter.test.ts#postgres",
      "packages/sdk/src/branches.test.ts#branch",
      "packages/sdk/src/branches.test.ts#test",
      "packages/sdk/src/files.test.ts#stack",
      "packages/sdk/src/files.test.ts#tools",
      "packages/sdk/src/files.test.ts#declining",
      "packages/sdk/src/files.test.ts#path",
      "packages/sdk/src/files.test.ts#asking",
      "packages/sdk/src/files.test.ts#judge",
      "packages/sdk/src/node/workspace.test.ts#workspace",
      "packages/sdk/src/shell.test.ts#shell-declining",
      "packages/sdk/src/shell.test.ts#shell-asking",
      "packages/sdk/src/tasks.test.ts#helper",
      "packages/sdk/src/tasks.test.ts#program",
      "packages/sdk/src/host-test.test.ts#program",
      "packages/sdk/src/host-test.test.ts#test",
      "packages/sdk/src/model-plans.test.ts#plan",
      "packages/sdk/src/model-plans.test.ts#loop",
      "packages/sdk/src/model-plans.test.ts#test",
      "packages/sdk/src/node/models.test.ts#gateway",
      "packages/sdk/src/node/embedders.test.ts#embedder",
      "packages/sdk/src/node/telemetry.test.ts#telemetry",
      "packages/sdk/src/guide.test.ts#portable-agent",
      "packages/sdk/src/sdk-docs-tutorial.test.ts#enterprise-sdk",
      "packages/sdk/src/swap.test.ts#swap",
    ])
    // Every fence of the document is one of the pinned quotes: two fence lines each.
    expect(Array.from(guide.matchAll(/^```/gm)).length).toBe(pins.length * 2)
    for (const [, file, region, block] of pins) {
      const source = await Bun.file(`${root}/${file}`).text()
      const quoted = withoutImports(block ?? "")
      expect(quoted).toBe((region === undefined ? quotedFrom(source, quoted) : regionOf(source, region)) ?? `${file} holds no such text`)
    }
  })

  test("names no stored event that the kernel does not write, and every one it does", async () => {
    const guide = await Bun.file(`${root}/docs/kernel.md`).text()
    const named = Array.from(new Set(Array.from(guide.matchAll(/`((?:plugin\.(?:session|loop|window|inbox)|core|conversation)\.[a-z.]+[a-z])`/g)).map((match) => match[1] ?? ""))).toSorted()
    expect(named).toEqual([
      "conversation.assistant.message",
      "conversation.tool.result",
      "conversation.user.message",
      "core.listener.failed",
      "core.session.turn.ended",
      "core.session.turn.started",
      "plugin.inbox.queued",
    ])
  })
})
