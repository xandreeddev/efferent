import { Schema } from "effect"

export const Scenario = Schema.Union([
  Schema.TaggedStruct("Demo", {}),
  Schema.TaggedStruct("Patch", { diff: Schema.String }),
  Schema.TaggedStruct("Import", { report: Schema.String }),
]).pipe(Schema.toTaggedUnion("_tag"))
export type Scenario = typeof Scenario.Type

const Review = Schema.Struct({
  risk: Schema.String, paths: Schema.Array(Schema.String),
  findings: Schema.Array(Schema.Struct({
    location: Schema.String, status: Schema.String, severity: Schema.String,
  })),
})

export const Observation = Schema.TaggedStruct("Desk", {
  ...Review.fields, hasEvidence: Schema.Boolean, limitsShown: Schema.Boolean,
  free: Schema.Boolean, restored: Schema.Boolean,
})
export type Observation = typeof Observation.Type

export const Reference = Schema.TaggedStruct("Desk", Review.fields)
export type Reference = typeof Reference.Type

export const Judgment = Schema.Struct({ observed: Observation, expected: Reference })
export type Judgment = typeof Judgment.Type
