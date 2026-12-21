import { expect, test } from "bun:test"
import { AiError, LanguageModel, Prompt } from "effect/ai"
import { Cause, Effect, Fiber, Layer, Option, Predicate, Ref, Schema, SchemaRepresentation, Stream } from "effect"
import type { AssessmentError } from "./assessment.entity.js"
import type { Evaluator } from "./assessment.usecase.js"
import { unknownEvaluationUsage } from "./assessment.usecase.functions.js"
import { graderFromEvaluator } from "./adapters/evaluator-grader.adapter.js"
import { EvalId } from "./domain/identity.entity.js"
import { isUnavailable, reasonOf } from "./domain/identity.entity.functions.js"
import { GraderAssessment } from "./ports/grader-assessment.port.js"
import { SemanticJudge } from "./ports/semantic-judge.port.js"
import { SemanticInput } from "./semantic.entity.js"
import { semanticResponseSchema, validateSemanticAnswers } from "./semantic.entity.functions.js"
import { semanticEvaluator } from "./evaluators/semantic.usecase.js"
import { SemanticJevLive } from "./adapters/semantic-jev.adapter.js"
import { SemanticLlmLive } from "./adapters/semantic-llm.adapter.js"
import { spanRecorder } from "./testing/fixture.testing.js"

const input: SemanticInput = { state: "Answer: open at 09:00. Evidence: hours 09:00–17:00.", questions: {
  groundedness: { type: "boolean", instructions: "All factual claims are supported by the evidence." },
  completeness: { type: "score", instructions: "Coverage of expected opening time.", criteria: ["Missing", "Partial", "Complete"] },
  preference: { type: "choice", instructions: "Choose the better supported answer.", criteria: { A: "First", B: "Second", tie: "Equal" } },
} }
const answers = { groundedness: { type: "boolean" as const, probability: 0.9 }, completeness: { type: "score" as const, score: 1.5 }, preference: { type: "choice" as const, choice: "A" } }
const State = Schema.Struct({ state: Schema.String })
const evaluator = semanticEvaluator({ id: "quality", version: "rubric-v1", questions: input.questions, state: (value: typeof State.Type) => value.state })
const candidate = { id: EvalId.make("candidate"), configuration: {}, fingerprints: {} }
/** One grade of `rubric` behind a grader of every metric it declares, over the input's state, judged by `judge`. */
const grade = (judge: Layer.Layer<SemanticJudge, AssessmentError>, rubric: Evaluator<typeof State.Type, SemanticJudge> = evaluator) =>
  GraderAssessment.use((port) => port.assess({ projection: "state", version: "1", input: { state: input.state }, references: [], omissions: [], bytes: 0, fingerprint: "state" }, candidate)).pipe(
    Effect.provide(graderFromEvaluator({ definition: { id: EvalId.make(rubric.id), version: rubric.version, kind: "model", metrics: rubric.metrics, fingerprints: {} }, input: State, evaluator: rubric }, judge).layer),
  )
const finish = { type: "finish" as const, reason: "stop" as const, usage: { inputTokens: { total: 10 }, outputTokens: { total: 5 } } }
const model = (prompts: Ref.Ref<ReadonlyArray<string>>) => Layer.effect(LanguageModel.LanguageModel, LanguageModel.make({
  generateText: (request) => Ref.update(prompts, (prior) => [...prior, JSON.stringify(request.prompt)]).pipe(Effect.as([{ type: "text" as const, text: JSON.stringify({ answers }) }, finish])),
  streamText: () => Stream.die("unused"),
}))

test("a single Jev request emits selected typed metrics and preserves unknown usage", async () => {
  const calls: SemanticInput[] = []
  const layer = SemanticJevLive({ evaluate: async (request) => { calls.push(request); return { answers } } })
  const result = await Effect.runPromise(grade(layer))
  expect(calls).toEqual([input])
  expect(result.status).toBe("scored")
  expect(result.metrics).toEqual([{ kind: "probability", name: "groundedness", value: 0.9 }, { kind: "score", name: "completeness", value: 1.5, min: 0, max: 2 }, { kind: "preference", name: "preference", value: "A" }])
  expect(result.metadata.backend).toBe("jev")
  expect(Option.isNone(result.usage.costUsd)).toBe(true)
  expect(Option.isNone(result.usage.inputTokens)).toBe(true)
})

