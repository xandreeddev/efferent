import type { Schema } from "effect"
import type { EvaluationApp } from "../index.js"

export interface ScriptedStep {
  readonly pieces?: ReadonlyArray<string>
  readonly calls?: ReadonlyArray<{ readonly name: string; readonly params: Schema.Json }>
}

export type { EvaluationApp }
