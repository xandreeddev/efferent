// Pure, DOM-free controller for the landing page's live browser agent workbench.
// Runs real `@xandreed/core` and `@xandreed/sdk` layers (`kernel`,
// `inProcessJournal`, `sessions`, `defineAgent`, `skills`, `fileTools`,
// `factTools`, `showView`, `Approval`/`autoApprove`, `withFacts`,
// `flatMemoryWith`, and swappable `kernelEngine` vs `bridgeAgent` +
// `promiseToolsOf` Promise-loop engine) on deterministic in-browser Echo rules.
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
  AgentEngine,
  AgentEngineError,
  Approval,
  autoApprove,
  bridgeAgent,
  CurrentTurn,
  defineAgent,
  definePromptPart,
  defineSkill,
  estimateTokens,
  factHandlers,
  factTools,
  fileHandlers,
  Files,
  FilesRefused,
  fileTools,
  flatMemory,
  flatMemoryWith,
  inMemoryFiles,
  inProcessJournal,
  kernelEngine,
  LoadPromptPart,
  LOAD_PROMPT_PART,
  Memory,
  messageText,
  promiseToolsOf,
  promptParts,
  ReadResult,
  readResult,
  sessions,
  showView,
  skills,
  stepCapNoteText,
  ViewData,
  ViewId,
  viewsOf,
  withFacts,
} from "@xandreed/sdk"
import type { AgentDefinition, AgentRunInput, AgentServices, Decision, LoopOptions, OwnAgentTools, Shown } from "@xandreed/sdk"
import { echoChoice, echoReply, echoStep } from "../learn/models/mock.ts"
import { makeBrowserModel } from "../learn/models/make.ts"
import { settledParts, streamDelta, streamEnd, streamFinish, streamStart, toChatMessages, usageOf } from "../learn/prompt-map.ts"

export type EngineMode = "kernel" | "bridge"

export interface WorkbenchToggles {
  readonly engine: EngineMode
  readonly facts: boolean
  readonly pointers: boolean
  readonly meter: boolean
  readonly autoApprove: boolean
}

export const DEFAULT_TOGGLES: WorkbenchToggles = {
  engine: "kernel",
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

const Calculator = Tool.make("calculator", {
  description: "Work out a op b, where op is +, -, * or /.",
  parameters: Schema.Struct({
    a: Schema.Number,
    op: Schema.Literals(["+", "-", "*", "/"]),
    b: Schema.Number,
  }),
  success: Schema.Number,
  failure: Schema.String,
  failureMode: "return",
})

const Lookup = Tool.make("lookup", {
  description: "Look up an encyclopedia article on tides, volcanoes or honeybees.",
  parameters: Schema.Struct({
    topic: Schema.Literals(["tides", "volcanoes", "honeybees"]),
  }),
  success: Schema.String,
  failure: Schema.String,
  failureMode: "return",
})

const Show = Tool.make("show", {
  description: "Show a table of squares, cubes or a times table.",
  parameters: Schema.Struct({
    id: ViewId,
    table: Schema.Literals(["squares", "cubes", "times"]),
    n: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })),
  }),
  success: Schema.String,
  failure: Schema.String,
  failureMode: "return",
  dependencies: [CurrentTurn],
})

const Convert = Tool.make("convert", {
  description: "Convert a length between km and mi.",
  parameters: Schema.Struct({
    value: Schema.Number,
    from: Schema.Literals(["km", "mi"]),
    to: Schema.Literals(["km", "mi"]),
  }),
  success: Schema.Number,
})

const unitsSkill = defineSkill({
  id: "units",
  summary: "Convert a length between kilometres and miles.",
  instructions: "Convert lengths with convert using km or mi, and report to one decimal.",
  tools: Toolkit.make(Convert),
})

const workspaceSkill = defineSkill({
  id: "workspace",
  summary: "List, read, write and edit files in the workspace notes folder.",
  instructions: "Use listFiles, readFile, writeFile and editFile on workspace paths.",
  tools: fileTools,
})

const baseToolkit = Toolkit.merge(
  Toolkit.make(Calculator, Lookup, Show, ReadResult),
  factTools,
)

const heroSkills = skills(baseToolkit, unitsSkill, workspaceSkill)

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

