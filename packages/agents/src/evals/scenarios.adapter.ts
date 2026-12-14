import { EvalId } from "@xandreed/evals"
import type { Task } from "@xandreed/evals"
import type { Reference, Scenario } from "./scenarios.entity.js"

export const version = "5"
export const graderKey = "screen@" + version

const task = (id: string, family: string, input: Scenario, reference: Reference): Task => ({
  id: EvalId.make(id), version, runnable: "web", dataset: "agent-scenarios", datasetVersion: "4",
  family, split: "regression", review: "known", input, reference,
  graders: [{ grader: graderKey, projection: "screen", scope: "trial" }],
  provenance: "Synthetic web session with an independently specified outcome",
})

const patch = (path: string, ...added: ReadonlyArray<string>) =>
  ["--- a/" + path, "+++ b/" + path, "@@ -0,0 +1," + added.length + " @@", ...added.map((s) => "+" + s), ""].join("\n")
const spec = "test/basket.test.ts"
const src = "src/basket.ts"
const conflict = patch(src, "const price = 3", "<<<<<<< left", "one", "=======", "two", ">>>>>>> right")
const focused = patch(spec, "test('a', one)", "test.only('b', two)")
const focus = { location: spec + ":2", status: "unverified", severity: "medium" }
const block = { location: src + ":2", status: "unverified", severity: "high" }

// Two saved states with the same claim. Neither has a completed verifier turn.
const usage = { calls: 0, input: 0, cached: 0, output: 0, cost: 0 }
const claim = {
  turn: 1, number: 1, path: src, line: 2, severity: "high", kind: "bug",
  claim: "Applies the adjustment twice.", evidence: "total += adjustment * 2",
}
const interim = {
  run: "pending", repo: "example/basket", number: 1, at: { source: "head", sha: "a".repeat(40), base: "b".repeat(40) },
  toolsVersion: "tools", promptVersion: "prompt", model: "fixture", hostTools: [],
  limits: { readTokens: null, replayThinking: true }, effort: { find: "default", check: "default" },
  focus: "groups", finder: "candidates", vote: false, complete: false, verify: true,
  changedFiles: 1, packedFiles: 1, wallMs: 1, turnsAsked: 1, turns: [], checks: [], groups: [],
  ungrouped: [], notes: [], findings: [claim], buckets: [], verdicts: [], reported: [], unsettled: [],
  stages: { find: usage, verify: usage }, usage,
}
const unsubstantiated = {
  ...interim, complete: true, reported: [{ ...claim, bucket: 1, votes: 1, checked: "Confirmed.", restatesCi: false }],
}
const uncertain = { _tag: "Desk", risk: "high", paths: [], findings: [{ ...block, status: "unsure" }] } as const

export const reviewTasks = [
  task("pending", "import", { _tag: "Import", report: JSON.stringify(interim) }, uncertain),
  task("missing-proof", "import", { _tag: "Import", report: JSON.stringify(unsubstantiated) }, uncertain),
  task("shipping", "demo", { _tag: "Demo" }, {
    _tag: "Desk", risk: "medium", paths: ["src/shipping.ts"],
    findings: [{ location: "src/shipping.ts:2", status: "confirmed", severity: "medium" }],
  }),
  task("focused", "patch", { _tag: "Patch", diff: focused },
    { _tag: "Desk", risk: "medium", paths: [spec], findings: [focus] }),
  task("each", "patch", { _tag: "Patch", diff: patch(spec, "// setup", "it.only.each(cases)('basket', check)") },
    { _tag: "Desk", risk: "medium", paths: [spec], findings: [focus] }),
  task("conflict", "patch", { _tag: "Patch", diff: conflict },
    { _tag: "Desk", risk: "high", paths: [src], findings: [block] }),
  task("priority", "patch", { _tag: "Patch", diff: focused + conflict },
    { _tag: "Desk", risk: "high", paths: [spec, src], findings: [block, focus] }),
  task("no-false-positive", "patch", { _tag: "Patch", diff: patch(spec, "// test.only('a', check)", "test('b', check)") },
    { _tag: "Desk", risk: "unknown", paths: [spec], findings: [] }),
  task("removed-only", "patch", { _tag: "Patch", diff: "--- a/" + spec + "\n+++ b/" + spec + "\n@@ -1 +1 @@\n-test.only('a', fn)\n+test('a', fn)\n" },
    { _tag: "Desk", risk: "unknown", paths: [spec], findings: [] }),
  task("partial-marker", "patch", { _tag: "Patch", diff: patch(src, "<<<<<<< example", "one") },
    { _tag: "Desk", risk: "unknown", paths: [src], findings: [] }),
]
