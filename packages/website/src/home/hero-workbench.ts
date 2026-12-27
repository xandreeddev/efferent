// Pure, DOM-free controller for the landing page's live browser agent workbench.
// Runs real `@xandreed/core` and `@xandreed/sdk` layers (`kernel`,
// `inProcessJournal`, `sessions`, `agent`, `defineTool`, `defineFreerSkill`,
// `freerSkills`, `freerFileTools`, `freerFactTools`, `readResultTool`,
// `ctx.emitView`, `Approval`/`autoApprove`, `withFacts`, `flatMemoryWith`, and
// swappable `nativeStepBackend` vs `promiseForeignStepBackend` async Promise
// driver) on deterministic Echo rules.
import { Context, Deferred, Effect, Exit, Layer, Option, Predicate, Scope, Schema, Stream } from "effect"
import { LanguageModel, Prompt, Tool, Toolkit } from "effect/ai"
import {
  assistantMessageEvent,
  Core,
  kernel,
  Sessions,
  turnEndedEvent,
} from "@xandreed/core"
import type { SessionId, StoredEvent } from "@xandreed/core"
import {
  agent,
  Approval,
  autoApprove,
  defineCapability,
  defineFreerSkill,
  definePromptPart,
  defineTool,
  estimateTokens,
  Files,
  FilesRefused,
  flatMemory,
  flatMemoryWith,
  flow,
  freerFactTools,
  freerFileTools,
  freerSkills,
  inMemoryFiles,
  inProcessJournal,
  interpretAgent,
  messageText,
  nativeStepBackend,
  promiseForeignStepBackend,
  promptParts,
  readResultTool,
  sessions,
  ViewData,
  ViewId,
  viewsOf,
  withCap,
  withFacts,
} from "@xandreed/sdk"
import type { Decision, Shown } from "@xandreed/sdk"
import { echoChoice, echoReply, echoStep } from "../learn/models/mock.ts"
import { makeBrowserModel } from "../learn/models/make.ts"
import { settledParts, streamDelta, streamEnd, streamFinish, streamStart, toChatMessages, usageOf } from "../learn/prompt-map.ts"

export type EngineMode = "native" | "foreign"

export interface WorkbenchToggles {
  readonly engine: EngineMode
  readonly facts: boolean
  readonly pointers: boolean
  readonly meter: boolean
  readonly autoApprove: boolean
}

export const DEFAULT_TOGGLES: WorkbenchToggles = {
  engine: "native",
  facts: true,
  pointers: true,
  meter: true,
  autoApprove: true,
}

export interface PendingApproval {
  readonly id: string
  readonly action: string
  readonly detail: string
}

export interface ChatTurnItem {
  readonly kind: "user" | "assistant" | "tool" | "error"
  readonly text: string
  readonly meta?: string
  readonly failed?: boolean
}

export interface WorkbenchSnapshot {
  readonly toggles: WorkbenchToggles
  readonly busy: boolean
  readonly streamingText: string
  readonly turnCount: number
  readonly cacheStable: boolean
  readonly cachedMessages: number
  readonly meteredTokens: number
  readonly meteredCalls: number
  readonly items: ReadonlyArray<ChatTurnItem>
  readonly views: ReadonlyArray<Shown>
  readonly records: ReadonlyArray<StoredEvent>
  readonly files: ReadonlyArray<{ readonly path: string; readonly text: string }>
  readonly pendingApproval: Option.Option<PendingApproval>
}

const ARTICLES: Record<string, string> = {
  tides:
    "Ocean tides rise and fall twice each lunar day as the Moon and Sun pull on Earth's oceans. Spring tides arrive at new and full moon when lunar and solar pulls align along one axis. Neap tides arrive at quarter moons when the two pulls meet at right angles, narrowing the range along open coasts while funnel-shaped bays amplify resonant water columns.",
  volcanoes:
    "Shield volcanoes build broad, gentle slopes from low-viscosity basaltic lava flows that travel many kilometres before cooling. Stratovolcanoes alternate explosive ash layers with steeper, gas-rich andesitic domes above subduction zones where hydrated oceanic crust melts into buoyant magma chambers.",
  honeybees:
    "Forager honeybees communicate the direction and distance of nectar sources through the figure-eight waggle dance on vertical comb surfaces. The angle of the waggle run relative to straight up encodes the solar bearing outside the hive, while the duration of each waggle run encodes flight energy and distance.",
}