export const HERO_LOOP_OPTIONS: LoopOptions = {
  system: "You are an interactive Efferent agent running live in the browser. Use your tools and skills concisely.",
  promptParts: heroPromptParts,
  maxSteps: 6,
  stepCapNote: "Summarize what ran so far in one short sentence.",
}

export const heroAgent = defineAgent({
  name: "workbench-agent",
  skills: heroSkills,
})

const baseHandlers = Toolkit.make(Calculator, Lookup, Show, ReadResult).toLayer({
  calculator: ({ a, op, b }) =>
    op === "/" && b === 0
      ? Effect.fail("cannot divide by zero")
      : Effect.succeed({ "+": a + b, "-": a - b, "*": a * b, "/": a / b }[op]),
  lookup: ({ topic }) => Effect.succeed(ARTICLES[topic] ?? ""),
  readResult,
  show: ({ id, table, n }) =>
    Effect.gen(function* () {
      const turn = yield* CurrentTurn
      const spec = table === "squares"
        ? { title: `Squares to ${n}`, columns: ["n", "n²"], rows: Array.from({ length: n }, (_, i) => [String(i + 1), String((i + 1) ** 2)]) }
        : table === "cubes"
          ? { title: `Cubes to ${n}`, columns: ["n", "n³"], rows: Array.from({ length: n }, (_, i) => [String(i + 1), String((i + 1) ** 3)]) }
          : { title: `Times table of ${n}`, columns: ["expr", "value"], rows: Array.from({ length: 6 }, (_, i) => [`${i + 1} × ${n}`, String((i + 1) * n)]) }
      const decoded = yield* Schema.decodeUnknownEffect(ViewData)({
        id,
        view: { _tag: "Table", ...spec },
      }).pipe(Effect.mapError((err) => err.message))
      yield* turn.append(showView(decoded.id, decoded.view))
      return `shown as ${id}`
    }),
})

const unitsHandlers = unitsSkill.tools.toLayer({
  convert: ({ value, from, to }) =>
    Effect.succeed(from === to ? value : from === "km" ? value / 1.609344 : value * 1.609344),
})

