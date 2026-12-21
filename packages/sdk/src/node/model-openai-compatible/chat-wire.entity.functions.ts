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

/** A thrown value's own words, or that it said none. */
const wordsOf = (error: unknown): string =>
  Predicate.hasProperty(error, "message") && Predicate.isString(error.message) ? error.message : "it said nothing of why"

/** A value as JSON text, or why it is none (a cycle, a bigint, nothing at all): never a stand-in. */
const jsonText = (value: unknown, what: string): Result.Result<string, string> =>
  Result.flatMap(
    Result.try({ try: () => JSON.stringify(value), catch: (error) => `${what} cannot be sent as JSON: ${wordsOf(error)}` }),
    (text: string | undefined) => (text === undefined ? Result.fail(`${what} cannot be sent as JSON: it is no value JSON holds`) : Result.succeed(text)),
  )

/** A value as the text the wire sends: a string as it is, anything else as its JSON. */
const asText = (value: unknown, what: string): Result.Result<string, string> => (Predicate.isString(value) ? Result.succeed(value) : jsonText(value, what))

/** A value as the JSON it is, decoded, so a body holds JSON alone; or why it is none, never a stand-in. */
const jsonOf = (value: unknown, what: string): Result.Result<Schema.Json, string> =>
  Result.mapError(Schema.decodeUnknownResult(Schema.Json)(value), (error) => `${what} is not JSON: ${error.message}`)

/** Fields as the JSON object they are, decoded; or why they are none. */
const jsonObjectOf = (value: unknown, what: string): Result.Result<Schema.JsonObject, string> =>
  Result.mapError(Schema.decodeUnknownResult(Schema.JsonObject)(value), (error) => `${what} are not JSON: ${error.message}`)

/** An id for a call the provider named none for: `call_<index>`, or with `_<n>` after it when an id already has that name. */
const freshId = (index: number, taken: ReadonlySet<string>): string => {
  const base = `call_${index}`
  if (!taken.has(base)) return base
  let n = 1
  while (taken.has(`${base}_${n}`)) n += 1
  return `${base}_${n}`
}

/** A file's data given by its address (a `URL`, or text that is an `http(s)` address), which the provider fetches. */
const addressOf = (data: Prompt.FilePart["data"]): Option.Option<string> =>
  data instanceof URL ? Option.some(data.href)
    : Predicate.isString(data) && /^https?:\/\//i.test(data) ? Option.some(data)
      : Option.none()

/** A file's bytes as base64 with the type its `data:` URL names, when it is one; or why they are not sent. */
interface Encoded {
  readonly base64: string
  readonly mediaType: Option.Option<string>
}

/**
 * A file's bytes as base64 (text given as base64, or as a `data:` URL in base64, taken as it is), or why they are not
 * sent: a `data:` URL that is not base64, and more bytes than `OPENAI_COMPATIBLE_FILE_LIMIT`.
 */
const base64Of = (data: string | Uint8Array): Result.Result<Encoded, string> => {
  if (Predicate.isString(data) && data.startsWith("data:")) {
    const url = /^data:([^;,]*)(?:;[^;,]*)*;base64,/.exec(data)
    if (url === null) return Result.fail("a file given as a data: URL that is not base64 cannot be sent")
    return base64Of(data.slice(url[0].length)).pipe(Result.map((encoded) => ({ ...encoded, mediaType: Option.filter(Option.fromNullishOr(url[1]), (type) => type.length > 0) })))
  }
  const base64 = Predicate.isString(data) ? data : Base64.encode(data)
  const bytes = Predicate.isString(data) ? Math.floor(data.length * 3 / 4) : data.length
  return bytes > OPENAI_COMPATIBLE_FILE_LIMIT
    ? Result.fail(`a file of ${bytes} bytes cannot be sent: a file may hold at most ${OPENAI_COMPATIBLE_FILE_LIMIT} bytes (20 MiB)`)
    : Result.succeed({ base64, mediaType: Option.none() })
}

