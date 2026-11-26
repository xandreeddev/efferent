import { Match, Option, Predicate, Result, Schema } from "effect"
import { AiError, OpenAiStructuredOutput, Tool } from "effect/ai"
import type { LanguageModel, Prompt, Response } from "effect/ai"
import { Base64 } from "effect/encoding"
import { ErrorChunk, REQUEST_FIELDS, WireChunk, WireCompletion } from "./chat-wire.entity.js"
import type { Reading, ReadingCall, WireCall, WireContentPart, WireMessage, WireTool, WireUsage } from "./chat-wire.entity.js"
import { OPENAI_COMPATIBLE_FILE_LIMIT } from "./openai-compatible.entity.js"
import type { OpenAiCompatibleOptions, OpenAiCompatibleRequestOptions } from "./openai-compatible.entity.js"

/** The parts of a message that are text, joined. */
const textOf = (parts: ReadonlyArray<{ readonly type: string }>): string =>
  parts.flatMap((part) => (part.type === "text" && Predicate.hasProperty(part, "text") && Predicate.isString(part.text) ? [part.text] : [])).join("")

/** A value as the text the wire sends: a string as it is, anything else as JSON. */
const asText = (value: unknown): string => (Predicate.isString(value) ? value : JSON.stringify(value) ?? "null")

/** A thrown value's own words, or that it said none. */
const wordsOf = (error: unknown): string =>
  Predicate.hasProperty(error, "message") && Predicate.isString(error.message) ? error.message : "it said nothing of why"

/** A file's data given by its address (a `URL`, or text that is an `http(s)` address), which the provider fetches. */
const addressOf = (data: Prompt.FilePart["data"]): Option.Option<string> =>
  data instanceof URL ? Option.some(data.href)
    : Predicate.isString(data) && /^https?:\/\//i.test(data) ? Option.some(data)
      : Option.none()

/** A file's bytes as base64 (text given as base64, or as a `data:` URL, is taken as it is), or why they are not sent. */
const base64Of = (data: string | Uint8Array): Result.Result<string, string> => {
  const encoded = Predicate.isString(data) ? data.replace(/^data:[^,]*;base64,/, "") : Base64.encode(data)
  const bytes = Predicate.isString(data) ? Math.floor(encoded.length * 3 / 4) : data.length
  return bytes > OPENAI_COMPATIBLE_FILE_LIMIT
    ? Result.fail(`a file of ${bytes} bytes cannot be sent: a file may hold at most ${OPENAI_COMPATIBLE_FILE_LIMIT} bytes (20 MiB)`)
    : Result.succeed(encoded)
}

/**
 * A user's file as the wire's part, or why it is not sent: an image (`image/*`, `image/*` itself as JPEG) by its
 * address or as a `data:` URL of its bytes; a PDF as a `file` part with its bytes as a `data:` URL (chat completions
 * take no PDF by address); any other type refused, since chat completions take images and PDFs alone.
 */
const fileContent = (part: Prompt.FilePart): Result.Result<WireContentPart, string> => {
  if (part.mediaType.startsWith("image/")) {
    const mediaType = part.mediaType === "image/*" ? "image/jpeg" : part.mediaType
    return Option.match(addressOf(part.data), {
      onSome: (url) => Result.succeed<WireContentPart>({ type: "image_url", image_url: { url } }),
      onNone: () => Predicate.isString(part.data) || part.data instanceof Uint8Array
        ? Result.map(base64Of(part.data), (data): WireContentPart => ({ type: "image_url", image_url: { url: `data:${mediaType};base64,${data}` } }))
        : Result.fail("an image whose data is neither bytes nor an address cannot be sent"),
    })
  }
  if (part.mediaType === "application/pdf") {
    if (Option.isSome(addressOf(part.data))) return Result.fail("a PDF given by its address cannot be sent: chat completions take a PDF's bytes alone")
    return Predicate.isString(part.data) || part.data instanceof Uint8Array
      ? Result.map(base64Of(part.data), (data): WireContentPart => ({ type: "file", file: { filename: part.fileName ?? "file.pdf", file_data: `data:application/pdf;base64,${data}` } }))
      : Result.fail("a PDF whose data is neither bytes nor an address cannot be sent")
  }
  return Result.fail(`this provider sends a user's images and PDFs: a file of type ${part.mediaType} cannot be sent`)
}

