import { describe, expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { inspectDiff, ReviewSummary } from "./index.js"

const inspect = (lines: ReadonlyArray<string>) => Effect.runPromise(inspectDiff(lines.join("\n")))
const header = (path: string) => [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`]

describe("local diff checks", () => {
  test("finds focused tests and conflict blocks on added lines, in severity order with exact evidence", async () => {
    const summary = await inspect([
      ...header("app.test.ts"), "@@ -39 +39,2 @@", " context", "+  test.only('x', run)",
      ...header("app.ts"), "@@ -0,0 +1,5 @@", "+<<<<<<< HEAD", "+left", "+=======", "+right", "+>>>>>>> topic",
    ])
    expect(Schema.is(ReviewSummary)(summary)).toBe(true)
    expect(summary).toMatchObject({
      mode: "diff", complete: true, coverageComplete: false, verify: false, turns: 0, checks: 0,
      usage: { calls: 0, cost: 0 }, packedFiles: 2, changedFiles: 2,
      coverage: [{ path: "app.test.ts", status: "Checked 1 added line · +1 −0" }, { path: "app.ts", status: "Checked 5 added lines · +5 −0" }],
      reported: [
        { path: "app.ts", line: 1, endLine: 5, severity: "high", evidence: "<<<<<<< HEAD\n=======\n>>>>>>> topic", votes: 0 },
        { path: "app.test.ts", line: 40, severity: "medium", evidence: "  test.only('x', run)", votes: 0 },
      ],
    })
  })

  test("plain side headers, CRLF and multiple files work without git metadata", async () => {
    const text = ["--- a/src/sum.ts", "+++ b/src/sum.ts", "@@ -1 +1 @@", "-old", "+new", "--- /dev/null", "+++ b/tests/sum.js", "@@ -0,0 +1 @@", "+describe.only('sum', run)"].join("\r\n")
    const result = await Effect.runPromise(inspectDiff(text))
    expect(result.coverage.map((row) => row.path)).toEqual(["src/sum.ts", "tests/sum.js"])
    expect(result.reported.map((item) => item.path)).toEqual(["tests/sum.js"])
  })

  test("a conflict after a long list of focused tests is still visible", async () => {
    const summary = await inspect([
      ...header("app.test.ts"), "@@ -0,0 +1,101 @@", ...Array(101).fill("+test.only('x', run)"),
      ...header("app.ts"), "@@ -0,0 +1,3 @@", "+<<<<<<< HEAD", "+=======", "+>>>>>>> branch",
    ])
    expect(summary.reported.length).toBe(100)
    expect(summary.reported[0]).toMatchObject({ severity: "high", path: "app.ts" })
    expect(summary.notes).toContain("Showing 100 of 102 matches, highest severity first.")
  })

  test("ignores removed lines, context, comments, examples outside tests and markers split across hunks", async () => {
    const summary = await inspect([
      ...header("app.test.ts"), "@@ -1,2 +1,4 @@", "-test.only('old', run)", " it.only('same', run)",
      "+// it.only('comment', run)", "+const text = 'test.only()'", "+test.onlyIf(true)",
      ...header("app.ts"), "@@ -1 +1,3 @@", " context", "+test.only('method', run)", "+<<<<<<< HEAD",
      "@@ -7 +9,3 @@", " context", "+=======", "+>>>>>>> branch",
      ...header("tests/examples.md"), "@@ -1 +1 @@", "-old", "+test.only('not JS', run)",
    ])
    expect(summary.reported).toEqual([])
    expect(summary.packedFiles).toBe(3)
    expect(summary.coverageComplete).toBe(false)
    expect(summary.notes[0]).toContain("Local checks only")
  })

  test("finds focused parameterized and nested tests without matching similar helper names", async () => {
    const summary = await inspect([
      ...header("app.spec.ts"), "@@ -0,0 +1,7 @@",
      "+it.only.each(cases)('case', run)", "+test.describe.only('suite', run)", "+describe.only.each`x | y`('suite', run)",
      "+test.describe('all', run)", "+test.only.every('all', run)", "+it.only.eachCase(run)", "+it.each(cases)('case', run)",
    ])
    expect(summary.reported.map((item) => item.line)).toEqual([1, 2, 3])
  })

  test("contradictory file headers, overlapping hunks and path aliases cannot silently hide or double-count additions", async () => {
    for (const lines of [
      ["--- a/app.test.ts", "+++ /dev/null", "@@ -0,0 +1 @@", "+test.only('x', run)"],
      ["--- /dev/null", "+++ b/app.test.ts", "@@ -1 +1 @@", "-old", "+new"],
      ["diff --git a/x b/x", "Binary files a/x and b/x differ", "@@ -0,0 +1 @@", "+new"],
      [...header("app.ts"), "@@ -1 +1 @@", "-old", "+new", "@@ -9 +1 @@", "-next", "+another"],
      [...header("app.ts"), "@@ -1 +1 @@", "-old", "+new", ...header("./app.ts"), "@@ -9 +9 @@", "-next", "+another"],
    ]) {
      const result = await Effect.runPromise(Effect.result(inspectDiff(lines.join("\n"))))
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "diff" } })
    }
    // An insertion before the first line and a later deletion can touch adjacent boundaries.
    const valid = await inspect([...header("app.ts"), "@@ -0,0 +1 @@", "+new", "@@ -1 +1,0 @@", "-old"])
    expect(valid.coverage[0]?.status).toBe("Checked 1 added line · +1 −1")
  })

  test("shows skipped lockfiles, binaries, deletes and removal-only patches without claiming a clean pass", async () => {
    const summary = await inspect([
      ...header("bun.lock"), "@@ -1 +1 @@", "-a", "+b",
      "diff --git a/logo.png b/logo.png", "Binary files a/logo.png and b/logo.png differ",
      "diff --git a/old.ts b/old.ts", "deleted file mode 100644", "--- a/old.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-old",
      ...header("src/guard.ts"), "@@ -1,2 +1 @@", "-guard()", " read()",
    ])
    expect(summary.coverage.map((row) => row.status)).toEqual(["Skipped · a lockfile · +1 −1", "Skipped · a binary file · +0 −0", "Skipped · deleted · +0 −1", "Skipped · no added lines · +0 −1"])
    expect(summary.packedFiles).toBe(0)
    expect(summary.coverageComplete).toBe(false)
    expect(summary.notes).toContain("No eligible added lines were checked.")
  })

  test("refuses arbitrary prose, malformed, incomplete or oversized patches and out-of-tree names", async () => {
    for (const diff of [
      "", "plain text", "diff --git a/file b/file", "--- a/file\n+++ b/file", "diff --git a/file b/file\n@@ invalid",
      "--- a/file\n+++ b/file\n@@ -1 +1 @@\n-first", "--- a/file\n+++ b/file\n@@ -1 +1 @@\n-first\n+one\n+extra",
      "--- /dev/null\n+++ b/file\n@@ -0,0 +0 @@\n+bad", "--- /dev/null\n+++ b/file\n@@ -0,0 +999999999999999999 @@\n+bad",
      "--- a/x\n+++ b/../x\n@@ -1 +1 @@\n-a\n+b", "é".repeat(530_000),
    ]) {
      const result = await Effect.runPromise(Effect.result(inspectDiff(diff)))
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "diff" } })
    }
  })
})
