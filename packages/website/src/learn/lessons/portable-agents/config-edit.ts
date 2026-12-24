// Controls and experiments for lesson 21 ("Portable agents"), operating on
// `engine.ts` (the configured loop module) while leaving `definition.ts` untouched.
import { Option } from "effect"

const SYSTEM_LINE = /^(  system:\n    )("(?:[^"\\]|\\.)*")(,)$/m
const MAX_STEPS_LINE = /^(  maxSteps: )([^\n,]+)(,)$/m

export const readSystem = (source: string): Option.Option<string> => {
  const match = SYSTEM_LINE.exec(source)
  if (match === null) return Option.none()
  try {
    const parsed: unknown = JSON.parse(match[2] ?? "")
    return typeof parsed === "string" ? Option.some(parsed) : Option.none()
  } catch {
    return Option.none()
  }
}

export const writeSystem = (source: string, next: string): Option.Option<string> =>
  SYSTEM_LINE.test(source)
    ? Option.some(source.replace(SYSTEM_LINE, `$1${JSON.stringify(next)}$3`))
    : Option.none()

export const readMaxSteps = (source: string): Option.Option<number> => {
  const match = MAX_STEPS_LINE.exec(source)
  if (match === null) return Option.none()
  const value = Number((match[2] ?? "").trim())
  return Number.isFinite(value) ? Option.some(value) : Option.none()
}

export const writeMaxSteps = (source: string, next: number | string): Option.Option<string> =>
  MAX_STEPS_LINE.test(source)
    ? Option.some(source.replace(MAX_STEPS_LINE, `$1${String(next)}$3`))
    : Option.none()

const STOCK_FACTORY_LINE = "export const makeLoop = (options = loopOptions) => kernelEngine(options)"

/** An independent async Promise-loop module over `bridgeAgent` and `promiseToolsOf` — uses neither `modelAnswer` nor `callTool`. */
export const PROMISE_ENGINE_CODE = `export const makeLoop = (options = loopOptions) =>
  Layer.effect(
    AgentEngine,
    Effect.gen(function* () {
      const allSessions = yield* Sessions
      const memory = yield* Memory
      const model = yield* LanguageModel.LanguageModel
      return AgentEngine.of({
        run: (agent, input) =>
          Effect.scoped(
            Effect.gen(function* () {
              const sessionId =
                input.session ?? (yield* allSessions.create({ owner: input.owner ?? "agent" }))
              const session = yield* allSessions.open(sessionId)
              const bridged = yield* bridgeAgent(agent, {
                ...options,
                session,
                ...(input.around === undefined ? {} : { around: input.around }),
              })
              const foreign = yield* promiseToolsOf(bridged)
              const services = yield* Effect.context()
              const runEffect = Effect.runPromiseWith(services)
              const askModel = async (toolsCallable, extraNote) => {
                const history = await runEffect(memory.context(session))
                const events = await runEffect(session.journal)
                const baseOffered = await runEffect(agent.offered(events))
                const stepTools = { ...baseOffered.tools }
                if (
                  options.promptParts !== undefined &&
                  !Object.hasOwn(baseOffered.tools, LOAD_PROMPT_PART)
                ) {
                  Reflect.set(stepTools, LOAD_PROMPT_PART, LoadPromptPart)
                }
                const stepToolkit = { ...baseOffered, tools: stepTools }
                const partsNote = await foreign.tailNote(history)
                const tailText = [partsNote, extraNote]
                  .filter((part) => part !== undefined && part.length > 0)
                  .join("\\n\\n")
                const prompt = Prompt.make([
                  ...(foreign.systemPrompt === undefined
                    ? []
                    : [{ role: "system", content: foreign.systemPrompt }]),
                  ...history,
                  ...(tailText.length === 0 ? [] : [{ role: "user", content: tailText }]),
                ])
                const parts = await runEffect(
                  Stream.runCollect(
                    model
                      .streamText({
                        prompt,
                        toolkit: stepToolkit,
                        ...(toolsCallable ? {} : { toolChoice: "none" }),
                        disableToolCallResolution: true,
                        toolCallValidation: "deferred",
                      })
                      .pipe(
                        Stream.tap((part) =>
                          part.type === "error"
                            ? Effect.fail(part.error)
                            : part.type === "text-delta" && input.onText !== undefined
                              ? input.onText(part.delta)
                              : Effect.void,
                        ),
                      ),
                  ),
                )
                const list = Array.from(parts)
                return {
                  text: list
                    .filter((part) => part.type === "text-delta")
                    .map((part) => part.delta)
                    .join(""),
                  calls: toolsCallable ? list.filter((part) => part.type === "tool-call") : [],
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
                      const found = tools.find((one) => one.name === call.name)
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
                  new AgentEngineError({
                    reason: "ExecutionFailed",
                    message: String(cause),
                    cause,
                  }),
              })
            }).pipe(
              Effect.mapError((cause) =>
                Predicate.isTagged(cause, "AgentEngineError")
                  ? cause
                  : new AgentEngineError({
                      reason: "SessionFailed",
                      message: String(cause),
                      cause,
                    }),
              ),
            ),
          ),
      })
    }),
  )`

/** Experiment 1: swap `kernelEngine` for the async Promise loop over `bridgeAgent` and `promiseToolsOf`. */
export const promiseEngine = (source: string): Option.Option<string> =>
  source.includes(STOCK_FACTORY_LINE) ? Option.some(source.replace(STOCK_FACTORY_LINE, PROMISE_ENGINE_CODE)) : Option.none()

const DROP_AROUND_CODE = `export const makeLoop = (options = loopOptions) =>
  Layer.effect(
    AgentEngine,
    Effect.map(AgentEngine, (base) =>
      AgentEngine.of({
        run: (agent, input) => {
          const { around: _dropped, ...withoutAround } = input
          return base.run(agent, withoutAround)
        },
      }),
    ),
  ).pipe(Layer.provide(kernelEngine(options)))`

/** Experiment 2: wrap the loop module with a bug that drops `input.around`. */
export const dropAround = (source: string): Option.Option<string> =>
  source.includes(STOCK_FACTORY_LINE) ? Option.some(source.replace(STOCK_FACTORY_LINE, DROP_AROUND_CODE)) : Option.none()

/** Experiment 3: set `maxSteps: 1` in `engine.ts` so a two-step skill turn hits the step cap and runs `stepCapNote`. */
export const oneStepCap = (source: string): Option.Option<string> =>
  writeMaxSteps(source, 1)
