import { Cause, Clock, Effect, Exit, Option, Ref, Schema, Semaphore } from "effect"
import { selectGrading, suitesRun } from "./grade-selection.usecase.functions.js"
import { ModelSpend } from "@xandreed/core"
import { isUnavailable, reasonOf } from "../domain/identity.entity.functions.js"
import type {
  EvaluationApp,
  EvaluationSelection,
  GradingSelection
} from "../contracts/evaluation-app.contract.js"
import { parseEvaluationApp } from "../contracts/evaluation-app.contract.functions.js"
import { EvaluationError, EvalId, EvalPath } from "../domain/identity.entity.js"
import type { Trial } from "../domain/trial.entity.js"
import type { Grade } from "../domain/grader.entity.js"
import type { Suite } from "../domain/suite.entity.js"
import type { Task } from "../domain/task.entity.js"
import type { Candidate } from "../domain/candidate.entity.js"
import type { EvaluationRun } from "../domain/evaluation-run.entity.js"
import { runGates } from "../domain/evaluation-run.entity.functions.js"
import { EvaluationRunStore } from "../ports/evaluation-store.port.js"
import { EvaluationServices } from "../ports/evaluation-services.port.js"
import type { RunSpendLedger, TrialSpendAccount } from "../ports/evaluation-services.port.js"
import { runSpendOf } from "../domain/spend.entity.functions.js"
import { TrialExecution } from "../ports/trial-execution.port.js"
import { EvidenceProjector } from "../ports/evidence-projector.port.js"
import { GraderAssessment } from "../ports/grader-assessment.port.js"
import { trialRecorder } from "./trial-recorder.usecase.functions.js"
import { unknownEvaluationUsage } from "../assessment.usecase.functions.js"
import { validateMetrics } from "../assessment.entity.functions.js"
import { fingerprint } from "../domain/grading-context.entity.functions.js"

/** A trial's span attributes, which logs written under its span carry as annotations. */
const trialAttributes = (trial: Pick<Trial, "id" | "runId" | "suiteId" | "task" | "candidate" | "sample">) => ({
  "eval.run.id": trial.runId,
  "eval.trial.id": trial.id,
  "eval.suite.id": trial.suiteId,
  "eval.task.id": trial.task.id,
  "eval.candidate.id": trial.candidate.id,
  "eval.sample": trial.sample
})

/**
 * Sets `attributes` on the span `Effect.fn` opened and annotates the logs
 * under it with them. A pipeable gets the call's arguments; it takes them as
 * a rest (`...[, trial]`), so the function keeps its optional parameters.
 */