/** The image type the first bytes say (PNG, JPEG, GIF, WebP), for an image whose part names none but `image/*`. */
const imageTypeOf = (base64: string): Option.Option<string> => Option.flatMap(Result.getSuccess(Base64.decode(base64.slice(0, 16))), (head) => {
  const at = (i: number, ...bytes: ReadonlyArray<number>) => bytes.every((byte, j) => head[i + j] === byte)
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return Option.some("image/png")
  if (at(0, 0xff, 0xd8, 0xff)) return Option.some("image/jpeg")
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return Option.some("image/gif")
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return Option.some("image/webp")
  return Option.none()
})

/**
 * A user's file as the wire's part, or why it is not sent: an image by its address, or as a `data:` URL of its bytes
 * labelled with the part's type (for `image/*`, the type its own `data:` URL names or its first bytes say, else
 * refused); a PDF as a `file` part with its bytes as a `data:` URL (chat completions take no PDF by address); any other
 * type refused, since chat completions take images and PDFs alone.
 */
const fileContent = (part: Prompt.FilePart): Result.Result<WireContentPart, string> => {
  if (part.mediaType.startsWith("image/")) {
    return Option.match(addressOf(part.data), {
      onSome: (url) => Result.succeed<WireContentPart>({ type: "image_url", image_url: { url } }),
      onNone: () => Predicate.isString(part.data) || part.data instanceof Uint8Array
        ? Result.flatMap(base64Of(part.data), (encoded): Result.Result<WireContentPart, string> => {
          const named = part.mediaType === "image/*" ? Option.orElse(encoded.mediaType, () => imageTypeOf(encoded.base64)) : Option.some(part.mediaType)
          return Option.match(named, {
            onNone: () => Result.fail("an image of type image/* whose bytes are no PNG, JPEG, GIF or WebP cannot be sent: name its type"),
            onSome: (mediaType) => Result.succeed({ type: "image_url", image_url: { url: `data:${mediaType};base64,${encoded.base64}` } }),
          })
        })
        : Result.fail("an image whose data is neither bytes nor an address cannot be sent"),
    })
  }
  if (part.mediaType === "application/pdf") {
    if (Option.isSome(addressOf(part.data))) return Result.fail("a PDF given by its address cannot be sent: chat completions take a PDF's bytes alone")
    return Predicate.isString(part.data) || part.data instanceof Uint8Array
      ? Result.map(base64Of(part.data), (encoded): WireContentPart => ({ type: "file", file: { filename: part.fileName ?? "file.pdf", file_data: `data:application/pdf;base64,${encoded.base64}` } }))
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

const assistantMessage = (message: Prompt.AssistantMessage): Result.Result<ReadonlyArray<WireMessage>, string> => {
  const content = textOf(message.content)
  return Result.map(
    Result.all(message.content.flatMap((part): ReadonlyArray<Result.Result<WireCall, string>> => part.type === "tool-call"
      ? [Result.map(jsonText(part.params, `the parameters of the call ${part.id}`), (args): WireCall => ({ id: part.id, type: "function", function: { name: part.name, arguments: args } }))]
      : [])),
    (calls): ReadonlyArray<WireMessage> => content.length === 0 && calls.length === 0
      ? []
      : [{ role: "assistant", content: content.length > 0 ? content : null, ...(calls.length > 0 ? { tool_calls: calls } : {}) }],
  )
}

/**
 * A prompt as the wire's messages: system and user text, a user's image or PDF as a part beside the text, each call
 * the assistant made with its id, each result answering its call's id, a result that is no text as its JSON.
 * Reasoning the model gave is not sent back. A user's file the wire cannot carry, and a call's parameters or a result
 * that is no JSON, fail with why, in words, and nothing is sent in their place.
 */
export const wireMessages = (prompt: Prompt.Prompt): Result.Result<ReadonlyArray<WireMessage>, string> =>
  Result.map(
    Result.all(prompt.content.map((message): Result.Result<ReadonlyArray<WireMessage>, string> => Match.value(message).pipe(
      Match.discriminatorsExhaustive("role")({
        system: (system) => Result.succeed<ReadonlyArray<WireMessage>>(system.content.length > 0 ? [{ role: "system", content: system.content }] : []),
        user: userMessage,
        assistant: assistantMessage,
        tool: (tool) => Result.all(tool.content.flatMap((part): ReadonlyArray<Result.Result<WireMessage, string>> => part.type === "tool-result"
          ? [Result.map(asText(part.result, `the result of the call ${part.id}`), (content): WireMessage => ({ role: "tool", tool_call_id: part.id, content }))]
          : [])),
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
export const toolFieldsOf = (tools: ReadonlyArray<Tool.Any>, choice: LanguageModel.ProviderOptions["toolChoice"]): Result.Result<Schema.JsonObject, string> => {
  const named = (names: ReadonlyArray<string>) => tools.filter((tool) => names.includes(tool.name))
  const [offered, wireChoice]: readonly [ReadonlyArray<Tool.Any>, Schema.Json] = Predicate.isString(choice)
    ? [tools, choice]
    : "tool" in choice
      ? [named([String(choice.tool)]), { type: "function", function: { name: String(choice.tool) } }]
      : [named(choice.oneOf.map(String)), choice.mode === "required" ? "required" : "auto"]
  if (offered.length === 0) return Result.succeed({})
  return Result.map(
    Result.all(wireTools(offered).map((tool) => Result.map(
      jsonOf(tool.function.parameters, `the parameters' schema of the tool ${tool.function.name}`),
      (parameters): Schema.Json => ({ type: tool.type, function: { name: tool.function.name, description: tool.function.description, parameters } }),
    ))),
    (declared): Schema.JsonObject => ({ tools: declared, tool_choice: wireChoice }),
  )
}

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
  return Result.flatMap(
    Result.try({
      try: () => Tool.getJsonSchemaFromSchema(format.schema, { transformer: OpenAiStructuredOutput.toCodecOpenAI }),
      catch: (error) => `the structured answer's schema cannot be sent as a strict JSON schema: ${wordsOf(error)}`,
    }),
    (made) => Result.map(
      jsonOf(made, "the structured answer's schema"),
      (schema): Schema.JsonObject => ({ response_format: { type: "json_schema", json_schema: { name: schemaNameOf(format.objectName), strict: true, schema } } }),
    ),
  )
}

/** The fields of `fields` that a request is made of, which a host may not give. */
const reservedIn = (fields: Schema.JsonObject | undefined): ReadonlyArray<string> => Object.keys(fields ?? {}).filter((key) => REQUEST_FIELDS.includes(key))

/**
 * The body of one call, or why it is not sent: the model, the messages, the tools, the answer's format, the stream's
 * fields when it streams, the output cap, then the layer's `extra` and this call's own `body` over it. A field a
 * request is made of in either is refused, never replaced; a prompt, a tool's schema, a format or a host's field the
 * wire cannot carry (a value that is no JSON among them) is refused in words, never sent as a stand-in.
 */
export const requestBody = (
  options: OpenAiCompatibleOptions,
  provider: LanguageModel.ProviderOptions,
  bound: Option.Option<number>,
  request: OpenAiCompatibleRequestOptions,
  stream: boolean,
): Result.Result<Schema.JsonObject, AiError.AiErrorReason> => {
  const invalid = (description: string): AiError.AiErrorReason => new AiError.InvalidRequestError({ description })
  const layerClash = reservedIn(options.extra)
  if (layerClash.length > 0) return Result.fail(invalid(`the extra body fields ${layerClash.join(", ")} are fields a request is made of, and are not sent`))
  const callClash = reservedIn(request.body)
  if (callClash.length > 0) return Result.fail(invalid(`the request's body fields ${callClash.join(", ")} are fields a request is made of, and are not sent`))
  return Result.gen(function* () {
    const messages = yield* Result.mapError(Result.flatMap(wireMessages(provider.prompt), (wire) => jsonOf(wire, "the messages")), invalid)
    const tools = yield* Result.mapError(toolFieldsOf(provider.tools, provider.toolChoice), invalid)
    const format = yield* Result.mapError(responseFormatOf(provider.responseFormat), (description): AiError.AiErrorReason => new AiError.UnsupportedSchemaError({ description }))
    const extra = yield* Result.mapError(jsonObjectOf(options.extra ?? {}, "the extra body fields"), invalid)
    const own = yield* Result.mapError(jsonObjectOf(request.body ?? {}, "the request's body fields"), invalid)
    const body: Schema.JsonObject = {
      model: options.model,
      messages,
      ...tools,
      ...format,
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
      ...Option.match(bound, { onNone: () => ({}), onSome: (cap) => ({ [options.outputField ?? "max_tokens"]: cap }) }),
      ...extra,
      ...own,
    }
    return body
  })
}

/** A `data:` line's chunk, decoded; none for a line that is no chunk. */
export const chunkOf = (data: string): Option.Option<WireChunk> => Schema.decodeUnknownOption(Schema.fromJsonString(WireChunk))(data)

/** An answer asked for whole, decoded; none for a body that is no answer. */
export const completionOf = (body: string): Option.Option<WireCompletion> => Schema.decodeUnknownOption(Schema.fromJsonString(WireCompletion))(body)

const errorMessageOf = (chunk: typeof ErrorChunk.Type): Option.Option<string> =>
  Predicate.isString(chunk.error) ? Option.some(chunk.error) : Option.fromNullishOr(chunk.error.message)

/** The words of an error chunk, when the line is one: the provider failed part way through the answer. */
export const errorIn = (data: string): Option.Option<string> =>
  Option.map(Schema.decodeUnknownOption(Schema.fromJsonString(ErrorChunk))(data), (chunk) => Option.getOrElse(errorMessageOf(chunk), () => "the provider failed part way"))

/** What one answer's stream has read before its first chunk. */
export const startReading: Reading = { text: false, calls: new Map(), refusal: "", finish: undefined, usage: undefined }

/**
 * One chunk read: the parts it hands on now and what is kept for the end (a call's arguments whole, the finish, the
 * usage). Text is handed on as it comes. A call's parameters are too, for a host to show while they stream: once its
 * name is known its `tool-params-start` (under its id, or `call_<index>` when the provider gave none, with `_<n>` when
 * another call has that id, fixed from then on), with what came of its arguments so far as a first
 * `tool-params-delta`, then each piece as one; an empty piece hands on nothing. The call itself is handed on whole at
 * the end. What the model says in refusal is kept for the end.
 */
export const readChunk = (reading: Reading, chunk: WireChunk): { readonly reading: Reading; readonly parts: ReadonlyArray<Response.StreamPartEncoded> } => {
  const parts: Array<Response.StreamPartEncoded> = []
  let text = reading.text
  const calls = new Map(reading.calls)
  let refusal = reading.refusal
  let finish = reading.finish
  for (const choice of chunk.choices ?? []) {
    const content = choice.delta?.content
    if (content !== undefined && content !== null && content.length > 0) {
      if (!text) parts.push({ type: "text-start", id: "text" })
      text = true
      parts.push({ type: "text-delta", id: "text", delta: content })
    }
    refusal += choice.delta?.refusal ?? ""
    for (const call of choice.delta?.tool_calls ?? []) {
      const known: ReadingCall = calls.get(call.index) ?? { id: "", name: "", args: "", started: false }
      const piece = call.function?.arguments ?? ""
      const name = known.name.length > 0 ? known.name : call.function?.name ?? ""
      const id = known.started || known.id.length > 0 ? known.id : call.id ?? ""
      const args = known.args + piece
      if (!known.started && name.length > 0) {
        const fixed = id.length > 0 ? id : freshId(call.index, new Set([...calls.values()].map((other) => other.id)))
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
  return { reading: { text, calls, refusal, finish, usage }, parts }
}

/** A refusal the model wrote in place of its answer, or a provider's content filter that stopped it: not worth another try. */
const declined = (refusal: string, finish: string | undefined): Option.Option<AiError.AiErrorReason> =>
  refusal.length > 0 ? Option.some(new AiError.ContentPolicyError({ description: `the model refused: ${refusal}` }))
    : finish === "content_filter" ? Option.some(new AiError.ContentPolicyError({ description: "the provider's content filter stopped the answer" }))
      : Option.none()

/**
 * Why a stream that finished is no answer, when it is none: the model's refusal or a content filter
 * (`ContentPolicyError`), or a cut at its output cap before any word or call (`UnknownError`), none worth another try.
 * A stream cut at its cap after some words or calls ends with them handed on and its finish `length`: they reached
 * the host as they came.
 */
export const streamRefusal = (reading: Reading): Option.Option<AiError.AiErrorReason> =>
  Option.orElse(declined(reading.refusal, reading.finish), () => reading.finish === "length" && !reading.text && reading.calls.size === 0
    ? Option.some(new AiError.UnknownError({ description: "the model used up its room for one answer before it wrote anything" }))
    : Option.none())

/**
 * A call's arguments as the model wrote them: the object they are when they read as a JSON object (none at all is
 * `{}`), else the text as it came, which a tool never takes. Text cut mid-call (a provider that stops the answer at
 * its output cap may still say `tool_calls`) and whole JSON that is no object both come as text, so the kernel's
 * `callTool` tells the model why the call did not run (`refusedArguments`), whatever the finish said.
 */
const paramsOf = (args: string): Schema.Json =>
  Option.getOrElse(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))(args.length > 0 ? args : "{}"), () => args)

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
      const id = call.id.length > 0 ? call.id : freshId(index, new Set([...reading.calls.values()].map((other) => other.id)))
      return [
        ...(call.started ? [{ type: "tool-params-end", id } as const] : []),
        { type: "tool-call", id, name: call.name, params: paramsOf(call.args), providerExecuted: false },
      ]
    }),
  { type: "finish", reason: finishReason(reading.finish), usage: usageOf(reading.usage) },
]

/** How an answer asked for whole finished and what it counted, as its finish part: what its call's span is told. */
export const wholeFinish = (completion: WireCompletion): Response.FinishPartEncoded => ({
  type: "finish",
  reason: finishReason(completion.choices?.[0]?.finish_reason ?? undefined),
  usage: usageOf(completion.usage ?? undefined),
})

/**
 * An answer asked for whole as Effect AI's parts, or why it is no answer: its text, each call whole in the order the
 * model asked (one with no id named by its place, `call_<index>`, with `_<n>` when another call has that id), then its
 * finish with the usage. A body with no choice is the provider's failure (worth another try); the model's refusal
 * (`message.refusal`) and a content filter are a `ContentPolicyError`, and an answer cut at its output cap
 * (`finish_reason: "length"`), whatever it holds, an `UnknownError`: a text or an object cut short is no answer, and
 * the same request would be cut again, so neither is worth another try.
 */
export const wholeAnswer = (completion: WireCompletion): Result.Result<ReadonlyArray<Response.PartEncoded>, AiError.AiErrorReason> => {
  const choice = completion.choices?.[0]
  if (choice === undefined) return Result.fail(new AiError.InternalProviderError({ description: "the provider's answer held no choice" }))
  const text = choice.message?.content ?? ""
  const calls = choice.message?.tool_calls ?? []
  const finish = choice.finish_reason ?? undefined
  const refused = declined(choice.message?.refusal ?? "", finish)
  if (Option.isSome(refused)) return Result.fail(refused.value)
  if (finish === "length") return Result.fail(new AiError.UnknownError({ description: "the answer was cut at its output cap before it was whole" }))
  const given = new Set(calls.flatMap((call) => (call.id !== undefined && call.id !== null && call.id.length > 0 ? [call.id] : [])))
  return Result.succeed([
    ...(text.length > 0 ? [{ type: "text", text } as const] : []),
    ...calls.map((call, index): Response.PartEncoded => ({
      type: "tool-call",
      id: call.id !== undefined && call.id !== null && call.id.length > 0 ? call.id : freshId(index, given),
      name: call.function?.name ?? "",
      params: paramsOf(call.function?.arguments ?? ""),
      providerExecuted: false,
    })),
    wholeFinish(completion),
  ])
}

/** The words of a failed response's body: its error's message when it is the wire's error, else its start. */
const saidIn = (body: string): string => Option.getOrElse(
  Option.flatMap(Schema.decodeUnknownOption(Schema.fromJsonString(ErrorChunk))(body), errorMessageOf),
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