const SEED_FILES: Readonly<Record<string, string>> = {
  "notes/roadmap.md": "# Efferent Kernel\n- Sessions + append-only journal\n- 4-way Effect Layer plugins\n- Swappable AgentEngine",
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

/** Second swappable loop module built as an async Promise loop over `bridgeAgent` and `promiseToolsOf`. */
const bridgePromiseEngine = (
  options: LoopOptions = HERO_LOOP_OPTIONS,
): Layer.Layer<AgentEngine, never, Sessions | Memory | LanguageModel.LanguageModel> =>
  Layer.effect(
    AgentEngine,
    Effect.gen(function* () {
      const allSessions = yield* Sessions
      const memory = yield* Memory
      const model = yield* LanguageModel.LanguageModel
      return AgentEngine.of({
        run: <Tools extends Record<string, Tool.Any>>(
          agent: AgentDefinition<Tools> & OwnAgentTools<Tools>,
          input: AgentRunInput<Tools>,
        ) =>
          Effect.scoped(
            Effect.gen(function* () {
              const sessionId = input.session ?? (yield* allSessions.create({ owner: input.owner ?? "hero" }))
              const session = yield* allSessions.open(sessionId)
              const bridged = yield* bridgeAgent(agent, {
                ...options,
                session,
                ...(input.around === undefined ? {} : { around: input.around }),
              })
              const foreign = yield* promiseToolsOf(bridged)
              const services = yield* Effect.context<AgentServices<Tools>>()
              const runEffect = Effect.runPromiseWith(services)
              const askModel = async (toolsCallable: boolean, extraNote?: string) => {
                const history = await runEffect(memory.context(session))
                const events = await runEffect(session.journal)
                const baseOffered = await runEffect(agent.offered(events))
                const stepTools: Tools = { ...baseOffered.tools }
                if (options.promptParts !== undefined && !Object.hasOwn(baseOffered.tools, LOAD_PROMPT_PART)) {
                  Reflect.set(stepTools, LOAD_PROMPT_PART, LoadPromptPart)
                }
                const stepToolkit: Toolkit.WithHandler<Tools> = { ...baseOffered, tools: stepTools }
                const partsNote = await foreign.tailNote(history)
                const tailText = [partsNote, extraNote].filter((s): s is string => s !== undefined && s.length > 0).join("\n\n")
                const prompt = Prompt.make([
                  ...(foreign.systemPrompt === undefined ? [] : [{ role: "system" as const, content: foreign.systemPrompt }]),
                  ...history,
                  ...(tailText.length === 0 ? [] : [{ role: "user" as const, content: tailText }]),
                ])
                const parts = await runEffect(
                  Stream.runCollect(
                    model
                      .streamText({
                        prompt,
                        toolkit: stepToolkit,
                        ...(toolsCallable ? {} : { toolChoice: "none" as const }),
                        disableToolCallResolution: true,
                        toolCallValidation: "deferred",
                      })
                      .pipe(
                        Stream.tap((part) =>
                          part.type === "error"
                            ? Effect.fail(part.error)
                            : part.type === "text-delta" && input.onText !== undefined
                              ? input.onText(part.delta)
                              : Effect.void),
                      ),
                  ),
                )
                const list = Array.from(parts)
                return {
                  text: list.filter((p) => p.type === "text-delta").map((p) => p.delta).join(""),
                  calls: toolsCallable ? list.filter((p) => p.type === "tool-call") : [],
                }
              }
              return yield* Effect.tryPromise({
                try: async () => {
                  await foreign.appendUser(input.message)
                  let toolCalls = 0
                  let lastText = ""
                  for (let step = 1; step <= foreign.maxSteps; step += 1) {
                    const tools = await foreign.tools()
                    const reply = await askModel(true)
                    if (reply.text.trim().length > 0 || step === 1) lastText = reply.text
                    await foreign.appendAssistant(reply.text, reply.calls)
                    if (reply.calls.length === 0) {
                      return await foreign.finish({
                        outcome: "completed",
                        text: reply.text,
                        steps: step,
                        toolCalls,
                        session: Option.some(sessionId),
                      })
                    }
                    for (const call of reply.calls) {
                      toolCalls += 1
                      const found = tools.find((t) => t.name === call.name)
                      if (found !== undefined) {
                        await found.execute(call.params, { toolCallId: call.id })
                      } else {
                        await runEffect(bridged.runCall(call))
                      }
                    }
                  }
                  let steps = foreign.maxSteps
                  if (Option.isSome(foreign.stepCapNote)) {
                    const closing = await askModel(false, stepCapNoteText(foreign.stepCapNote.value))
                    steps += 1
                    if (closing.text.trim().length > 0) lastText = closing.text
                    await foreign.appendAssistant(closing.text, [])
                  }
                  return await foreign.finish({
                    outcome: "step-cap",
                    text: lastText,
                    steps,
                    toolCalls,
                    session: Option.some(sessionId),
                  })
                },
                catch: (cause) =>
                  new AgentEngineError({ reason: "ExecutionFailed", message: String(cause), cause }),
              })
            }).pipe(
              Effect.mapError((cause) =>
                Predicate.isTagged(cause, "AgentEngineError")
                  ? cause
                  : new AgentEngineError({ reason: "SessionFailed", message: String(cause), cause })),
            ),
          ),
      })
    }),
  )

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

  const buildBase = async () => {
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

    const engineLayer = (toggles.engine === "bridge" ? bridgePromiseEngine(HERO_LOOP_OPTIONS) : kernelEngine(HERO_LOOP_OPTIONS)).pipe(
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

    const worldLayer = Layer.merge(baseLayer, guardedFilesLayer)

    const toolStack = Layer.mergeAll(
      baseHandlers,
      unitsHandlers,
      heroSkills.handlers,
      factHandlers,
      fileHandlers,
      approvalLayer,
    ).pipe(Layer.provideMerge(worldLayer))

    try {
      await Effect.runPromise(
        Effect.flatMap(AgentEngine, (engine) =>
          engine.run(heroAgent, {
            message: trimmed,
            session,
            onText: (piece) =>
              Effect.sync(() => {
                streamingText += piece
                notify()
              }),
            around: (run) =>
              Effect.tap(run, () =>
                Effect.sync(() => {
                  if (toggles.meter) meteredCalls += 1
                })),
          })).pipe(Effect.provide(Layer.merge(engineLayer, toolStack))),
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
