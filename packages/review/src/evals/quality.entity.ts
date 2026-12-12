import { Schema } from "effect"
import { EvalId, Version } from "@xandreed/evals"
import { Severity } from "../finding.entity.js"
import { CommitSha, PullNumber, RepoName } from "../pull-request.entity.js"
import { ReviewReport } from "../review-report.entity.js"

const Pull = Schema.Struct({ repo: RepoName, number: PullNumber })
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))

/** One locked protocol. All candidates review the same commits, including clean controls. */
export const QualityBatch = Schema.Struct({
  protocol: Version,
  repetitions: Schema.Int.check(Schema.isGreaterThan(0)),
  tuning: Schema.Array(Pull),
  candidates: Schema.NonEmptyArray(Schema.Struct({
    id: EvalId,
    version: Version,
    reports: Schema.NonEmptyArray(ReviewReport),
  })),
})
export type QualityBatch = typeof QualityBatch.Type

/** The independent reference inventory, including reviewed pulls with no defect. */
const Reference = Schema.Struct({
  ...Pull.fields, sha: CommitSha, base: CommitSha,
  defects: Schema.Array(Schema.Struct({ id: EvalId, severity: Severity })),
})
export type Reference = typeof Reference.Type

/** A null match rejects a claim. Every decision is tied to a blinded finding in exactly one batch. */
export const Adjudication = Schema.Struct({
  batch: Digest,
  dataset: Schema.NonEmptyString,
  version: Version,
  rubric: Version,
  independent: Schema.Literal(true),
  blinded: Schema.Literal(true),
  pulls: Schema.NonEmptyArray(Reference),
  verdicts: Schema.Array(Schema.Struct({
    finding: Digest, defect: Schema.NullOr(EvalId), reason: Schema.Trimmed.check(Schema.isNonEmpty()),
  })),
})
export type Adjudication = typeof Adjudication.Type