/** A judge over a model whose every call fails with `reason`. */
const failingJudge = (reason: AiError.AiErrorReason) => SemanticLlmLive({
  id: "llm-failing", prompt: (request) => Prompt.make([{ role: "user", content: JSON.stringify(request) }]),
}).pipe(Layer.provide(Layer.effect(LanguageModel.LanguageModel, LanguageModel.make({
  generateText: () => Effect.fail(AiError.make({ module: "Scripted", method: "generateObject", reason })),
  streamText: () => Stream.die("unused"),
}))))

test("a provider failure the next call may not repeat is unavailable; a lasting one is an error; each is named by its reason", async () => {
  const limited = await Effect.runPromise(grade(failingJudge(new AiError.RateLimitError({}))).pipe(Effect.flip))
  const denied = await Effect.runPromise(grade(failingJudge(new AiError.AuthenticationError({ kind: "InvalidKey" }))).pipe(Effect.flip))
  expect([isUnavailable(limited), reasonOf(Cause.fail(limited))]).toEqual([true, "unavailable: RateLimitError: Scripted.generateObject: Rate limit exceeded"])
  expect([isUnavailable(denied), reasonOf(Cause.fail(denied))]).toEqual([false, "provider: AuthenticationError: Scripted.generateObject: InvalidKey: Verify your API key is correct"])
})

test("a judge's provider failure keeps the AiError as its cause", async () => {
  const error = await Effect.runPromise(Effect.flatMap(SemanticJudge, (judge) => judge.evaluate(input)).pipe(
    Effect.provide(failingJudge(new AiError.AuthenticationError({ kind: "InvalidKey" }))), Effect.flip,
  ))
  expect(error.code).toBe("provider")
  expect(AiError.isAiError(error.cause) && error.cause.reason._tag).toBe("AuthenticationError")
})

test("native LLM profiles pair distinct prompts and model Layers with the same rubric", async () => {
  await Effect.runPromise(Effect.gen(function* () {
    const seenA = yield* Ref.make<ReadonlyArray<string>>([])
    const seenB = yield* Ref.make<ReadonlyArray<string>>([])
    const profile = (variant: string, seen: Ref.Ref<ReadonlyArray<string>>) => SemanticLlmLive({
      id: `llm-${variant}`, metadata: { promptVersion: "1", variant },
      prompt: (request) => Prompt.make([{ role: "system", content: `Rubric profile ${variant}` }, { role: "user", content: JSON.stringify(request) }]),
    }).pipe(Layer.provide(model(seen)))
    const a = yield* grade(profile("concise", seenA))
    const b = yield* grade(profile("detailed", seenB))
    expect(a.metrics).toEqual(b.metrics)
    expect((yield* Ref.get(seenA))[0]).toContain("Rubric profile concise")
    expect((yield* Ref.get(seenB))[0]).toContain("Rubric profile detailed")
    expect((yield* Ref.get(seenA))[0]).toContain("09:00")
    expect(a.metadata.variant).toBe("concise")
    expect(a.metadata.backend).toBe("llm-concise")
    expect(Option.getOrThrow(a.usage.inputTokens)).toBe(10)
    expect(Option.getOrThrow(a.usage.outputTokens)).toBe(5)
    expect(Option.isNone(a.usage.costUsd)).toBe(true)
  }))
})

test("the LLM judge asks for its answers as the object semantic_assessment", async () => {
  const formats: Array<unknown> = []
  const judge = SemanticLlmLive({ id: "llm-named", prompt: (request) => Prompt.make([{ role: "user", content: JSON.stringify(request) }]) }).pipe(
    Layer.provide(Layer.effect(LanguageModel.LanguageModel, LanguageModel.make({
      generateText: (request) => Effect.sync(() => formats.push(request.responseFormat.type === "json" ? request.responseFormat.objectName : request.responseFormat.type))
        .pipe(Effect.as([{ type: "text" as const, text: JSON.stringify({ answers }) }, finish])),
      streamText: () => Stream.die("unused"),
    }))),
  )
  await Effect.runPromise(Effect.flatMap(SemanticJudge, (llm) => llm.evaluate(input)).pipe(Effect.provide(judge)))
  expect(formats).toEqual(["semantic_assessment"])
})

