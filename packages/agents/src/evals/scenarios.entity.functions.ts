import { Equal } from "effect"
import type { Judgment } from "./scenarios.entity.js"

export const judge = ({ observed, expected }: Judgment) => ({
  result: observed.risk === expected.risk && Equal.equals(observed.findings, expected.findings),
  evidence: observed.hasEvidence && observed.limitsShown && Equal.equals(observed.paths, expected.paths),
  continuity: observed.free && observed.restored,
})