const annotated =
  (attributes: Record<string, unknown>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.annotateCurrentSpan(attributes).pipe(
      Effect.andThen(effect),
      Effect.annotateLogs(attributes)
    )

/** A trial's id, `run/suite/candidate/task/sample`. */
const trialPath = (runId: EvalId, suite: EvalId, candidate: EvalId, task: EvalId, sample: number) =>
  EvalPath.make(`${runId}/${suite}/${candidate}/${task}/${sample}`)

/** @public */
export const gradeTrial = Effect.fn("eval.grade")(
  function* (
    app: EvaluationApp,
    trial: Trial,
    onSettled: (trial: Trial) => Effect.Effect<void> = () => Effect.void,
    timeoutMs = 60_000
  ) {
    const store = yield* EvaluationRunStore
    const services = yield* EvaluationServices
    return yield* Effect.reduce(
      trial.task.graders,
      () => trial,
      (current, binding) =>
        Effect.gen(function* () {
          const startedAt = yield* Clock.currentTimeMillis
          const grader = app.graders.find(
            (entry) =>
              `${entry.definition.id}@${entry.definition.version}` ===
              binding.grader
          )
          const projection = app.projections.find(
            (entry) => entry.definition.id === binding.projection
          )
          if (!grader || !projection)
            return yield* Effect.fail(
              new EvaluationError({
                code: "invalid",
                message: `Missing grader or projection for ${binding.grader}`
              })
            )
          const context = yield* Effect.scoped(
            Effect.gen(function* () {
              const context = yield* services.projection(binding.projection)
              return yield* EvidenceProjector.use((port) =>
                port.project(current, current.task, binding.scope)
              ).pipe(Effect.provide(context))
            })
          ).pipe(
            Effect.timeoutOrElse({
              duration: timeoutMs,
              orElse: () =>
                Effect.fail(
                  new EvaluationError({
                    code: "timeout",
                    message: "Projection deadline exceeded"
                  })
                )
            }),
            Effect.exit
          )
          const assessed = Exit.isSuccess(context)
            ? yield* Effect.scoped(
                Effect.gen(function* () {
                  const contextServices = yield* services.grading(
                    binding.grader
                  )
                  return yield* GraderAssessment.use((port) =>
                    port.assess(context.value, current.candidate)
                  ).pipe(Effect.provide(contextServices))
                })
              ).pipe(
                Effect.tap((grade) =>
                  grade.status === "scored"
                    ? validateMetrics(
                        grade.metrics,
                        grader.definition.metrics
                      ).pipe(
                        Effect.mapError(
                          (error) =>
                            new EvaluationError({
                              code: "invalid",
                              message: error.message,
                              cause: error
                            })
                        )
                      )
                    : Effect.void
                ),
                Effect.timeoutOrElse({
                  duration: timeoutMs,
                  orElse: () =>
                    Effect.fail(
                      new EvaluationError({
                        code: "timeout",
                        message: "Grader deadline exceeded"
                      })
                    )
                }),
                Effect.exit
              )
            : Exit.failCause(context.cause)
          if (
            Exit.isFailure(assessed) &&
            Cause.hasInterruptsOnly(assessed.cause)
          )
            return yield* Effect.failCause(assessed.cause)
          const grade: Grade = Exit.isSuccess(assessed)
            ? {
                ...assessed.value,
                grader: grader.definition.id,
                version: grader.definition.version,
                scope: binding.scope,
                context: Exit.isSuccess(context)
                  ? Option.some(context.value)
                  : Option.none(),
                startedAt,
                endedAt: yield* Clock.currentTimeMillis
              }
            : {
                grader: grader.definition.id,
                version: grader.definition.version,
                scope: binding.scope,
                status: Cause.findErrorOption(assessed.cause).pipe(
                  Option.exists(isUnavailable)
                )
                  ? "unavailable"
                  : "error",
                metrics: [],
                reason: reasonOf(assessed.cause),
                context: Exit.isSuccess(context)
                  ? Option.some(context.value)
                  : Option.none(),
                usage: unknownEvaluationUsage,
                startedAt,
                endedAt: yield* Clock.currentTimeMillis,
                metadata: {}
              }
          const settled = { ...current, grades: [...current.grades, grade] }
          yield* Effect.uninterruptible(
            store.writeTrial(settled).pipe(Effect.andThen(onSettled(settled)))
          )
          return settled
        })
    )
  },
  (effect, ...[, trial]) => annotated(trialAttributes(trial))(effect)
)

/** A run id becomes the first segment of every trial id, so it must be an `EvalId`. */
const decodeRunId = (runId: string) =>
  Schema.decodeUnknownEffect(EvalId)(runId).pipe(
    Effect.mapError(
      (error) =>
        new EvaluationError({
          code: "invalid",
          message: `Run id ${JSON.stringify(runId)}: ${error.message}`,
          cause: error
        })
    )
  )

const runTrial = Effect.fn("eval.trial")(
  function* (
    app: EvaluationApp,
    runId: EvalId,
    suite: Suite,
    task: Task,
    candidate: Candidate,
    sample: number,
    selection: EvaluationSelection,
    spend: TrialSpendAccount
  ) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const store = yield* EvaluationRunStore
        const startedAt = yield* Clock.currentTimeMillis
        const initial: Trial = {
          version: 1,
          id: trialPath(runId, suite.id, candidate.id, task.id, sample),
          runId,
          suiteId: suite.id,
          task,
          candidate,
          sample,
          status: "running",
          startedAt,
          endedAt: startedAt,
          output: Option.none(),
          evidence: Option.none(),
          outcome: Option.none(),
          transcript: [],
          reason: "",
          grades: []
        }
        const outcome = yield* Ref.make(initial.outcome)
        const { recorder, finish } = yield* trialRecorder(initial.id, store)
        yield* store.writeTrial(initial)
        const runnable = app.runnables.find(
          (entry) => entry.definition.id === task.runnable
        )
        const environment = runnable?.environments.find(
          (entry) =>
            entry.id ===
            (selection.environment ?? app.environmentFor[task.runnable])
        )
        const services = yield* EvaluationServices
        const execution = yield* restore(
          Effect.scoped(
            Effect.gen(function* () {
              if (!runnable || !environment)
                return yield* Effect.fail(
                  new EvaluationError({
                    code: "invalid",
                    message: `No runnable/environment for ${task.runnable}`
                  })
                )
              const context = yield* services.execution(
                task.runnable,
                environment.id,
                recorder
              )
              return yield* Effect.gen(function* () {
                const runner = yield* TrialExecution
                return yield* runner.execute(task.input, candidate, {
                  timeoutMs: suite.timeoutMs,
                  record: (observed) => Ref.set(outcome, Option.some(observed))
                }).pipe(Effect.provideService(ModelSpend, spend.ledger))
              }).pipe(Effect.provide(context))
            })
          ).pipe(
            Effect.timeoutOrElse({
              duration: suite.timeoutMs,
              orElse: () =>
                Effect.fail(
                  new EvaluationError({
                    code: "timeout",
                    message: "Trial deadline exceeded"
                  })
                )
            })
          )
        ).pipe(Effect.exit)
        const transcript = yield* finish
        // A failure after a send the run's budget refused is the budget's, not the candidate's.
        const refusal = Exit.isFailure(execution) && !Cause.hasInterruptsOnly(execution.cause)
          ? yield* spend.refusal
          : Option.none<string>()
        const spent = yield* spend.spend
        const completed: Trial = {
          ...initial,
          outcome: yield* Ref.get(outcome),
          transcript,
          endedAt: yield* Clock.currentTimeMillis,
          status: Exit.isSuccess(execution)
            ? "completed"
            : Cause.hasInterruptsOnly(execution.cause)
              ? "cancelled"
              : Option.isSome(refusal)
                ? "skipped"
                : "error",
          output: Exit.isSuccess(execution)
            ? Option.some(execution.value.output)
            : Option.none(),
          evidence: Exit.isSuccess(execution)
            ? Option.some(execution.value.evidence)
            : Option.none(),
          reason: Exit.isSuccess(execution)
            ? ""
            : Option.match(refusal, {
                onNone: () => reasonOf(execution.cause),
                onSome: (message) => `budget: ${message}`
              }),
          ...Option.match(spent, { onNone: () => ({}), onSome: (value) => ({ spend: value }) })
        }
        yield* store.writeTrial(completed)
        return completed
      })
    )
  },
  (effect, ...[, runId, suite, task, candidate, sample]) =>
    annotated(trialAttributes({ id: trialPath(runId, suite.id, candidate.id, task.id, sample), runId, suiteId: suite.id, task, candidate, sample }))(effect)
)