test("a semantic assessment is traced: eval.semantic.run under eval.evaluator, the judge's call under it", async () => {
  const jev = spanRecorder()
  await Effect.runPromise(grade(SemanticJevLive({ evaluate: async () => ({ answers }) })).pipe(Effect.withTracer(jev.tracer)))
  expect(jev.named("eval.semantic.run").map(jev.parentOf)).toEqual(["eval.evaluator"])
  expect(jev.named("eval.semantic.jev").map((span) => [jev.parentOf(span), span.attributes.get("gen_ai.request.model")])).toEqual([["eval.semantic.run", "typesafe-ai/jev"]])
  const llm = spanRecorder()
  await Effect.runPromise(Effect.gen(function* () {
    const prompts = yield* Ref.make<ReadonlyArray<string>>([])
    const judge = SemanticLlmLive({ id: "llm-traced", prompt: (request) => Prompt.make([{ role: "user", content: JSON.stringify(request) }]) }).pipe(Layer.provide(model(prompts)))
    return yield* grade(judge)
  }).pipe(Effect.withTracer(llm.tracer)))
  expect(llm.named("eval.semantic.llm").map((span) => [llm.parentOf(span), span.attributes.get("eval.backend")])).toEqual([["eval.semantic.run", "llm-traced"]])
})

test("malformed, mismatched and non-finite answers fail without scores", async () => {
  const invalid = [null, {}, { ...answers, extra: answers.groundedness },
    { ...answers, groundedness: { type: "score", score: 1 } },
    { ...answers, groundedness: { type: "boolean", probability: 1.1 } },
    { ...answers, groundedness: { type: "boolean", probability: NaN } },
    { ...answers, completeness: { type: "score", score: Infinity } },
    { ...answers, completeness: { type: "score", score: -1 } },
    { ...answers, completeness: { type: "score", score: 3 } },
    { ...answers, preference: { type: "choice", choice: "C" } },
  ]
  await Promise.all(invalid.map(async (value) => {
    const failed = await Effect.runPromise(grade(SemanticJevLive({ evaluate: async () => ({ answers: value }) })).pipe(Effect.flip))
    expect(failed.code).toBe("invalid")
  }))
})

test("invalid rubrics fail before invoking transport", async () => {
  const calls: unknown[] = []
  const layer = SemanticJevLive({ evaluate: async () => { calls.push(true); return { answers } } })
  await Promise.all([{}, { q: { type: "boolean" as const, instructions: "" } }, { q: { type: "score" as const, instructions: "Score", criteria: ["Only one"] } }, { q: { type: "choice" as const, instructions: "Choose", criteria: {} } }].map(async (questions) => {
    const failed = await Effect.runPromise(Effect.flatMap(SemanticJudge, (judge) => judge.evaluate({ state: "", questions })).pipe(Effect.provide(layer), Effect.isFailure))
    expect(failed).toBe(true)
  }))
  expect(calls).toEqual([])
})

test("response schema constrains offered choices and fractional score bounds", () => {
  const schema = semanticResponseSchema(input.questions)
  expect(Schema.is(schema)({ answers })).toBe(true)
  expect(Schema.decodeUnknownResult(schema)({ answers: { ...answers, unexpected: answers.groundedness } })._tag).toBe("Failure")
  expect(Schema.is(schema)({ answers: { ...answers, preference: { type: "choice", choice: "C" } } })).toBe(false)
  expect(Schema.is(schema)({ answers: { ...answers, completeness: { type: "score", score: 3 } } })).toBe(false)
})

test("the judge's response schema, exactly: one property per question, probability in 0..1, score within the scale, choice among the offered keys, nothing else", () => {
  const schema = SchemaRepresentation.toJsonSchemaDocument(SchemaRepresentation.toRepresentation(semanticResponseSchema(input.questions).ast), { onExcessProperty: "error" }).schema
  expect(JSON.stringify(schema)).not.toContain("propertyNames")
  const answer = (type: string, properties: object) => ({ type: "object", properties: { type: { type: "string", enum: [type] }, ...properties }, required: ["type", ...Object.keys(properties)], additionalProperties: false })
  expect(schema).toEqual({
    type: "object",
    properties: { answers: {
      type: "object",
      properties: {
        groundedness: answer("boolean", { probability: { type: "number", minimum: 0, maximum: 1 } }),
        completeness: answer("score", { score: { type: "number", minimum: 0, maximum: 2 } }),
        preference: answer("choice", { choice: { type: "string", enum: ["A", "B", "tie"] } }),
      },
      required: ["groundedness", "completeness", "preference"],
      additionalProperties: false,
    } },
    required: ["answers"],
    additionalProperties: false,
  })
})

