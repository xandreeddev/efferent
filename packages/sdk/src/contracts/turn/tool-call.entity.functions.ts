import { Context, Effect, Option, Predicate, Schema, Stream } from "effect"
import type { Tool, Toolkit } from "effect/ai"
import { toolResult } from "@xandreed/core"
import type { JournalStorageError, ListenerFailed, OpenSession, SessionRefused, StoredDraft, StoredEvent } from "@xandreed/core"
import type { RunningTurn } from "./current-turn.port.js"
import { CurrentTurn } from "./current-turn.port.js"
import { runningTurn } from "./running-turn.entity.functions.js"
import { SentWhole } from "./sent-whole.port.js"
import { ASKED_ATTRIBUTE, OUTCOME_ATTRIBUTE, UNKNOWN } from "./telemetry.entity.js"
import { countTool } from "./telemetry.entity.functions.js"
import type { ArgumentsRefused } from "./tool-call.entity.js"

/**
 * A tool call as the model made it: its id, the tool's name and its parameters. Neither the name nor the
 * parameters is checked: a model can name a tool that is not offered and send parameters that do not fit, so the
 * name is any text and the parameters any value. The toolkit checks both when the call is run.
 *
 * @public
 */
export interface ModelToolCall {
  readonly id: string
  readonly name: string
  readonly params: unknown
}

/**
 * Whether the tool a call names asks for its result to be sent whole (`SentWhole`). The name is the model's: it is
 * looked up among the toolkit's own tools only, so a name it does not have, `constructor` included, asks for nothing.
 */
const sentWhole = (tools: Record<string, Tool.Any>, name: string): boolean => {
  const tool = Object.hasOwn(tools, name) ? tools[name] : undefined
  return tool !== undefined && Context.getOrElse(tool.annotations, SentWhole, () => false)
}

/** A failure as the model reads it: its message, or the value itself. */
const failureText = (error: unknown): string =>
  Predicate.hasProperty(error, "message") && Predicate.isString(error.message)
    ? error.message
    : Predicate.isObject(error) && !(error instanceof Error)
      ? JSON.stringify(error) ?? String(error)
      : String(error)

/** The words for a call whose arguments stop after `length` characters, before they are whole JSON. */
export const incompleteArguments = (tool: string, length: number): ArgumentsRefused => ({
  error: "IncompleteArguments",
  message: `The call to ${tool} arrived incomplete, so it did not run: its arguments stop after ${length} characters, before they are whole JSON. They were most likely cut off because the call was larger than one answer's output allows. Send the work in smaller calls.`,
})

/** The words for a call whose arguments are whole JSON but no object. */
export const argumentsNotAnObject = (tool: string): ArgumentsRefused => ({
  error: "ArgumentsNotAnObject",
  message: `The call to ${tool} did not run: its arguments are whole JSON, but not a JSON object. Call ${tool} again with its arguments as one JSON object.`,
})

/**
 * Why a call's parameters are refused before its tool is asked, when they are: parameters given as text are the
 * arguments as the provider received them, which did not read as a JSON object (the OpenAI-compatible provider hands
 * them on so). Text that does not parse is a call cut short; text that parses, or a pre-parsed non-object value, is a
 * whole value that is no object. Any plain object is the toolkit's to check.
 */
export const refusedArguments = (tool: string, params: unknown): Option.Option<ArgumentsRefused> =>
  Predicate.isString(params)
    ? Option.some(Option.match(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(params), {
      onNone: () => incompleteArguments(tool, params.length),
      onSome: () => argumentsNotAnObject(tool),
    }))
    : params === null || Array.isArray(params) || typeof params === "number" || typeof params === "boolean"
      ? Option.some(argumentsNotAnObject(tool))
      : Option.none()

/**
 * What a call of a toolkit's tools needs from the program that makes it: every service its tools declare in
 * `dependencies`, and what their schemas need to decode and encode, less the turn, which `callTool` gives each
 * call. A program that calls `callTool` and leaves one out does not compile. For a toolkit whose tools declare
 * nothing but `CurrentTurn`, it is `never`.
 *
 * @public
 */
export type ToolNeeds<Tools extends Record<string, Tool.Any>> = Exclude<Tool.HandlerServices<Tools[keyof Tools]>, CurrentTurn>

/**
 * A toolkit whose every tool has its own type. A tool typed `Tool.Any` has lost what it declares, so `ToolNeeds`
 * of a toolkit that holds one (a `Record<string, Tool.Any>`, or one such tool among its own) is `any`, which
 * names no dependency: none can be found missing. `callTool` refuses such a toolkit where it is passed, in these
 * words. The test is of `ToolNeeds` itself (`0 extends 1 & T` holds for `any` alone).
 *
 * @public
 */
export type OwnTools<Tools extends Record<string, Tool.Any>> = 0 extends 1 & ToolNeeds<Tools>
  ? "callTool needs each tool's own type: a toolkit with a tool typed Tool.Any has lost what its tools declare"
  : unknown