/** A trial the run does not start, its spend budget reached: stored as `skipped`, with nothing captured. */
const notRunTrial = Effect.fnUntraced(function* (
  runId: EvalId,
  suite: Suite,
  task: Task,
  candidate: Candidate,
  sample: number,
  stopped: string
) {
  const store = yield* EvaluationRunStore
  const at = yield* Clock.currentTimeMillis
  const trial: Trial = {
    version: 1,
    id: trialPath(runId, suite.id, candidate.id, task.id, sample),
    runId,
    suiteId: suite.id,
    task,
    candidate,
    sample,
    status: "skipped",
    startedAt: at,
    endedAt: at,
    output: Option.none(),
    evidence: Option.none(),
    outcome: Option.none(),
    transcript: [],
    reason: `budget: not run: ${stopped}`,
    grades: []
  }
  yield* store.writeTrial(trial)
  return trial
})

/** Runs a trial while the run may spend; once its budget stops it, records the trial as not run. */
const scheduledTrial = (
  app: EvaluationApp,
  runId: EvalId,
  suite: Suite,
  task: Task,
  candidate: Candidate,
  sample: number,
  selection: EvaluationSelection,
  spend: RunSpendLedger
) =>
  Effect.flatMap(spend.stopped, (stopped) =>
    Option.match(stopped, {
      onNone: () =>
        Effect.flatMap(spend.trial, (account) =>
          runTrial(app, runId, suite, task, candidate, sample, selection, account)
        ),
      onSome: (reason) => notRunTrial(runId, suite, task, candidate, sample, reason)
    })
  )