/** A user's message: its text as it is when it holds only text, else its parts in order, each file as the wire's part. */
const userMessage = (message: Prompt.UserMessage): Result.Result<ReadonlyArray<WireMessage>, string> => {
  if (message.content.every((part) => part.type === "text")) {
    const content = textOf(message.content)
    return Result.succeed(content.length > 0 ? [{ role: "user", content }] : [])
  }
  return Result.map(
    Result.all(message.content.map((part): Result.Result<ReadonlyArray<WireContentPart>, string> => Match.value(part).pipe(
      Match.discriminatorsExhaustive("type")({
        text: (text) => Result.succeed<ReadonlyArray<WireContentPart>>(text.text.length > 0 ? [{ type: "text", text: text.text }] : []),
        file: (file) => Result.map(fileContent(file), (content) => [content]),
      }),
    ))),
    (parts): ReadonlyArray<WireMessage> => [{ role: "user", content: parts.flat() }],
  )
}

const assistantMessage = (message: Prompt.AssistantMessage): ReadonlyArray<WireMessage> => {
  const content = textOf(message.content)
  const calls = message.content.flatMap((part): ReadonlyArray<WireCall> =>
    part.type === "tool-call" ? [{ id: part.id, type: "function", function: { name: part.name, arguments: JSON.stringify(part.params) ?? "{}" } }] : [])
  if (content.length === 0 && calls.length === 0) return []
  return [{ role: "assistant", content: content.length > 0 ? content : null, ...(calls.length > 0 ? { tool_calls: calls } : {}) }]
}

/**
 * A prompt as the wire's messages: system and user text, a user's image or PDF as a part beside the text, each call
 * the assistant made with its id, each result answering its call's id, a result that is no text as its JSON.
 * Reasoning the model gave is not sent back. A user's file the wire cannot carry fails with why, in words, and
 * nothing is sent in its place.
 */
export const wireMessages = (prompt: Prompt.Prompt): Result.Result<ReadonlyArray<WireMessage>, string> =>
  Result.map(
    Result.all(prompt.content.map((message): Result.Result<ReadonlyArray<WireMessage>, string> => Match.value(message).pipe(
      Match.discriminatorsExhaustive("role")({
        system: (system) => Result.succeed<ReadonlyArray<WireMessage>>(system.content.length > 0 ? [{ role: "system", content: system.content }] : []),
        user: userMessage,
        assistant: (assistant) => Result.succeed(assistantMessage(assistant)),
        tool: (tool) => Result.succeed(tool.content.flatMap((part): ReadonlyArray<WireMessage> =>
          part.type === "tool-result" ? [{ role: "tool", tool_call_id: part.id, content: asText(part.result) }] : [])),
      }),
    ))),
    (groups) => groups.flat(),
  )

/** The tools offered, as the wire declares them: name, description and the JSON schema of their parameters. */
export const wireTools = (tools: ReadonlyArray<Tool.Any>): ReadonlyArray<WireTool> =>
  tools.map((tool) => ({ type: "function", function: { name: tool.name, description: Tool.getDescription(tool) ?? "", parameters: Tool.getJsonSchema(tool) } }))

/**
 * The tools a call offers and how the model may use them, as the wire says it: every tool, or those a `oneOf` names;
 * `auto`, `none`, `required`, or one tool by name.
 */
export const toolFieldsOf = (tools: ReadonlyArray<Tool.Any>, choice: LanguageModel.ProviderOptions["toolChoice"]): Schema.JsonObject => {
  const named = (names: ReadonlyArray<string>) => tools.filter((tool) => names.includes(tool.name))
  const [offered, wireChoice]: readonly [ReadonlyArray<Tool.Any>, Schema.Json] = Predicate.isString(choice)
    ? [tools, choice]
    : "tool" in choice
      ? [named([String(choice.tool)]), { type: "function", function: { name: String(choice.tool) } }]
      : [named(choice.oneOf.map(String)), choice.mode === "required" ? "required" : "auto"]
  if (offered.length === 0) return {}
  return { tools: wireTools(offered).map((tool) => ({ type: tool.type, function: { name: tool.function.name, description: tool.function.description, parameters: toJson(tool.function.parameters) } })), tool_choice: wireChoice }
}