/**
 * The model's call, handed to the toolkit with its `id` so handlers see `context.toolCallId`. The model wrote the name
 * and the parameters, so the compiler cannot know which tool it is or that its parameters fit: the toolkit checks both
 * when it handles the call, and fails one it cannot take, which `callTool` stores as a failed result. These two are
 * the only type assertions on a tool's path. The call is typed over every tool of the toolkit, never over one name, so
 * what any tool needs stays in the type of the effect.
 */
const handled = <Tools extends Record<string, Tool.Any>>(toolkit: Toolkit.WithHandler<Tools>, call: ModelToolCall) =>
  toolkit.handle<keyof Tools>(call.name as keyof Tools, call.params as Tool.ParametersEncoded<Tools[keyof Tools]>, call.id)

/**
 * One known tool call as a wrapper around a toolkit sees it (`aroundTools`): the tool's name, its definition, the
 * raw parameters passed to `handle`, and the call's id when one was given.
 *
 * @public
 */
export interface WrappedToolCall<Tools extends Record<string, Tool.Any> = Record<string, Tool.Any>, Name extends keyof Tools = keyof Tools> {
  readonly name: Name & string
  readonly tool: Tools[Name]
  readonly params: Tool.ParametersEncoded<Tools[Name]>
  readonly id: Option.Option<string>
}

/**
 * A cross-cutting step around every known tool call of a toolkit (`aroundTools`): given `run` (parameter decoding and
 * the handler's execution) and `call`, it returns an Effect of the same results, error and requirements. Services the
 * wrapper itself needs are closed over where it is built, as `Memory` and `Approval` wrappers close over theirs, so
 * the toolkit's `ToolNeeds` stay what its tools declare.
 *
 * @public
 */
export type ToolWrapper<Tools extends Record<string, Tool.Any> = Record<string, Tool.Any>> = <Name extends keyof Tools, A, E, R>(
  run: Effect.Effect<A, E, R>,
  call: WrappedToolCall<Tools, Name>,
) => Effect.Effect<A, E, R>

/**
 * Wrap a `Toolkit.WithHandler` so `around` runs around every known tool call (parameter decoding and the handler's
 * execution together), keeping every tool's own type (`OwnTools` and `ToolNeeds` unchanged, with no type assertions).
 * Calls to a name the toolkit does not own pass straight to the inner toolkit to fail as unknown tools. Multiple
 * wrappers compose outside-in, as `Memory` and `Approval` wrappers do: the outermost applied runs first.
 *
 * @public
 */
export const aroundTools = <Tools extends Record<string, Tool.Any>>(
  around: ToolWrapper<Tools>,
) => (
  toolkit: Toolkit.WithHandler<Tools> & OwnTools<Tools>,
): Toolkit.WithHandler<Tools> =>
  wrapKnownTools(around, toolkit)

/**
 * Internal SDK helper applying `around` to a `Toolkit.WithHandler<Tools>` after `OwnTools<Tools>` was already checked
 * at an outer boundary (`aroundTools`, `AgentEngine.run`, `bridgeAgent`).
 */
export const wrapKnownTools = <Tools extends Record<string, Tool.Any>>(
  around: ToolWrapper<Tools>,
  toolkit: Toolkit.WithHandler<Tools>,
): Toolkit.WithHandler<Tools> => ({
  tools: toolkit.tools,
  handle: (name, params, toolCallId, options) => {
    const tool: Tools[typeof name] = toolkit.tools[name]
    if (typeof name !== "string" || !Object.hasOwn(toolkit.tools, name)) {
      return toolkit.handle(name, params, toolCallId, options)
    }
    const wrapped = around(
      Effect.flatMap(toolkit.handle(name, params, toolCallId, options), Stream.runCollect),
      { name, tool, params, id: Option.fromNullishOr(toolCallId) },
    )
    return Effect.succeed(Stream.unwrap(Effect.map(wrapped, Stream.fromArray)))
  },
})

/**
 * Run one call the model made, in the turn it belongs to, and store its
 * result: the tool's answer, or a failed result the model reads (the tool's
 * own failure, an unknown tool, parameters the toolkit refused, or a defect
 * in a handler, a write of its own that failed included). Parameters given as
 * text, the arguments a provider could not read as a JSON object, never reach
 * the tool, nor an `aroundTools` wrapper: the result says the call arrived incomplete (`IncompleteArguments`,
 * text cut before it is whole JSON) or that its arguments are no object
 * (`ArgumentsNotAnObject`), so the model can send it again in smaller calls
 * in the same turn (`refusedArguments`). The stored record
 * is returned. The turn is provided as `CurrentTurn`, so a tool that
 * declares it reaches the session; every other service a tool declares is
 * the program's to provide, and is in this effect's type (`ToolNeeds`), so
 * the toolkit is passed with its own type (`OwnTools`). A
 * tool annotated `SentWhole` has its result stored as `whole`, a failed one
 * too. It fails only when the result cannot be stored.
 *
 * The call is a span, `tool.call`, opened with the tool's name (`unknown`
 * for a name the toolkit has not, that name apart as `efferent.tool.asked`) and the
 * call's id and closed with whether its result is a failure
 * (`efferent.outcome`); a tool's own spans are under it. The parameters and
 * the result are not put on it: Effect AI's toolkit puts the parameters on
 * the span current where a call is handled, which is this one, and the
 * export drops them unless the host turned content on (ADR 0030). The call
 * is counted (`efferent.tool.calls`, by tool and outcome).
 *
 * @public
 */
