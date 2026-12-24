// Controls and experiments for lesson 21 ("Portable agents"): controls adjust
// `system` and `MAX_STEPS` in `definition.ts`, while experiments swap the Tier
// 3 `StepBackend` in `engine.ts` without touching `definition.ts`.
import { Option, Schema } from "effect"

const systemLine = /((?:export )?const system =\s*)("(?:[^"\\\n]|\\.)*")/
const stepsLine = /((?:export )?const MAX_STEPS = )(\d+)/
const quoted = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String))

export const readSystem = (source: string): Option.Option<string> =>
  Option.flatMap(Option.fromNullishOr(systemLine.exec(source)?.[2]), quoted)

export const writeSystem = (source: string, next: string): Option.Option<string> =>
  systemLine.test(source)
    ? Option.some(source.replace(systemLine, (_all, head: string) => `${head}${JSON.stringify(next)}`))
    : Option.none()

export const readMaxSteps = (source: string): Option.Option<number> =>
  Option.map(Option.fromNullishOr(stepsLine.exec(source)?.[2]), Number)

export const writeMaxSteps = (source: string, next: number): Option.Option<string> =>
  stepsLine.test(source) && Number.isInteger(next) && next >= 1
    ? Option.some(source.replace(stepsLine, (_all, head: string) => `${head}${next}`))
    : Option.none()

const STOCK_FACTORY_LINE = "export const makeBackend = () => nativeStepBackend"

/** Adapter C: an async Promise driver over `promiseForeignStepBackend` with zero `Sessions`, `Memory`, `modelAnswer` or `callTool` in the driver. */
export const PROMISE_BACKEND_CODE = `export const makeBackend = () =>
  Layer.unwrap(
    Effect.gen(function* () {
      const services = yield* Effect.context()
      const runEffect = Effect.runPromiseWith(services)
      return promiseForeignStepBackend(async (req) => {
        const toolkit = Toolkit.make(
          ...req.tools.map((t) =>
            Tool.dynamic(t.name, {
              description: t.description,
              ...(Predicate.isObject(t.parameters) ? { parameters: t.parameters } : {}),
            }),
          ),
        )
        const withHistory = Prompt.make(req.messages)
        const withSystem =
          req.system === undefined ? withHistory : Prompt.setSystem(withHistory, req.system)
        const prompt =
          req.tailNote === undefined
            ? withSystem
            : Prompt.concat(withSystem, Prompt.make(req.tailNote))
        const parts = await runEffect(
          Stream.runCollect(
            LanguageModel.streamText(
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
            ).pipe(
              Stream.tap((part) => (part.type === "error" ? Effect.fail(part.error) : Effect.void)),
            ),
          ),
          { signal: req.signal },
        )
        let text = ""
        const toolCalls = []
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
    }),
  )`

/** Adapter B: wraps `nativeStepBackend` with `durableReplayStepBackend` and `inMemoryStepCheckpoints()`. */
export const DURABLE_BACKEND_CODE = `export const makeBackend = () =>
  Layer.effect(
    StepBackend,
    Effect.gen(function* () {
      const inner = yield* StepBackend
      const checkpoints = yield* StepCheckpointStore
      const runs = yield* Ref.make(0)
      return StepBackend.of({
        openTurn: (init) =>
          Effect.gen(function* () {
            const n = yield* Ref.updateAndGet(runs, (k) => k + 1)
            const replay = yield* Layer.build(
              durableReplayStepBackend({ runId: DurableRunId.make(\`turn-\${n}\`) }).pipe(
                Layer.provide(
                  Layer.merge(
                    Layer.succeed(StepBackend, inner),
                    Layer.succeed(StepCheckpointStore, checkpoints),
                  ),
                ),
              ),
            )
            return yield* Context.get(replay, StepBackend).openTurn(init)
          }),
      })
    }),
  ).pipe(Layer.provide(Layer.merge(nativeStepBackend, inMemoryStepCheckpoints())))`

/** Buggy `StepBackend` that commits concurrent tool calls as each fiber finishes instead of `calls[]` order (`parallel-pair-order`). */
export const BROKEN_BACKEND_CODE = `export const makeBackend = () =>
  Layer.effect(
    StepBackend,
    Effect.map(StepBackend, (base) =>
      StepBackend.of({
        openTurn: (init) =>
          Effect.map(base.openTurn(init), (turn) => ({
            ...turn,
            // Bug: appends each tool result as soon as it finishes instead of calls[] index order!
            executeToolsStep: ({ calls, concurrency, executeOne }) =>
              Effect.forEach(
                calls,
                (call) =>
                  Effect.flatMap(executeOne(call), ({ outcome, draft }) =>
                    Effect.as(turn.append(draft), outcome),
                  ),
                { concurrency },
              ),
          })),
      }),
    ),
  ).pipe(Layer.provide(nativeStepBackend))`

/** Experiment 1: swap `nativeStepBackend` for an async Promise driver over `promiseForeignStepBackend`. */
export const promiseBackend = (source: string): Option.Option<string> =>
  source.includes(STOCK_FACTORY_LINE) ? Option.some(source.replace(STOCK_FACTORY_LINE, PROMISE_BACKEND_CODE)) : Option.none()

/** Experiment 2: wrap `nativeStepBackend` with `durableReplayStepBackend` and `inMemoryStepCheckpoints()`. */
export const durableBackend = (source: string): Option.Option<string> =>
  source.includes(STOCK_FACTORY_LINE) ? Option.some(source.replace(STOCK_FACTORY_LINE, DURABLE_BACKEND_CODE)) : Option.none()

/** Experiment 3: break `parallel-pair-order` in `StepBackend`, caught by `stepBackendConformance`. */
export const brokenBackend = (source: string): Option.Option<string> =>
  source.includes(STOCK_FACTORY_LINE) ? Option.some(source.replace(STOCK_FACTORY_LINE, BROKEN_BACKEND_CODE)) : Option.none()