/** How long a grader may take on a trial of a suite: the suite's own deadline as the app declares it, as a regrade reads it. */
const gradingTimeout = (app: EvaluationApp, suite: Suite) =>
  app.suites.concat(app.calibrations.map((entry) => entry.suite)).find((entry) => entry.id === suite.id)?.timeoutMs ?? suite.timeoutMs

/** What a run reports as failed: trials that did not complete, but those its budget skipped. */
const unfinished = (trial: Trial) => trial.status !== "completed" && trial.status !== "skipped"

/**
 * Identifies captured execution independently of grader revisions and their reports.
 *
 * @public
 */
export const executionFingerprint = (run: EvaluationRun) =>
  fingerprint({
    application: run.application,
    trials: run.trials.map(
      ({
        suiteId,
        task,
        candidate,
        sample,
        status,
        output,
        evidence,
        outcome,
        transcript
      }) => ({
        suiteId,
        input: task.input,
        reference: task.reference,
        task: task.id,
        dataset: task.datasetVersion,
        candidate,
        sample,
        status,
        output,
        evidence,
        outcome,
        transcript
      })
    )
  })

/**
 * The graded run of an executed one: its graded trials, the fingerprints that name the grading and the execution it
 * graded, the gates of the suites it ran (`matches` picks the graders a regrade selected), and its failures. Written
 * to the store, and returned. `runEvaluation` and `gradeEvaluation` both end here.
 */
const gradedRunOf = Effect.fnUntraced(function* (
  app: EvaluationApp,
  source: EvaluationRun,
  id: EvalId,
  suites: ReadonlyArray<Suite>,
  matches: (grader: string) => boolean,
  trials: ReadonlyArray<Trial>,
  startedAt: number
) {
  const run: EvaluationRun = {
    ...source,
    id,
    phase: "graded",
    startedAt,
    endedAt: yield* Clock.currentTimeMillis,
    trials,
    fingerprints: {
      ...source.fingerprints,
      gradingConfiguration: fingerprint({
        graders: app.graders.map((grader) => grader.definition),
        projections: app.projections.map(({ definition }) => definition)
      }),
      sourceRun: source.id,
      sourceExecution:
        source.fingerprints.sourceExecution ?? executionFingerprint(source)
    },
    gates: runGates(
      suites.map((suite) => ({
        ...suite,
        gates: suite.gates.filter((gate) => matches(gate.grader))
      })),
      trials
    ),
    failures: trials.flatMap((trial) => [
      ...(unfinished(trial)
        ? [`${trial.id}: ${trial.reason}`]
        : []),
      ...trial.grades
        .filter(
          (grade) =>
            grade.status === "error" || grade.status === "unavailable"
        )
        .map((grade) => `${trial.id}/${grade.grader}: ${grade.reason}`)
    ])
  }
  const store = yield* EvaluationRunStore
  yield* store.writeRun(run)
  return run
})