test("categorical decisions remain usable directly but cannot become preference metrics", async () => {
  const questions = { route: { type: "choice" as const, instructions: "Choose a route", criteria: { search: "Search", answer: "Answer" } } }
  const calls: unknown[] = []
  const layer = SemanticJevLive({ evaluate: async () => { calls.push(true); return { answers: { route: { type: "choice", choice: "search" } } } } })
  const direct = await Effect.runPromise(Effect.flatMap(SemanticJudge, (judge) => judge.evaluate({ state: "", questions })).pipe(Effect.provide(layer)))
  expect(direct.answers.route).toEqual({ type: "choice", choice: "search" })
  const categorical = semanticEvaluator({ id: "route", version: "1", questions, state: () => "" })
  const refused = await Effect.runPromise(grade(layer, categorical).pipe(Effect.flip))
  expect([refused.code, refused.message]).toEqual(["invalid", "Preference metrics require A/B/tie choices; use SemanticJudge directly for categorical decisions"])
  expect(calls).toHaveLength(1)
})

test("provider rejection stays a failed assessment with no implicit fallback", async () => {
  const failed = await Effect.runPromise(grade(SemanticJevLive({ evaluate: () => Promise.reject(new Error("offline")) })).pipe(Effect.flip))
  expect([isUnavailable(failed), reasonOf(Cause.fail(failed))]).toEqual([false, "provider: Jev request failed: offline"])
})

test("a Jev transport failure and undecodable answers keep what failed as the cause", async () => {
  const offline = new Error("offline")
  const rejected = await Effect.runPromise(Effect.flatMap(SemanticJudge, (judge) => judge.evaluate(input)).pipe(
    Effect.provide(SemanticJevLive({ evaluate: () => Promise.reject(offline) })), Effect.flip,
  ))
  expect([rejected.code, rejected.message, rejected.cause]).toEqual(["provider", "Jev request failed: offline", offline])
  const malformed = await Effect.runPromise(validateSemanticAnswers(input, null).pipe(Effect.flip))
  expect(malformed.code).toBe("invalid")
  expect(malformed.message).toStartWith("Judge answers do not decode: ")
  expect(Predicate.isTagged(malformed.cause, "SchemaError")).toBe(true)
})

test("Jev enforces UTF-8 byte limits before transport", async () => {
  const calls: unknown[] = []
  const small = { state: "😀😀😀", questions: { q: { type: "boolean" as const, instructions: "Supported?" } } }
  const layer = SemanticJevLive({ maxInputBytes: JSON.stringify(small).length, evaluate: async () => { calls.push(true); return { answers } } })
  const failed = await Effect.runPromise(Effect.flatMap(SemanticJudge, (judge) => judge.evaluate(small)).pipe(Effect.provide(layer), Effect.isFailure))
  expect(failed).toBe(true)
  expect(calls).toHaveLength(0)
})

test("Jev deadlines abort the SDK request", async () => {
  const aborted: boolean[] = []
  const layer = SemanticJevLive({ timeoutMs: 10, evaluate: (_input, signal) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => { aborted.push(true); reject(new Error("aborted")) }) }) })
  const late = await Effect.runPromise(grade(layer).pipe(Effect.flip))
  expect([late.code, late.message]).toEqual(["timeout", "Jev deadline exceeded"])
  expect(aborted).toEqual([true])
})

test("invalid transport configuration fails acquisition", async () => {
  await Promise.all([{ timeoutMs: 0 }, { timeoutMs: NaN }, { maxInputBytes: 0 }, { maxInputBytes: 1.5 }].map(async (options) => {
    expect(await Effect.runPromise(Effect.flatMap(SemanticJudge, (judge) => judge.evaluate(input)).pipe(Effect.provide(SemanticJevLive({ ...options, evaluate: async () => ({ answers }) })), Effect.isFailure))).toBe(true)
  }))
})

test("custom backends are revalidated before metric conversion", async () => {
  const layer = Layer.succeed(SemanticJudge, {
    id: "custom", evaluate: () => Effect.succeed({ answers: { ...answers, preference: { type: "choice", choice: "missing" } }, usage: unknownEvaluationUsage, metadata: {} }),
  })
  const failed = await Effect.runPromise(grade(layer).pipe(Effect.flip))
  expect(failed.code).toBe("invalid")
})


test("interrupting a judge aborts the pending SDK request", async () => {
  const started = Promise.withResolvers<void>()
  const aborted: boolean[] = []
  const layer = SemanticJevLive({ evaluate: (_input, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => { aborted.push(true); reject(new Error("cancelled")) })
    started.resolve()
  }) })
  await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.flatMap(SemanticJudge, (judge) => judge.evaluate(input)).pipe(Effect.provide(layer), Effect.forkChild)
    yield* Effect.promise(() => started.promise)
    yield* Fiber.interrupt(fiber)
  }))
  expect(aborted).toEqual([true])
})
