# Evaluation domain and adapters

The evaluation packages run typed functions, retrievers and agents without depending on an agent runtime or an observability provider. Applications own their schemas, execution adapters, environment lifecycle, evidence projections, model selection and prices; a run can cap what its trials spend on models ([spend budget](#spend-budget)). Local reports are the source of truth.

The task, trial, grader, transcript, outcome and suite vocabulary follows [Anthropic's evaluation definitions](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents). A runnable is the versioned execution target bound to a task. A calibration evaluates a grader's agreement with labels; comparing application prompts or models is an ordinary suite.

## Package boundaries

```text
packages/
  evals/src/
    domain/          # Schema entities and pure rules
    contracts/       # typed execution and application registration
    ports/           # durable storage and export services
    usecases/        # scoped execution, grading, calibration
    graders/retrieval/
  evals-cli/src/
    adapters/        # atomic filesystem storage
    cli.adapter.ts   # commands and local report operations
    config-loader.adapter.ts
    main.ts          # Node entrypoint
  evals-langfuse/src/ # official SDK export adapter
  evals-langsmith/src/# official SDK export adapter
```

The core has no agent SDK, Docker, browser, database or provider client dependency; of the framework it imports only `@xandreed/core`, for the `ModelSpend` ledger a run shares across its trials. The CLI and exporters are Node 24 packages. An app can use the core runner without the CLI or register its own exporter without changing the domain.

## Entities and their relationships

| Entity | What it records |
| --- | --- |
| Task | Input, separate reference, dataset/version/split/review, grader bindings and provenance |
| Candidate | Configuration and fingerprints of the subject under test |
| Runnable | Identity and version of an execution target |
| Journey | Fixture and ordered actions; action codecs belong to the app |
| Trial | One task/candidate/sample attempt, timestamps, status, output, full evidence, transcript, outcome, grades and settled spend |
| Transcript | Ordered durable events, including intermediate tool work and failures |
| Outcome | State observed through the environment after execution |
| Grader | Versioned code, model or human grading definition and declared metrics |
| GradingContext | Schema-encoded app projection, references, omissions, UTF-8 size and fingerprint |
| Grade | Score or an explicit unavailable/error/pending/skipped result, plus its exact context and usage |
| Suite | Tasks, candidates, repetitions, concurrency, deadlines, purpose and gates |
| Calibration | Grader being evaluated and the suite measuring its agreement |
| EvaluationRun | Trial evidence, gate findings, failures, run provenance and spend |
| ReviewBundle | Explicit labelled approvals bound to fingerprints of captured evidence |

Suite, task, candidate, runnable, grader, projection, calibration and run ids are `EvalId`s: one segment, without "/" or "@". A trial's id joins them as `run/suite/candidate/task/sample` (an `EvalPath`, as are transcript event ids) and a grader key is `<id>@<version>`, so two trials never share a trial file and a key always splits back into its grader and version. A run id that is not an `EvalId` fails the run as `invalid`.

Inputs and references travel on different paths. `RunnableExecution.execute` receives the task input, candidate and environment; it reads the trial-scoped `TrialRecorder` port and its account in the run's `ModelSpend` ledger. It never receives the reference or task declaration. The app projection receives the captured trial and reference afterwards. This prevents the harness from leaking labels; an app must also keep them out of its fixtures and closures.

## Eval ports and app layers

The eval package defines `RunnableExecution<I,O,E,W>` and `EvaluationEnvironment<I,W>`
contracts. Each application specializes them as concrete `Context.Service` ports, implemented
with Layers. Input, output, evidence and live world types are explicit. Factory helpers
`runnableExecutionPort` and `evaluationEnvironmentPort` create typed services for generic
suite declarations; apps may declare named service classes directly.

`defineRunnable` binds the specific execution Layer to its compatible environment Layers and
input/output/evidence schemas. TypeScript rejects mismatched input or world types. Each
runnable registration owns its allowed named environments. The binding implements
`TrialExecution`, the portable runtime port: its input and captured results use `Schema.Json`,
the recursive JSON value union. The adapter decodes input before opening the environment,
then encodes output and evidence with their declared schemas and normalizes portable JSON
using the persistence serialization rules. Absent diagnostic fields are omitted; serialized
model requests remain exact strings. No live world or environment cast
crosses into the shared harness. A task input can be a discriminated union, such as separate
information-search and image-search requests.

`EvaluationServicesLive(app)` selects a bound registration and builds fresh services within
the trial scope. Use cases request these through `EvaluationServices` and call the resolved
ports; they construct no Layers. Every trial has independent resources and a recorder.
Grading constructs only `EvidenceProjector` and `GraderAssessment`, so it acquires no
execution/environment services. Optional exporters implement `EvaluationExport`.

The CLI provides the resolver and local store. Programmatic consumers provide both
`EvaluationServicesLive(app)` and an `EvaluationRunStore` implementation to `runEvaluation`
or `gradeEvaluation`. A store implements `writeTrial`, `appendTranscript` and `writeRun`;
one that keeps only whole trials can ignore appends, since the settled trial carries every
event.

## Typed runnable boundary

`defineGraderCalibration` builds a native calibration around an existing `GraderRegistration`.
The app supplies a concrete input codec, controlled cases and `CalibrationReference` labels;
the result is an `Effect` that fails with `invalid` when a case's input does not encode.
The registered grader runs as the subject and captures `CalibrationObservation` plus its exact
grading context. A separate agreement projection/grade checks status and metrics, including
expected unavailable results, false passes and false failures. Labels never enter the subject.
Regrading saved observations makes no subject calls; testing a revised target grader requires
executing the controlled calibration again. Candidate fingerprints include the target grader.

`parseEvaluationApp` decodes an app before every run, grading and `validate`, and
`loadEvaluationApp` passes a configuration's default export through it. It checks the shape
first (definitions as their schemas' types, so a gate without a minimum or maximum is refused
there; layers are Layers and commands functions), then the cross-references
(`evaluationAppViolations`): unique ids, suites with tasks and candidates, graded tasks,
duplicate grader scopes, dataset families split across any suites or calibrations, registered
runnables, environments, graders and projections, and gates bound to a task and to a metric
of their grader. A refusal is `invalid` and lists every `AppViolation` (`{ rule, path,
message }`, `rule` being `shape` or the broken cross-reference) in `violations`; its message
names the first five. Gate coverage requires exactly one scored metric per bound scope;
duplicate grades cannot substitute for a missing scope.

```ts
const TextRunnable = runnableExecutionPort<
  string, string, { readonly length: number }, { readonly prefix: string }
>("text-function")
const TextEnvironment = evaluationEnvironmentPort<
  string, { readonly prefix: string }
>("text-function")

const registration = defineRunnable({
  definition: { id: EvalId.make("text-function"), version: "1", description: "Text function", fingerprints: {} },
  input: Schema.String,
  output: Schema.String,
  evidence: Schema.Struct({ length: Schema.Number }),
  runnable: TextRunnable,
  environment: TextEnvironment,
  layer: Layer.succeed(TextRunnable, {
    execute: (input, candidate, world) => Effect.succeed({
      output: world.prefix + input, evidence: { length: input.length }
    })
  }),
  environments: [{ id: "memory", layer: Layer.succeed(TextEnvironment, {
    open: () => Effect.succeed({ prefix: "hello " }),
    inspect: (world) => Effect.succeed({ state: world, references: [] })
  }) }]
})
```

`EvaluationEnvironment.open` acquires a fresh scoped world. `inspect` observes its resulting state. Acquire resources with `Effect.acquireRelease`; the scope closes after success, failure or timeout. A function evaluation may use a small in-process world; a stateful agent may inspect database records or filesystem changes. Docker is one possible app-owned environment.

`TrialRecorder.record` persists each transcript event during execution: the runner appends it to the store (`EvaluationRunStore.appendTranscript`), so each event costs one write of its own size. If a target fails, the earlier events remain. The trial itself is written when it starts, once it settles (with its whole transcript) and after each grade: the runner persists the terminal execution before grading and each completed grade independently. A grading failure does not erase the target's evidence. A failed trial, grade or assessment records its reason as text: `code: message` for a coded error, `interrupted`, or a defect's message, never a stack trace or the local paths in one, so reports and exports can be shared. A trial that times out or is cancelled still has its world inspected, within the inspection's own deadline, so its outcome is kept.

## Evidence projection

Each grader binding chooses versioned `EvidenceProjection` metadata and a scope. The app implements the `EvidenceProjector` port; its `project(trial, task, scope)` returns a `GradingContext`. The app selects facts, conversation turns, tool results or outcome fields relevant to that criterion. Avoid sending every model request and every tool schema to a judge.

`gradingContext` encodes the selected schema, measures UTF-8 JSON bytes, adds the reserved rubric/response allowance and rejects over-budget required context as unavailable. It never truncates automatically. The app records optional omissions explicitly and keeps full evidence in the trial. The fingerprint covers the projection identity/version, input and budget. A judge cache also needs grader, rubric, schema, model and settings identity; the context fingerprint alone is insufficient.

## Graders and evaluators

`Grader` and `Grade` are the one assessment model: a grader is its definition and a `GraderAssessment` Layer. An `Evaluator` (a judging primitive such as `semanticEvaluator`, or an app's own over a model) grades behind one: `graderFromEvaluator({ definition, input, evaluator, timeoutMs }, services)` decodes the grading context's input with `input` (the codec the projection encoded it with), runs the evaluator with `services` within `timeoutMs` (90 s), keeps the grader's metrics and turns an `AssessmentError` into the `EvaluationError` of the same code, message and cause. A context that does not decode is an `invalid` grade; an evaluator that does not declare one of the grader's metrics fails the grader's Layer as `invalid`. The runner grades, gates, regrades (`gradeEvaluation`) and calibrates it like any other grader; this is the only way an evaluator runs.

Shared semantic rubrics (`semanticEvaluator`) run over the `SemanticJudge` service, backed either by a native `LanguageModel` (`SemanticLlmLive`) or by an optional Vercel AI Gateway JEV transport (`SemanticJevLive`), and are calibrated before gating a suite with `defineGraderCalibration` (see [Evals: calibrations and journeys](composable-evaluations.md)):

```ts
import { Layer, Schema } from "effect"
import type { LanguageModel } from "effect/ai"
import { Prompt } from "effect/ai"
import {
  defineGraderCalibration, EvalId, graderFromEvaluator,
  semanticEvaluator, SemanticJevLive, SemanticLlmLive,
} from "@xandreed/evals"
import type { AssessmentError, SemanticInput, SemanticJudge } from "@xandreed/evals"

const Answer = Schema.Struct({ answer: Schema.String, evidence: Schema.String })
const rubric = semanticEvaluator({
  id: "grounded",
  version: "1",
  questions: { groundedness: { type: "boolean", instructions: "Is every claim supported by evidence?" } },
  state: (input: typeof Answer.Type) => JSON.stringify(input),
})

const makeJudgeGrader = (id: string, judge: Layer.Layer<SemanticJudge, AssessmentError>) =>
  graderFromEvaluator({
    definition: { id: EvalId.make(id), version: "1", kind: "model", metrics: ["groundedness"], fingerprints: { rubric: "1" } },
    input: Answer,
    evaluator: rubric,
  }, judge)

// Native Effect AI judge (`SemanticLlmLive`) or Gateway JEV transport (`SemanticJevLive`), calibrated against reviewed labels:
export const calibratedLlmJudge = (model: Layer.Layer<LanguageModel.LanguageModel>) => {
  const llmJudge = SemanticLlmLive({
    id: "llm",
    prompt: (input: SemanticInput) => Prompt.make([{ role: "user", content: JSON.stringify(input) }]),
  }).pipe(Layer.provide(model))
  return defineGraderCalibration({
    id: "grounded-calibration",
    version: "1",
    description: "Calibrates the groundedness judge on controlled supported and unsupported answers",
    input: Answer,
    grader: makeJudgeGrader("grounded-llm", llmJudge),
    cases: [],
  })
}
void SemanticJevLive
```

For multi-step action completeness, `assessCompleteness(evidence, actions)` separates model labelling from arithmetic: a model labels each `RequiredAction` in `CompletenessEvidence` with an `ActionAssessment` (`"matched" | "partial" | "missing"` plus tool and evidence attributions), and `assessCompleteness` verifies every required action is judged once with valid attributions (failing empty required lists as `unavailable`) before computing the `[0, 1]` `completeness` score (`1` matched, `0.5` partial, `0` missing).

For comparing candidates across repetitions and scenario families, `decisionTrialOf(trial, { passed, quality? })` projects settled trials into `DecisionTrial` rows. It marks errored, cancelled or budget-skipped trials as `"infrastructure"` so unmeasured trials never count as regressions or pull latency percentiles toward zero.

`compareDecisionTrials(rows, baseline)` pairs a suite, case and repetition only when each side has exactly one such row. A missing or ambiguous key adds the larger of the two row counts to `missingPairs` and contributes no delta. When several suites are present, regressions use `suite/task` to distinguish repeated task names. Handwritten rows for a single collection of cases can omit `suiteId`. Quality, latency and cost deltas include 1,000-draw group-bootstrap 95% intervals over `task.family` (`DecisionDelta`). The comparison also reports `costPerSuccess`. For discrete choices, `selectionMetrics(rows)` reports coverage, accepted error rate and multi-class Brier error over `SelectionObservation` values.

## Local CLI

```sh
efferent-eval list --config eval.config.ts
efferent-eval validate --config eval.config.ts
efferent-eval run function-contract --config eval.config.ts --split validation --directory .eval-results/run-1
efferent-eval calibrate grader-agreement --config eval.config.ts --repetitions 2
efferent-eval inspect --report .eval-results/run-1/report.json
efferent-eval compare --baseline baseline.json --candidate-report candidate.json
efferent-eval run function-contract --config eval.config.ts --execute-only --directory .eval-results/capture
efferent-eval grade --config eval.config.ts --from .eval-results/capture/execution.json --directory .eval-results/grades-1
efferent-eval review --config eval.config.ts --report report.json --directory .eval-results/review
```

`run` defaults to the validation split; `calibrate` defaults to calibration. Use `--split all` when a declared suite intentionally crosses both. Flags take `--flag value` or `--flag=value`. The list flags `--task`, `--candidate`, `--grader` and `--exporter` repeat or take a comma list, and every occurrence counts: `--task a --task b,c` selects `a`, `b` and `c`, each once, in the order first given. Any other flag takes one value: one given twice with different values (`--split validation --split calibration`) is a usage error (`invalid`), never its first value; an app's own command reads its arguments as given. Without `--directory`, results go to `.eval-results/runs/<id>`, named after the run or grading revision they hold. `--repetitions`, `--concurrency` and `--timeout-ms` take positive integers and `--budget-usd` a positive number; anything else is a usage error (`invalid`), never a silent default. A report or review file that does not exist fails as `missing`; one that does not decode, as `invalid`; any other file failure, as `persistence`. Each such error says what failed (`Cannot read <path>: EISDIR: …`) and keeps the underlying error as its `cause`.

`inspect` and `compare` work without loading app configuration. `list`, `validate` and `estimate` require declarations only; resource acquisition belongs to environment/runnable execution. An async default configuration factory can inspect command arguments without acquiring execution resources. Apps register extensions for domain-specific cost estimation or plan selection.

A normal run grades trials as they settle and saves the ungraded execution in `execution.json` before writing the graded report. `--execute-only` skips grading entirely. `grade --from execution.json` projects and grades saved work with the registered graders, creates new run and trial identities, records source execution provenance and writes a separate `report.json` without opening an execution environment. Use `--grader id` or `--grader id@version` for a subset and a fresh directory for each revision. Each requested grader must be bound to at least one captured task with a trial the budget did not skip. The command checks all selections against the current configuration before writing any revised trial.

Required projection context has a deadline as well as a byte budget. Gate means and pass rates summarize measured trials. Incomplete coverage fails a gate even when the measured trials all passed. A gate finding records its suite, thresholds and reference review requirement. `compare` flags gate policy changes separately from differences in task data, dataset, family, split or reference review status. Reviews start unapproved. `review --import review.json` requires unchanged evidence fingerprints and named approvals with rationales, and writes approved records separately. Applying labels to an app's dataset remains an app-owned, versioned operation.

A run writes `report.json` and individual trial files under `trials/`. Writes use a temporary file followed by atomic rename; a failed write removes its temporary file. Run files, individual trial files and transcript event lines are encoded through bounded JSON text buffers, and JSON files are parsed through bounded UTF-8 chunks. A run or individual trial may therefore exceed the runtime's maximum string length without requiring its complete JSON text in memory. The on-disk JSON bytes, schemas and native serialization behavior are unchanged. Decoded scalar strings (and numeric tokens) must still fit the runtime's string limit, and the complete decoded object graph must fit memory; this is not a constant-memory evaluation runner. While a trial runs, its transcript events are appended to `trials/<id>.events.jsonl`, one JSON line each (mode 0600); the file is removed once the settled trial is written, so one left behind belongs to a trial whose process died, and holds the events it recorded. A logical event append finishes before ordinary interruption; an encoding or IO failure restores the preceding prefix. A process kill may still leave a partial final line as crash evidence. Blocking gate failure exits with status 2; missing measurements remain unavailable. Ctrl-C or SIGTERM interrupts the command: running trials settle as `cancelled`, their scoped worlds close, and the command exits with status 130 (a second signal ends it at once). `runCliMain` runs a command this way for an app's own entrypoint.

## Spend budget

`efferent-eval run` and `calibrate` take `--budget-usd <amount>` (programmatically,
`EvaluationSelection.spendBudget`): the most the run's trials may spend together on model
sends, in the currency of the prices their ledgers reserve at. A run opens one `ModelSpend`
ledger (`@xandreed/core`) for its trials, and every runnable reads its trial's account in
it from its context (`yield* ModelSpend`). Whatever sends a model call reserves the call's worst
case in it before the call goes out, and settles the hold at what the call cost, or releases it.
`openAiCompatibleModel`, `anthropicModel` and `openAiCompatibleEmbedder` on
`@xandreed/sdk/node` automatically reserve and settle against the `ModelSpend`
service in context (ADRs 0026 and 0032); a runnable that calls a foreign SDK
directly reserves and settles its own holds.
Every reservation's total cap is the budget, or the lower cap the request names, and
concurrent trials share it.

Once a send is refused under that cap, or what the trials settled reaches the budget, the run
starts no more trials. Finished trials keep their results. A trial whose send the budget
refused, and every trial not started, is recorded as `skipped` with a reason that starts with
`budget:`: never in `failures`, never graded, never a zero. A gate over skipped trials is not
measured, so it does not pass. A send settles at its observed cost, so the last sends before
the run stopped may settle above what they held, and `settled` pass the budget by that much.

The report records each trial's settled spend (`Trial.spend`, `{ settled }`) once it reserved
anything, and the run's (`EvaluationRun.spend`, `{ budget, settled }`, `budget` `null` when the
run had none) when it had a budget or any trial reserved: a run that metered nothing records no
spend, not a zero. The run's summary prints `spend` and the count of `skipped` trials.

## Export

```sh
efferent-eval export --config eval.config.ts --report report.json --exporter langfuse,langsmith
efferent-eval run function-contract --config eval.config.ts --exporter langsmith
```

Register `langfuseExporter(options)` or `langsmithExporter(options)` in the app's `exporters`. Clients are constructed only when exporting. Stable remote IDs map back to local trial IDs and metric identities. Both adapters use the provider's official SDK. Langfuse receives traces and numeric scores; LangSmith receives project runs and feedback. Both send the scores `exportableScores` lists from the encoded run: each `boolean`, `probability` and `score` metric of a scored grade (a boolean as 0 or 1; a `preference` stays local), keyed `<grader>@<version>/<scope>/<metric>`, with the `seed` (`<trial>/<grader>/<version>/<scope>/<metric>`) each exporter derives the score's remote ID from; an exporter of your own can send the same list. A receipt's `at` is read from Effect's `Clock`. Full encoded trial metadata retains unavailable grades, context, usage and provenance; everything sent is the report's encoded form, so an absent value is `null`. Exporting a report to LangSmith again updates the runs and feedback the first export created.

Export after a run is best-effort and produces separate receipts/errors after the local report is durable. A failed export is a `provider` error whose message carries the service's reason (`LangSmith export: Failed to create project. Received status [401]…`) and whose `cause` is the client's error; a receipt keeps the message only. An export is bounded: each request has its own 30 s limit, and the exporter's `timeoutMs` option (default 300 000) caps the whole export, past which it fails as `provider`. An interrupted export returns at once; Langfuse aborts its requests in flight. The explicit export command can retry a saved report. Live application telemetry is a separate concern and is not reconfigured by evaluation export.

## Traces

A host that runs the use cases under a tracer (`Effect.withTracer`, or its telemetry layer) sees one span per unit of work:

```text
eval.calibrate         calibrateGrader: eval.calibration.id, eval.run.id
└─ eval.run            runEvaluation: eval.run.id
   ├─ eval.trial       one trial: eval.run.id, eval.trial.id, eval.suite.id, eval.task.id, eval.candidate.id, eval.sample
   │  └─ (the runnable's own spans; a calibration's eval.calibration.execute)
   └─ eval.grade       gradeTrial, one trial's grades, as the trial ends: the trial's ids
      └─ (the projection's and graders' spans: eval.calibration.project, eval.retrieval.assess, eval.evaluator)
eval.regrade           gradeEvaluation, on its own over saved work: eval.run.id
└─ eval.grade          one trial's grades: the trial's ids
```

Logs written under `eval.trial` and `eval.grade` carry the same ids as annotations, under the same keys. An evaluator behind a grader opens `eval.evaluator` under its grade, `eval.semantic.run` for `semanticEvaluator`, the judges' `eval.semantic.llm` and `eval.semantic.jev`. Each exporter's `exportRun` is one `eval.export` span carrying `eval.exporter` and `eval.run.id`.

The command line traces through the app. An app's `observability` layer (a `Layer.Layer<never>`, such as one built over the kernel's OTLP export, `otlpTelemetryFromEnv` from `@xandreed/sdk/node`) is provided around each command that loads the app, and that command is one `eval.cli` span carrying `eval.command`, over the spans above and the exports' `eval.export`. The layer closes with the command, so its spans are flushed when the command ends and when Ctrl-C or SIGTERM interrupts it. It has no error type: observability never fails an eval. `inspect`, `compare` and `help` load no app and open no span.

## Retrieval grading

`rankingMetrics` provides hit rate, precision, recall, MRR, nDCG, anchor nDCG and unjudged and duplicate counts. Unknown relevance makes judged precision and full nDCG unavailable. Anchor nDCG measures against the known positive anchors. Repeated ids retain their ranks and receive no extra credit. An app can supply `observedGrades` to lower credit for hits it recognizes as aliases. Supply one grade per retrieved item before the top-`k` cutoff. Labels and grades must be finite and nonnegative. Grades cannot exceed the corresponding label, or zero for an unjudged item. Invalid grades, lengths or cutoffs leave all scores unavailable.

`semanticRetrievalGraders(judge, { rubric })` provides contextual precision over ranked passages, contextual recall over expected claims and contextual relevancy over statements. Apps project documents, sentence units and claims, bind their judge model and cost guard, and preserve the verdicts. The judge is given the units to rule on (`retrievalItems`: the documents, the claims as `claim:<n>` or the statements as `<document>/statement:<n>`, each with its text) and returns one verdict per id; missing or duplicate verdict IDs fail validation. `rubric` holds each measure's judge prompt (or its template): its fingerprint becomes the grader's `rubric` fingerprint, so reports graded under different prompts do not compare as alike. Empty required units are unavailable. The definitions are informed by DeepEval's [precision](https://deepeval.com/docs/metrics-contextual-precision), [recall](https://deepeval.com/docs/metrics-contextual-recall) and [relevancy](https://deepeval.com/docs/metrics-contextual-relevancy) metrics; no Python runtime is required. Answer faithfulness and answer relevance are separate answer graders.

## Historical reports

The root entrypoint exposes the typed evaluation domain. The previous calibration/journey
execution APIs and the `legacy` entrypoint have been removed. Historical evidence stays
unchanged; migrate declarations to tasks and use `grade` with a new directory for each
grading revision.

Reports written since 0.14.0 stay readable: `packages/evals/fixtures/run-<version>.json`
holds the execution and the report a release wrote, recorded once per release by
`bun scripts/record-run-fixture.ts`, and `packages/evals/src/run-compat.test.ts` decodes
every one with the current schemas.

## Migration

The previous calibration/journey execution APIs and `rescore` / `rejudge` command aliases
are removed. The public package exports the native domain and its pure grading helpers;
`./stats` remains a separate entrypoint. There is no historical report importer. Existing
historical artifacts can remain on disk while new runs use the native schema.

## The agent's parts and captured context

An application composes its agent (the kernel's layers: its memory, its tools and skills)
independently of its `EvaluationApp` registry. Memory builds each request's context from the
session's journal; skills change the tools a step offers. An app model adapter captures the
serialized request after those steps and any provider-specific transformations, then the
runnable copies capture into the portable execution. Final database state is useful as an
independent outcome but cannot reproduce what an earlier model call saw.

A projection reads saved capture, not current memory or live storage. Another app supplies
its own environment, runnable, evidence codecs and projections while reusing this domain,
CLI, retrieval graders and optional export adapters. To test a changed memory, execute
again. To test a changed rubric or projection, grade the same saved execution again.