const calculator = defineTool("calculator", {
  description: "Work out a op b, where op is +, -, * or /.",
  parameters: Schema.Struct({
    a: Schema.Number,
    op: Schema.Literals(["+", "-", "*", "/"]),
    b: Schema.Number,
  }),
  success: Schema.Number,
  failure: Schema.String,
  risk: "read",
  execute: function* ({ a, op, b }, ctx) {
    if (op === "/" && b === 0) return yield* ctx.fail("cannot divide by zero")
    return { "+": a + b, "-": a - b, "*": a * b, "/": a / b }[op]
  },
})

const lookup = defineTool("lookup", {
  description: "Look up an encyclopedia article on tides, volcanoes or honeybees.",
  parameters: Schema.Struct({
    topic: Schema.Literals(["tides", "volcanoes", "honeybees"]),
  }),
  success: Schema.String,
  failure: Schema.String,
  risk: "read",
  execute: function* ({ topic }) {
    return ARTICLES[topic] ?? ""
  },
})

const show = defineTool("show", {
  description: "Show a table of squares, cubes or a times table.",
  parameters: Schema.Struct({
    id: ViewId,
    table: Schema.Literals(["squares", "cubes", "times"]),
    n: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })),
  }),
  success: Schema.String,
  failure: Schema.String,
  risk: "write",
  execute: function* ({ id, table, n }, ctx) {
    const spec = table === "squares"
      ? { title: `Squares to ${n}`, columns: ["n", "n²"], rows: Array.from({ length: n }, (_, i) => [String(i + 1), String((i + 1) ** 2)]) }
      : table === "cubes"
        ? { title: `Cubes to ${n}`, columns: ["n", "n³"], rows: Array.from({ length: n }, (_, i) => [String(i + 1), String((i + 1) ** 3)]) }
        : { title: `Times table of ${n}`, columns: ["expr", "value"], rows: Array.from({ length: 6 }, (_, i) => [`${i + 1} × ${n}`, String((i + 1) * n)]) }
    const decoded = yield* ctx.effect(
      Schema.decodeUnknownEffect(ViewData)({
        id,
        view: { _tag: "Table", ...spec },
      }).pipe(Effect.mapError((err) => err.message)),
    )
    yield* ctx.emitView(decoded.id, decoded.view)
    return `shown as ${id}`
  },
})

const convert = defineTool("convert", {
  description: "Convert a length between km and mi.",
  parameters: Schema.Struct({
    value: Schema.Number,
    from: Schema.Literals(["km", "mi"]),
    to: Schema.Literals(["km", "mi"]),
  }),
  success: Schema.Number,
  execute: function* ({ value, from, to }) {
    return from === to ? value : from === "km" ? value / 1.609344 : value * 1.609344
  },
})

const unitsSkill = defineFreerSkill({
  id: "units",
  summary: "Convert a length between kilometres and miles.",
  instructions: "Convert lengths with convert using km or mi, and report to one decimal.",
  tools: [convert],
})

const workspaceSkill = defineFreerSkill({
  id: "workspace",
  summary: "List, read, write and edit files in the workspace notes folder.",
  instructions: "Use listFiles, readFile, writeFile and editFile on workspace paths.",
  tools: freerFileTools,
})

const heroSkills = freerSkills(
  [calculator, lookup, show, readResultTool, ...freerFactTools],
  unitsSkill,
  workspaceSkill,
)

export const heroPromptParts = promptParts(
  definePromptPart({
    id: "conversions",
    summary: "Formatting rules for numeric and unit conversions.",
    instructions: "Report numeric and unit conversions concisely to one decimal.",
    match: ({ request }) => /\b(km|miles|what is|convert|how far)\b/i.test(request),
  }),
  definePromptPart({
    id: "workspace-edits",
    summary: "Safety rules before modifying workspace files.",
    instructions: "Inspect existing file paths before writing workspace files.",
  }),
)

export const HERO_SYSTEM =
  "You are an interactive Efferent agent running live in the browser. Use your tools and skills concisely."