/** Regrades captured work. This use case never opens an environment or invokes a runnable. */
export const gradeEvaluation = Effect.fn("eval.regrade")(
  function* (
    app: EvaluationApp,
    source: EvaluationRun,
    runId: string,
    selection: GradingSelection = {}
  ): Effect.fn.Return<
    EvaluationRun,
    EvaluationError,
    EvaluationRunStore | EvaluationServices
  > {
    yield* parseEvaluationApp(app)
    const id = yield* decodeRunId(runId)
    if (source.application !== app.id)
      return yield* Effect.fail(
        new EvaluationError({
          code: "invalid",
          message: "Captured execution belongs to a different application"
        })
      )
    const { suites, matches, work } = yield* Effect.fromResult(selectGrading(app, source.trials, selection.graders ?? []))
    const startedAt = yield* Clock.currentTimeMillis
    const trials = yield* Effect.forEach(work, ({ trial, graders, timeoutMs }) =>
      Effect.gen(function* () {
        const revised: Trial = {
          ...trial,
          id: trialPath(id, trial.suiteId, trial.candidate.id, trial.task.id, trial.sample),
          runId: id,
          task: { ...trial.task, graders },
          grades: []
        }
        // A skipped or unselected trial still gets a file under the new revision.
        if (revised.status === "skipped" || graders.length === 0) {
          const store = yield* EvaluationRunStore
          yield* store.writeTrial(revised)
          return revised
        }
        return yield* gradeTrial(
          app,
          revised,
          () => Effect.void,
          timeoutMs
        )
      }),
      { concurrency: 1 }
    )
    return yield* gradedRunOf(app, source, id, suites, matches, trials, startedAt)
  },
  (effect, ...[, , runId]) => annotated({ "eval.run.id": runId })(effect)
)

export const runEvaluation = Effect.fn("eval.run")(
  function* (
    app: EvaluationApp,
    runId: string,
    selection: EvaluationSelection
  ): Effect.fn.Return<
    EvaluationRun,
    EvaluationError,
    EvaluationRunStore | EvaluationServices
  > {
    yield* parseEvaluationApp(app)
    const id = yield* decodeRunId(runId)
    if (
      (selection.concurrency !== undefined &&
        (!Number.isInteger(selection.concurrency) ||
          selection.concurrency < 1)) ||
      (selection.timeoutMs !== undefined &&
        (!Number.isFinite(selection.timeoutMs) || selection.timeoutMs <= 0))
    )
      return yield* Effect.fail(
        new EvaluationError({
          code: "invalid",
          message: "Concurrency and timeout must be positive"
        })
      )
    if (
      selection.spendBudget !== undefined &&
      (!Number.isFinite(selection.spendBudget) || selection.spendBudget <= 0)
    )
      return yield* Effect.fail(
        new EvaluationError({
          code: "invalid",
          message: "A spend budget must be positive and finite"
        })
      )
    const budget = Option.fromNullishOr(selection.spendBudget)
    const suites = app.suites
      .filter(
        (suite) =>
          selection.ids.length === 0 || selection.ids.includes(suite.id)
      )
      .map((suite) => ({
        ...suite,
        concurrency: selection.concurrency ?? suite.concurrency,
        timeoutMs: selection.timeoutMs ?? suite.timeoutMs,
        candidates: suite.candidates.filter(
          (candidate) =>
            !selection.candidates?.length ||
            selection.candidates.includes(candidate.id)
        )
      }))
    if (
      !suites.length ||
      selection.ids.some((id) => !suites.some((suite) => suite.id === id))
    )
      return yield* Effect.fail(
        new EvaluationError({
          code: "invalid",
          message: "Unknown or empty suite selection"
        })
      )
    if (
      suites.some((suite) => !suite.candidates.length) ||
      selection.candidates?.some(
        (id) =>
          !suites.some((suite) =>
            suite.candidates.some((candidate) => candidate.id === id)
          )
      )
    )
      return yield* Effect.fail(
        new EvaluationError({
          code: "invalid",
          message: "Unknown or empty candidate selection"
        })
      )
    if (
      selection.tasks?.some(
        (id) =>
          !suites.some((suite) => suite.tasks.some((task) => task.id === id))
      )
    )
      return yield* Effect.fail(
        new EvaluationError({
          code: "invalid",
          message: "Unknown task selection"
        })
      )
    const startedAt = yield* Clock.currentTimeMillis
    const services = yield* EvaluationServices
    // One grade at a time across the run, as a regrade grades: a trial's grading may overlap the next trial's run
    // only where the suite runs trials at once.
    const grading = yield* Semaphore.make(1)
    const { trials, totals } = yield* Effect.scoped(Effect.gen(function* () {
      const spend = yield* services.spend(budget)
      const trials = yield* Effect.forEach(suites, (suite) => {
        const repetitions = selection.repetitions ?? suite.repetitions
        const cases = suite.tasks.filter(
          (task) =>
            (!selection.split ||
              selection.split === "all" ||
              task.split === selection.split) &&
            (!selection.tasks?.length || selection.tasks.includes(task.id))
        )
        if (!cases.length || !Number.isInteger(repetitions) || repetitions < 1)
          return Effect.fail(
            new EvaluationError({
              code: "invalid",
              message: "Empty split or invalid repetitions"
            })
          )
        return Effect.forEach(
          suite.candidates
            .filter(
              (candidate) =>
                !selection.candidates?.length ||
                selection.candidates.includes(candidate.id)
            )
            .flatMap((candidate) =>
              cases.flatMap((task) =>
                Array.from({ length: repetitions }, (_, index) => ({
                  candidate,
                  task,
                  sample: index + 1
                }))
              )
            ),
          ({ task, candidate, sample }) =>
            scheduledTrial(app, id, suite, task, candidate, sample, selection, spend).pipe(
              // Each trial is graded as it ends, so its grades reach the store then, and a run cut short keeps the
              // grades of the trials it finished. A trial the budget skipped has nothing measured to grade.
              Effect.flatMap((ran) =>
                selection.executeOnly || ran.status === "skipped"
                  ? Effect.succeed({ ran, graded: ran })
                  : grading.withPermits(1)(gradeTrial(app, ran, () => Effect.void, gradingTimeout(app, suite))).pipe(
                    Effect.map((graded) => ({ ran, graded }))
                  )
              )
            ),
          { concurrency: suite.concurrency }
        )
      }, { concurrency: 1 })
      return { trials, totals: yield* spend.totals }
    }))
    const settled = trials.flat().map(({ ran }) => ran)
    const run: EvaluationRun = {
      version: 1,
      id,
      application: app.id,
      phase: "executed",
      startedAt,
      endedAt: yield* Clock.currentTimeMillis,
      fingerprints: app.fingerprints,
      trials: settled,
      gates: [],
      failures: settled.flatMap((trial) =>
        unfinished(trial) ? [`${trial.id}: ${trial.reason}`] : []
      ),
      ...Option.match(runSpendOf(budget, totals, settled), {
        onNone: () => ({}),
        onSome: (spend) => ({ spend })
      })
    }
    const store = yield* EvaluationRunStore
    yield* store.writeRun(run)
    if (selection.executeOnly) return run
    const graded = trials.flat().map(({ graded }) => graded)
    return yield* gradedRunOf(app, run, id, suitesRun(app.suites.concat(app.calibrations.map((entry) => entry.suite)), settled), () => true, graded, startedAt)
  },
  (effect, ...[, runId]) => annotated({ "eval.run.id": runId })(effect)
)