/** A JSON schema as the JSON value it is: decoded, so a body holds JSON alone. */
const toJson = (value: unknown): Schema.Json => Option.getOrElse(Schema.decodeUnknownOption(Schema.Json)(value), () => ({}))

/** A structured answer's name as the wire takes it: letters, digits, `_` and `-`, 1 to 64 of them. */
const schemaNameOf = (objectName: string): string => {
  const name = objectName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64)
  return name.length > 0 ? name : "answer"
}

/**
 * The fields that ask for the answer's format: none for text; for a structured answer, its schema as a strict JSON
 * schema (`response_format: { type: "json_schema", json_schema: { name, strict: true, schema } }`), made by Effect
 * AI's OpenAI structured-output rules, the ones the answer is decoded by (`toCodecOpenAI`). A schema those rules
 * cannot make one of (its root no object) is refused, in their words.
 */
export const responseFormatOf = (format: LanguageModel.ProviderOptions["responseFormat"]): Result.Result<Schema.JsonObject, string> => {
  if (format.type === "text") return Result.succeed({})
  return Result.map(
    Result.try({
      try: () => Tool.getJsonSchemaFromSchema(format.schema, { transformer: OpenAiStructuredOutput.toCodecOpenAI }),
      catch: (error) => `the structured answer's schema cannot be sent as a strict JSON schema: ${wordsOf(error)}`,
    }),
    (schema) => ({ response_format: { type: "json_schema", json_schema: { name: schemaNameOf(format.objectName), strict: true, schema: toJson(schema) } } }),
  )
}

/** The fields of `fields` that a request is made of, which a host may not give. */
const reservedIn = (fields: Schema.JsonObject | undefined): ReadonlyArray<string> => Object.keys(fields ?? {}).filter((key) => REQUEST_FIELDS.includes(key))

/**
 * The body of one call, or why it is not sent: the model, the messages, the tools, the answer's format, the stream's
 * fields when it streams, the output cap, then the layer's `extra` and this call's own `body` over it. A field a
 * request is made of in either is refused, never replaced; a prompt or a format the wire cannot carry is refused in
 * words.
 */
export const requestBody = (
  options: OpenAiCompatibleOptions,
  provider: LanguageModel.ProviderOptions,
  bound: Option.Option<number>,
  request: OpenAiCompatibleRequestOptions,
  stream: boolean,
): Result.Result<Schema.JsonObject, AiError.AiErrorReason> => {
  const refused = (description: string) => Result.fail(new AiError.InvalidRequestError({ description }))
  const layerClash = reservedIn(options.extra)
  if (layerClash.length > 0) return refused(`the extra body fields ${layerClash.join(", ")} are fields a request is made of, and are not sent`)
  const callClash = reservedIn(request.body)
  if (callClash.length > 0) return refused(`the request's body fields ${callClash.join(", ")} are fields a request is made of, and are not sent`)
  return Result.match(wireMessages(provider.prompt), {
    onFailure: refused,
    onSuccess: (messages) => Result.match(responseFormatOf(provider.responseFormat), {
      onFailure: (description) => Result.fail(new AiError.UnsupportedSchemaError({ description })),
      onSuccess: (format): Result.Result<Schema.JsonObject, AiError.AiErrorReason> => Result.succeed({
        model: options.model,
        messages: toJson(messages),
        ...toolFieldsOf(provider.tools, provider.toolChoice),
        ...format,
        ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
        ...Option.match(bound, { onNone: () => ({}), onSome: (cap) => ({ [options.outputField ?? "max_tokens"]: cap }) }),
        ...options.extra,
        ...request.body,
      }),
    }),
  })
}

/** A `data:` line's chunk, decoded; none for a line that is no chunk. */
export const chunkOf = (data: string): Option.Option<WireChunk> => Schema.decodeUnknownOption(Schema.fromJsonString(WireChunk))(data)

/** An answer asked for whole, decoded; none for a body that is no answer. */
export const completionOf = (body: string): Option.Option<WireCompletion> => Schema.decodeUnknownOption(Schema.fromJsonString(WireCompletion))(body)

/** The words of an error chunk, when the line is one: the provider failed part way through the answer. */
export const errorIn = (data: string): Option.Option<string> =>
  Option.map(Schema.decodeUnknownOption(Schema.fromJsonString(ErrorChunk))(data), (chunk) => chunk.error.message ?? "the provider failed part way")