export const workbenchPromptsCapability = defineCapability({
  id: "workbench.formatting",
  description: "Progressive conversion and workspace prompt parts.",
  schema: Schema.Struct({}),
  build: () => ({
    meta: {},
    promptParts: heroPromptParts,
  }),
})

export const workbenchFlow = flow.loop("workbench-flow", { maxSteps: 6 }, (stage) =>
  stage
    .when({ type: "tools.requested" }, (ev, ctx) => ctx.runTools(ev.calls))
    .when({ type: "tools.completed" }, (_ev, ctx) => ctx.continue())
    .when({ type: "answer.ready" }, (ev, ctx) => ctx.deliverOnce(ev.text))
    .when({ type: "spend.refused" }, (ev, ctx) => ctx.deliverOnce(ev.message))
    .when({ type: "stage.cap" }, (ev, ctx) =>
      ctx.finishStepCap(ev.lastText || "Summarize what ran so far in one short sentence."))
    .exhaustive(),
)

export const heroAgent = agent("workbench-agent")
  .system(HERO_SYSTEM)
  .skills(heroSkills)
  .pipe(withCap(workbenchPromptsCapability({})))
  .use(workbenchFlow)

const SEED_FILES: Readonly<Record<string, string>> = {
  "notes/roadmap.md": "# Efferent Kernel\n- Sessions + append-only journal\n- 4-way Effect Layer plugins\n- Capabilities, staged flow() & StepBackend",
}

/** Fast deterministic Echo model for crisp interactive landing-page responses, recording prompt prefixes to verify cache stability. */
const makeFastEcho = (
  stepDelayMs: number,
  onPrompt: (messages: ReadonlyArray<string>) => void,
) => {
  let callCounter = 0
  return makeBrowserModel(
    echoChoice.id,
    {
      generateText: (options) =>
        Effect.sync(() => {
          const messages = toChatMessages(options.prompt)
          onPrompt(messages.map((m) => `${m.role}:${m.content}`))
          const reply = echoReply(messages)
          return settledParts(reply, usageOf(messages, reply))
        }),
      streamText: (options) => {
        const messages = toChatMessages(options.prompt)
        onPrompt(messages.map((m) => `${m.role}:${m.content}`))
        const callable = options.toolChoice !== "none"
        const { text: reply, calls } = options.tools.length > 0
          ? echoStep(options.prompt, callable ? options.tools.map((t) => t.name) : [])
          : { text: echoReply(messages), calls: [] }
        const asked = calls.map((call) => {
          callCounter += 1
          return { type: "tool-call" as const, id: `hero-call-${callCounter}`, name: call.name, params: call.params }
        })
        const words = reply.match(/\S+\s*/g) ?? []
        const pause = stepDelayMs <= 0 ? Effect.void : Effect.sleep(`${stepDelayMs} millis`)
        return Stream.concat(
          Stream.concat(
            Stream.make(streamStart),
            Stream.fromIterable(words).pipe(
              Stream.mapEffect((word) => Effect.as(pause, word)),
              Stream.map(streamDelta),
            ),
          ),
          Stream.fromIterable([streamEnd, ...asked, streamFinish(usageOf(messages, reply))]),
        )
      },
    },
    "native",
  )
}

/** Second swappable `StepBackend` built as an async `Promise` step driver via `promiseForeignStepBackend`. */
const makeForeignPromiseBackend = (modelService: ReturnType<typeof makeFastEcho>) =>
  promiseForeignStepBackend(async (req) => {
    const toolkit = Toolkit.make(
      ...req.tools.map((t) =>
        Tool.dynamic(t.name, {
          description: t.description,
          ...(Predicate.isObject(t.parameters) ? { parameters: t.parameters } : {}),
        }),
      ),
    )
    const prompt = Prompt.make([
      ...(req.system === undefined ? [] : [{ role: "system" as const, content: req.system }]),
      ...req.messages,
      ...(req.tailNote === undefined ? [] : [{ role: "user" as const, content: req.tailNote }]),
    ])
    const parts = await Effect.runPromise(
      Stream.runCollect(
        modelService
          .streamText(
            req.toolsCallable
              ? {
                prompt,
                toolkit,
                disableToolCallResolution: true,
                toolCallValidation: "deferred",
              }
              : {
                prompt,
                toolkit,
                toolChoice: "none",
                disableToolCallResolution: true,
                toolCallValidation: "deferred",
              },
          )
          .pipe(
            Stream.tap((part) => (part.type === "error" ? Effect.fail(part.error) : Effect.void)),
          ),
      ),
      { signal: req.signal },
    )
    let text = ""
    const toolCalls: Array<{ readonly id: string; readonly name: string; readonly params: unknown }> = []
    for (const part of parts) {
      if (part.type === "text-delta") {
        text += part.delta
        await req.onText(part.delta)
      } else if (part.type === "tool-call" && req.toolsCallable) {
        toolCalls.push({ id: part.id, name: part.name, params: part.params })
      }
    }
    return { text, toolCalls }
  })

