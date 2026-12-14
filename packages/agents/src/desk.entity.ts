import { Schema } from "effect"
import { revision } from "./revision.entity.js"
import { PullNumber, RepoName } from "@xandreed/review"

export const ReviewAction = Schema.Union([
  Schema.TaggedStruct("Example", { revision }),
  Schema.TaggedStruct("Inspect", { revision, report: Schema.String.check(Schema.isBetweenLength(1, 2_097_152)) }),
  Schema.TaggedStruct("Diff", { revision, diff: Schema.String.check(Schema.isBetweenLength(1, 262_144)) }),
  Schema.TaggedStruct("Run", { revision, repo: RepoName.check(Schema.isMaxLength(200)), number: PullNumber }),
]).pipe(Schema.toTaggedUnion("_tag"))
export type ReviewAction = typeof ReviewAction.Type

export const previewNotes = 20

export const Desk = Schema.TaggedStruct("Desk", {
  source: Schema.Literals(["example", "import", "live", "diff"]),
  // Imported prose sits between the host's warnings and any truncation notice.
  literalNotes: Schema.optionalKey(Schema.Struct({
    start: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    count: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: previewNotes })),
  })),
  repo: Schema.String,
  number: Schema.Int,
  head: Schema.String,
  model: Schema.String,
  complete: Schema.Boolean,
  changedFiles: Schema.Int,
  packedFiles: Schema.Int,
  turns: Schema.Int,
  checks: Schema.Int,
  cost: Schema.Finite,
  risk: Schema.Literals(["high", "medium", "low", "unknown", "clear"]),
  findings: Schema.Array(Schema.Struct({
    path: Schema.String,
    line: Schema.Int,
    severity: Schema.Literals(["high", "medium", "low"]),
    status: Schema.Literals(["confirmed", "unverified", "unsure"]),
    evidence: Schema.String,
  })),
})
export type Desk = typeof Desk.Type

export const ReviewSettings = Schema.Struct({
  enabled: Schema.Boolean,
  model: Schema.Literals(["deepseek", "claude"]),
  maxCost: Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(10)),
})
export type ReviewSettings = typeof ReviewSettings.Type