/** What one answer's stream has read before its first chunk. */
export const startReading: Reading = { text: false, calls: new Map(), finish: undefined, usage: undefined }

/**
 * One chunk read: the parts it hands on now and what is kept for the end (a call's arguments whole, the finish, the
 * usage). Text is handed on as it comes. A call's parameters are too, for a host to show while they stream: once its
 * name is known its `tool-params-start` (under its id, or `call_<index>` when the provider gave none, fixed from then
 * on), with what came of its arguments so far as a first `tool-params-delta`, then each piece as one; an empty piece
 * hands on nothing. The call itself is handed on whole at the end.
 */
export const readChunk = (reading: Reading, chunk: WireChunk): { readonly reading: Reading; readonly parts: ReadonlyArray<Response.StreamPartEncoded> } => {
  const parts: Array<Response.StreamPartEncoded> = []
  let text = reading.text
  const calls = new Map(reading.calls)
  let finish = reading.finish
  for (const choice of chunk.choices ?? []) {
    const content = choice.delta?.content
    if (content !== undefined && content !== null && content.length > 0) {
      if (!text) parts.push({ type: "text-start", id: "text" })
      text = true
      parts.push({ type: "text-delta", id: "text", delta: content })
    }
    for (const call of choice.delta?.tool_calls ?? []) {
      const known: ReadingCall = calls.get(call.index) ?? { id: "", name: "", args: "", started: false }
      const piece = call.function?.arguments ?? ""
      const name = known.name.length > 0 ? known.name : call.function?.name ?? ""
      const id = known.started || known.id.length > 0 ? known.id : call.id ?? ""
      const args = known.args + piece
      if (!known.started && name.length > 0) {
        const fixed = id.length > 0 ? id : `call_${call.index}`
        parts.push({ type: "tool-params-start", id: fixed, name, providerExecuted: false })
        if (args.length > 0) parts.push({ type: "tool-params-delta", id: fixed, delta: args })
        calls.set(call.index, { id: fixed, name, args, started: true })
      } else {
        if (known.started && piece.length > 0) parts.push({ type: "tool-params-delta", id, delta: piece })
        calls.set(call.index, { id, name, args, started: known.started })
      }
    }
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) finish = choice.finish_reason
  }
  const usage = chunk.usage !== undefined && chunk.usage !== null ? chunk.usage : reading.usage
  return { reading: { text, calls, finish, usage }, parts }
}

/** A call's arguments as the model wrote them: an object when they read as JSON, else the text as it came. */
const paramsOf = (args: string): Schema.Json =>
  Option.getOrElse(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(args.length > 0 ? args : "{}"), () => args)

/** The finish reasons the wire gives, in Effect AI's words. */
const FINISH: Readonly<Record<string, Response.FinishReason>> = { stop: "stop", length: "length", tool_calls: "tool-calls", content_filter: "content-filter" }
const finishReason = (reason: string | undefined): Response.FinishReason =>
  reason === undefined ? "unknown" : Object.hasOwn(FINISH, reason) ? FINISH[reason] ?? "other" : "other"

/** What the provider counted, in Effect AI's usage: none of a count it did not give. */
export const usageOf = (usage: WireUsage | undefined): typeof Response.Usage.Encoded => {
  if (usage === undefined) return { inputTokens: { uncached: undefined, total: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: undefined, text: undefined, reasoning: undefined } }
  const cacheRead = usage.prompt_tokens_details?.cached_tokens ?? undefined
  const cacheWrite = usage.prompt_tokens_details?.cache_write_tokens ?? undefined
  const total = usage.prompt_tokens ?? undefined
  return {
    inputTokens: { total, cacheRead, cacheWrite, uncached: total === undefined ? undefined : total - (cacheRead ?? 0) - (cacheWrite ?? 0) },
    outputTokens: { total: usage.completion_tokens ?? undefined, text: undefined, reasoning: usage.completion_tokens_details?.reasoning_tokens ?? undefined },
  }
}

/**
 * The stream's end: the text closed, then each call in the order the model asked, its parameters' preview ended
 * (`tool-params-end`) before the call whole under the same id (a call never previewed, which never had a name, named
 * by its id or its place), then the finish with the usage.
 */