const foldItems = (events: ReadonlyArray<StoredEvent>): ReadonlyArray<ChatTurnItem> => {
  const callsById = new Map<string, { readonly name: string; readonly params: unknown }>()
  const items: Array<ChatTurnItem> = []
  for (const ev of events) {
    const msg = ev.message
    if (msg === undefined) continue
    if (msg._tag === "User") {
      items.push({ kind: "user", text: msg.text })
    } else if (msg._tag === "Assistant") {
      for (const c of msg.toolCalls) {
        callsById.set(String(c.id), { name: c.name, params: c.input })
      }
      if (msg.toolCalls.length === 0 && msg.text.trim().length > 0) {
        items.push({ kind: "assistant", text: msg.text })
      }
    } else if (msg._tag === "ToolResult") {
      const asked = callsById.get(String(msg.id))
      const paramsSummary = asked === undefined ? "" : JSON.stringify(asked.params)
      const outcomeText = typeof msg.result === "string"
        ? (msg.result.length > 76 ? `${msg.result.slice(0, 75)}… (${msg.result.length} chars)` : msg.result)
        : JSON.stringify(msg.result)
      items.push({
        kind: "tool",
        text: msg.name,
        meta: `${paramsSummary} → ${msg.isFailure ? "failed: " : ""}${outcomeText}`,
        failed: msg.isFailure,
      })
    }
  }
  return items
}

export interface HeroWorkbenchController {
  readonly snapshot: () => Promise<WorkbenchSnapshot>
  readonly send: (message: string) => Promise<WorkbenchSnapshot>
  readonly setToggles: (next: Partial<WorkbenchToggles>) => Promise<WorkbenchSnapshot>
  readonly decideApproval: (decision: Decision) => Promise<WorkbenchSnapshot>
  readonly reset: () => Promise<WorkbenchSnapshot>
  readonly subscribe: (listener: (snap: WorkbenchSnapshot) => void) => () => void
  readonly dispose: () => Promise<void>
}