export const callTool = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.WithHandler<Tools> & OwnTools<Tools>,
  call: ModelToolCall,
  session: OpenSession,
): Effect.Effect<StoredEvent, JournalStorageError | ListenerFailed | SessionRefused, ToolNeeds<Tools>> =>
  callCheckedTool(toolkit, call, session)

/** Internal SDK entry for `callTool` when `OwnTools<Tools>` was already checked at an outer boundary (`AgentEngine.run`). */
export const callCheckedTool = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.WithHandler<Tools>,
  call: ModelToolCall,
  session: OpenSession,
): Effect.Effect<StoredEvent, JournalStorageError | ListenerFailed | SessionRefused, ToolNeeds<Tools>> =>
  executeToolWith(toolkit, call, runningTurn(session), (execution) => session.append(execution.draft))

/**
 * Outcome of executing one tool call against a `Toolkit.WithHandler` under a `RunningTurn` (`runTool`), before or
 * apart from storing the draft in a `Sessions` journal.
 *
 * @public
 */
export interface ToolExecution {
  readonly call: ModelToolCall
  readonly result: unknown
  readonly isFailure: boolean
  readonly whole: boolean
  readonly draft: StoredDraft
}

/**
 * Execute one model tool call against `toolkit` with `CurrentTurn` provided as `turn` — applying `IncompleteArguments`
 * and `ArgumentsNotAnObject` validation, `aroundTools` wrappers, handler failure/defect capture, `SentWhole` lookup,
 * and the `tool.call` span and `efferent.tool.calls` counter — without requiring an `OpenSession`. Enables alternative
 * or external agent engines to execute Efferent tools with identical semantics (`callTool` appends `draft` to an
 * `OpenSession`).
 *
 * @public
 */
export const runTool = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.WithHandler<Tools> & OwnTools<Tools>,
  call: ModelToolCall,
  turn: RunningTurn,
): Effect.Effect<ToolExecution, never, ToolNeeds<Tools>> =>
  runCheckedTool(toolkit, call, turn)

/** Internal SDK entry for `runTool` when `OwnTools<Tools>` was already checked at an outer boundary (`bridgeAgent`). */
export const runCheckedTool = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.WithHandler<Tools>,
  call: ModelToolCall,
  turn: RunningTurn,
): Effect.Effect<ToolExecution, never, ToolNeeds<Tools>> =>
  executeToolWith(toolkit, call, turn, Effect.succeed)

const executeToolWith = <Tools extends Record<string, Tool.Any>, A, E, R>(
  toolkit: Toolkit.WithHandler<Tools>,
  call: ModelToolCall,
  turn: RunningTurn,
  after: (execution: ToolExecution) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, ToolNeeds<Tools> | R> => {
  const whole = sentWhole(toolkit.tools, call.name)
  const options = { whole }
  // A name the toolkit has is the host's; one it has not is the model's text, kept apart where the export can leave it out.
  const known = Object.hasOwn(toolkit.tools, call.name)
  const ran = (result: unknown, isFailure: boolean): ToolExecution => ({
    call,
    result,
    isFailure,
    whole,
    draft: toolResult(call, result, isFailure, options),
  })
  // Arguments that never read as an object are refused here, in words that say why, before the tool is asked: the
  // toolkit would say only that it expected an object. A name the toolkit has not stays its unknown tool.
  const refused = known ? refusedArguments(call.name, call.params) : Option.none()
  return Option.match(refused, {
    onSome: (failure) => Effect.succeed(ran(failure, true)),
    onNone: () => handled<Tools>(toolkit, call).pipe(
      Effect.flatMap(Stream.runLast),
      Effect.map(Option.match({
        onNone: () => ran(null, false),
        onSome: (last) => ran(last.encodedResult, last.isFailure),
      })),
      Effect.catch((error) => Effect.succeed(ran(failureText(error), true))),
      Effect.catchDefect((defect) => Effect.succeed(ran(failureText(defect), true))),
    ),
  }).pipe(
    Effect.provideService(CurrentTurn, turn),
    Effect.tap(({ isFailure }) => Effect.andThen(
      Effect.annotateCurrentSpan(OUTCOME_ATTRIBUTE, isFailure ? "failed" : "succeeded"),
      countTool(known ? Option.some(call.name) : Option.none(), isFailure),
    )),
    Effect.flatMap(after),
    Effect.withSpan("tool.call", {
      attributes: {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": known ? call.name : UNKNOWN,
        "gen_ai.tool.call.id": call.id.slice(0, NAME_SHOWN),
        ...(known ? {} : { [ASKED_ATTRIBUTE]: call.name.slice(0, NAME_SHOWN) }),
      },
    }),
  )
}

/** The most of a name the model wrote that a span carries: a tool's name or a call's id is short, unless the model went wrong. */
const NAME_SHOWN = 200