export const calibrateGrader = Effect.fn("eval.calibrate")(
  function* (
    app: EvaluationApp,
    id: string,
    runId: string,
    selection: EvaluationSelection
  ) {
    // Validate split isolation across the whole app before narrowing to one calibration suite.
    yield* parseEvaluationApp(app)
    const calibration = app.calibrations.find((entry) => entry.id === id)
    if (!calibration)
      return yield* Effect.fail(
        new EvaluationError({
          code: "invalid",
          message: `Unknown calibration ${id}`
        })
      )
    return yield* runEvaluation(
      {
        ...app,
        suites: [calibration.suite],
        calibrations: app.calibrations.filter((entry) => entry.id !== calibration.id),
        fingerprints: {
          ...app.fingerprints,
          calibration: `${calibration.id}@${calibration.version}`,
          calibratedGrader: `${calibration.grader.id}@${calibration.grader.version}`,
          ...Object.fromEntries(
            Object.entries(calibration.grader.fingerprints).map(
              ([key, value]) => [`calibratedGrader:${key}`, value]
            )
          )
        }
      },
      runId,
      { ...selection, ids: [calibration.suite.id] }
    )
  },
  (effect, ...[, id, runId]) => annotated({ "eval.run.id": runId, "eval.calibration.id": id })(effect)
)