export const createHeroWorkbench = async (options: {
  readonly stepDelayMs?: number
  readonly seedTurn?: boolean
} = {}): Promise<HeroWorkbenchController> => {
  const stepDelayMs = options.stepDelayMs ?? 12
  const listeners = new Set<(snap: WorkbenchSnapshot) => void>()

  let rootScope = Effect.runSync(Scope.make())
  let toggles: WorkbenchToggles = { ...DEFAULT_TOGGLES }
  let busy = false
  let streamingText = ""
  let meteredTokens = 0
  let meteredCalls = 0
  let lastTurnPrefix: ReadonlyArray<string> = []
  let currentTurnFirstPrompt: ReadonlyArray<string> | undefined
  let cacheStable = true
  let cachedMessages = 0
  let pendingApproval: {
    readonly info: PendingApproval
    readonly deferred: Deferred.Deferred<Decision>
  } | undefined
  let approvalCounter = 0
  let standingGrants = new Set<string>()

  const buildBase = async (): Promise<{
    readonly base: Context.Context<Sessions | Core | Files>
    readonly session: SessionId
  }> => {
    const baseLayer = Layer.mergeAll(
      sessions().pipe(Layer.provideMerge(inProcessJournal()), Layer.provideMerge(kernel())),
      inMemoryFiles(SEED_FILES),
    )
    const built = await Effect.runPromise(Layer.buildWithScope(baseLayer, rootScope))
    const allSessions = Context.get(built, Sessions)
    const session = await Effect.runPromise(allSessions.create({ owner: "visitor" }))
    return { base: built, session }
  }

  let { base, session } = await buildBase()

  let meterScope: Scope.Closeable | undefined
  const refreshMeter = async () => {
    if (meterScope !== undefined) {
      await Effect.runPromise(Scope.close(meterScope, Exit.void))
      meterScope = undefined
    }
    if (!toggles.meter) return
    const nextScope = Effect.runSync(Scope.make())
    meterScope = nextScope
    const core = Context.get(base, Core)
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* core.on(
          assistantMessageEvent,
          (ev) =>
            Effect.sync(() => {
              const text = ev.message === undefined ? "" : messageText(ev.message)
              const out = ev.data.usage?.outputTokens ?? estimateTokens(text)
              meteredTokens += out
            }),
          { name: "hero-meter", wait: true },
        )
        yield* core.on(
          turnEndedEvent,
          () => Effect.sync(() => { notify() }),
          { name: "hero-meter" },
        )
      }).pipe(Effect.provideService(Scope.Scope, nextScope)),
    )
  }

  await refreshMeter()

  const readWorkspaceFiles = (): Promise<ReadonlyArray<{ readonly path: string; readonly text: string }>> => {
    const files = Context.get(base, Files)
    return Effect.runPromise(
      Effect.gen(function* () {
        const paths = yield* files.list(Option.none())
        return yield* Effect.forEach(
          paths,
          (p) => Effect.map(files.read(p), (page) => ({ path: String(p), text: page })),
          { concurrency: 4 },
        )
      }),
    )
  }

  const computeSnapshot = async (): Promise<WorkbenchSnapshot> => {
    const allSessions = Context.get(base, Sessions)
    const journal = await Effect.runPromise(allSessions.read(session))
    const records = journal.events
    const turnCount = records.filter((e) => e.name === "core.session.turn.started").length
    const files = await readWorkspaceFiles()
    return {
      toggles,
      busy,
      streamingText,
      turnCount,
      cacheStable,
      cachedMessages,
      meteredTokens,
      meteredCalls,
      items: foldItems(records),
      views: viewsOf(records),
      records,
      files,
      pendingApproval: pendingApproval === undefined ? Option.none() : Option.some(pendingApproval.info),
    }
  }

  const notify = () => {
    void computeSnapshot().then((snap) => {
      for (const listener of listeners) listener(snap)
    })
  }

  const interactiveApprovalLayer = Layer.succeed(
    Approval,
    Approval.of({
      ask: (req) =>
        Effect.gen(function* () {
          approvalCounter += 1
          const id = `ask-${approvalCounter}`
          const deferred = yield* Deferred.make<Decision>()
          pendingApproval = { info: { id, action: req.action, detail: req.detail }, deferred }
          notify()
          return yield* Deferred.await(deferred).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (pendingApproval?.info.id === id) pendingApproval = undefined
                notify()
              }),
            ),
          )
        }),
    }),
  )

  const send = async (rawMessage: string): Promise<WorkbenchSnapshot> => {
    const trimmed = rawMessage.trim()
    if (trimmed.length === 0 || busy) return computeSnapshot()
    busy = true
    streamingText = ""
    currentTurnFirstPrompt = undefined
    notify()

    const baseLayer = Layer.succeedContext(base)
    const rawMemory = toggles.pointers
      ? flatMemoryWith({ pointers: { overTokens: 55, previewTokens: 18 } })
      : flatMemory
    const memoryLayer = (toggles.facts ? withFacts({ limit: 8 })(rawMemory) : rawMemory).pipe(
      Layer.provide(baseLayer),
    )

    const modelService = makeFastEcho(stepDelayMs, (promptMessages) => {
      // Exclude transient `[Host note: ...]` tail messages when comparing stable conversation prefixes across turns.
      const stablePart = promptMessages.filter((m) => !m.startsWith("user:[Host note:"))
      if (currentTurnFirstPrompt === undefined) {
        currentTurnFirstPrompt = stablePart
        if (lastTurnPrefix.length > 0) {
          const matches = lastTurnPrefix.every((line, idx) => stablePart[idx] === line)
          cacheStable = matches
          cachedMessages = matches ? lastTurnPrefix.length : 0
        } else {
          cacheStable = true
          cachedMessages = stablePart.length
        }
      }
      lastTurnPrefix = stablePart
    })
    const modelLayer = Layer.succeed(LanguageModel.LanguageModel, modelService)

    const stepBackendLayer = (
      toggles.engine === "foreign"
        ? makeForeignPromiseBackend(modelService)
        : nativeStepBackend
    ).pipe(
      Layer.provide(Layer.mergeAll(memoryLayer, modelLayer, baseLayer)),
    )

    const approvalLayer = toggles.autoApprove
      ? autoApprove(() => true)(interactiveApprovalLayer)
      : interactiveApprovalLayer

    const guardedFilesLayer = Layer.effect(
      Files,
      Effect.gen(function* () {
        const inner = Context.get(base, Files)
        const approval = yield* Approval
        return Files.of({
          read: inner.read,
          list: inner.list,
          write: (path, text, expected) =>
            Effect.gen(function* () {
              const action = `files.write:${String(path)}`
              if (!standingGrants.has(action)) {
                const decision = yield* approval.ask({
                  action,
                  detail: `Write ${String(path)} (${text.length} chars)`,
                })
                if (decision._tag === "Refused") {
                  return yield* Effect.fail(
                    new FilesRefused({
                      path,
                      reason: "not approved by user",
                      message: "not approved by user",
                    }),
                  )
                }
                if (decision._tag === "ApprovedAlways") {
                  standingGrants.add(action)
                }
              }
              return yield* inner.write(path, text, expected)
            }),
        })
      }),
    ).pipe(Layer.provide(approvalLayer))

    const worldLayer = Layer.mergeAll(baseLayer, guardedFilesLayer, approvalLayer)

    const meteredAgent = heroAgent.on("ToolStarted", () =>
      Effect.sync(() => {
        if (toggles.meter) meteredCalls += 1
      }),
    )

    try {
      await Effect.runPromise(
        interpretAgent(meteredAgent, {
          message: trimmed,
          session,
          onText: (piece) =>
            Effect.sync(() => {
              streamingText += piece
              notify()
            }),
        }).pipe(Effect.provide(Layer.merge(stepBackendLayer, worldLayer))),
      )
    } finally {
      busy = false
      streamingText = ""
    }

    const snap = await computeSnapshot()
    for (const listener of listeners) listener(snap)
    return snap
  }

  const setToggles = async (next: Partial<WorkbenchToggles>): Promise<WorkbenchSnapshot> => {
    const prevMeter = toggles.meter
    toggles = { ...toggles, ...next }
    if (prevMeter !== toggles.meter) {
      await refreshMeter()
    }
    const snap = await computeSnapshot()
    for (const listener of listeners) listener(snap)
    return snap
  }

  const decideApproval = async (decision: Decision): Promise<WorkbenchSnapshot> => {
    if (pendingApproval !== undefined) {
      const target = pendingApproval.deferred
      await Effect.runPromise(Deferred.succeed(target, decision))
      // Yield a microtask so the tool handler finishes recording before snapshotting.
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return computeSnapshot()
  }

  const reset = async (): Promise<WorkbenchSnapshot> => {
    if (pendingApproval !== undefined) {
      await Effect.runPromise(Deferred.succeed(pendingApproval.deferred, { _tag: "Refused" as const }))
      pendingApproval = undefined
    }
    if (meterScope !== undefined) {
      await Effect.runPromise(Scope.close(meterScope, Exit.void))
      meterScope = undefined
    }
    await Effect.runPromise(Scope.close(rootScope, Exit.void))
    rootScope = Effect.runSync(Scope.make())
    meteredTokens = 0
    meteredCalls = 0
    standingGrants = new Set<string>()
    lastTurnPrefix = []
    currentTurnFirstPrompt = undefined
    cacheStable = true
    cachedMessages = 0
    const fresh = await buildBase()
    base = fresh.base
    session = fresh.session
    await refreshMeter()
    const snap = await computeSnapshot()
    for (const listener of listeners) listener(snap)
    return snap
  }

  const dispose = async () => {
    listeners.clear()
    if (meterScope !== undefined) {
      await Effect.runPromise(Scope.close(meterScope, Exit.void))
      meterScope = undefined
    }
    await Effect.runPromise(Scope.close(rootScope, Exit.void))
  }

  if (options.seedTurn !== false) {
    await send("How far is 5 km in miles?")
  }

  return {
    snapshot: computeSnapshot,
    send,
    setToggles,
    decideApproval,
    reset,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose,
  }
}