export const endReading = (reading: Reading): ReadonlyArray<Response.StreamPartEncoded> => [
  ...(reading.text ? [{ type: "text-end", id: "text" } as const] : []),
  ...[...reading.calls.entries()]
    .sort(([a], [b]) => a - b)
    .flatMap(([index, call]): ReadonlyArray<Response.StreamPartEncoded> => {
      const id = call.id.length > 0 ? call.id : `call_${index}`
      return [
        ...(call.started ? [{ type: "tool-params-end", id } as const] : []),
        { type: "tool-call", id, name: call.name, params: paramsOf(call.args), providerExecuted: false },
      ]
    }),
  { type: "finish", reason: finishReason(reading.finish), usage: usageOf(reading.usage) },
]

/**
 * An answer asked for whole as Effect AI's parts, or why it is no answer: its text, each call whole in the order the
 * model asked (one with no id named by its place), then its finish with the usage. A body with no choice, and an
 * answer cut by its output cap before any word or call, are no answer.
 */
export const wholeAnswer = (completion: WireCompletion): Result.Result<ReadonlyArray<Response.PartEncoded>, AiError.AiErrorReason> => {
  const choice = completion.choices?.[0]
  if (choice === undefined) return Result.fail(new AiError.InternalProviderError({ description: "the provider's answer held no choice" }))
  const text = choice.message?.content ?? ""
  const calls = choice.message?.tool_calls ?? []
  const finish = choice.finish_reason ?? undefined
  if (finish === "length" && text.length === 0 && calls.length === 0) {
    return Result.fail(new AiError.UnknownError({ description: "the model used up its room for one answer before it wrote anything" }))
  }
  return Result.succeed([
    ...(text.length > 0 ? [{ type: "text", text } as const] : []),
    ...calls.map((call, index): Response.PartEncoded => ({
      type: "tool-call",
      id: call.id !== undefined && call.id !== null && call.id.length > 0 ? call.id : `call_${index}`,
      name: call.function?.name ?? "",
      params: paramsOf(call.function?.arguments ?? ""),
      providerExecuted: false,
    })),
    { type: "finish", reason: finishReason(finish), usage: usageOf(completion.usage ?? undefined) },
  ])
}

/** The words of a failed response's body: its error's message when it is the wire's error, else its start. */
const saidIn = (body: string): string => Option.getOrElse(
  Option.flatMap(Schema.decodeUnknownOption(Schema.fromJsonString(ErrorChunk))(body), (chunk) => Option.fromNullishOr(chunk.error.message)),
  () => body.slice(0, 300),
)

/**
 * A refusal or failure the provider answered with, as an `AiError` whose reason says whether another try is worth it:
 * a key refused (401) or not allowed the model (403) and no credit (402) are not; a rate limit (429), a request that
 * outlived its wait (408) and the provider's own failure (5xx) are; anything else is a request it will not take.
 */
export const failureOf = (module: string, method: string, status: number, body: string): AiError.AiError => {
  const said = saidIn(body)
  const description = said.length > 0 ? said : `the provider answered ${status}`
  const reason = status === 401 ? new AiError.AuthenticationError({ kind: "InvalidKey", description })
    : status === 403 ? new AiError.AuthenticationError({ kind: "InsufficientPermissions", description })
      : status === 402 ? new AiError.QuotaExhaustedError({})
        : status === 429 ? new AiError.RateLimitError({})
          : status === 408 || status >= 500 ? new AiError.InternalProviderError({ description })
            : new AiError.InvalidRequestError({ description })
  return AiError.make({ module, method, reason })
}

/**
 * What the provider reported one whole answer used, in the charge's counts, with what it billed when it says; none
 * when it said neither its counts nor its bill, which leaves the call's usage unknown, never zero.
 */
export const reportedOf = (usage: WireUsage | undefined): Option.Option<{ readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number; readonly billed: number | undefined }> => {
  if (usage === undefined) return Option.none()
  const billed = usage.cost ?? undefined
  const input = usage.prompt_tokens ?? undefined
  const output = usage.completion_tokens ?? undefined
  if (billed === undefined && (input === undefined || output === undefined)) return Option.none()
  return Option.some({ input: input ?? 0, output: output ?? 0, cacheRead: usage.prompt_tokens_details?.cached_tokens ?? 0, cacheWrite: usage.prompt_tokens_details?.cache_write_tokens ?? 0, billed })
}
