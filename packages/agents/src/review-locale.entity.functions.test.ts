import { expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { Sessions } from "@xandreed/core"
import { decodeReviewSummary, inspectDiff, lookupFailedNote, runReviewDemo, uncachedCheckNote, type ReviewSummary } from "@xandreed/review"
import { currentPage } from "./agents.usecase.js"
import type { Desk } from "./desk.entity.js"
import { hostKernel } from "./http.adapter.js"
import { swedishReview } from "./review-locale.entity.functions.js"
import { localReviews } from "./reviewer.adapter.js"
import { reviewRecords } from "./screen.entity.functions.js"

const offline = Layer.merge(hostKernel, localReviews({ enabled: false, model: "claude", maxCost: 1 }, "/unused", {}))

const project = Effect.fnUntraced(function* (summary: ReviewSummary, source: Desk["source"]) {
  const sessions = yield* Sessions
  const id = yield* sessions.create({ owner: "translation-test" })
  yield* sessions.turn(id, (turn) => Effect.forEach(reviewRecords(summary, source),
    (record) => turn.append(record), { concurrency: 1, discard: true }))
  const page = yield* currentPage(id, "en")
  if (page._tag !== "Review") return yield* Effect.die("Missing review")
  const swedish = yield* currentPage(id, "sv")
  if (swedish._tag !== "Review") return yield* Effect.die("Missing Swedish review")
  expect(swedish.revision).toBe(page.revision)
  if (source !== "import") expect(swedish.report).toEqual(swedishReview(page.report))
  expect(swedish.report).not.toHaveProperty("literalNotes")
  expect(page.report).not.toHaveProperty("literalNotes")
  expect(yield* currentPage(id, "en")).toEqual(page)
  return { en: page.report, sv: swedish.report }
})

test("the scripted report changes languages without changing the quote or the technical identifiers", () =>
  Effect.runPromise(Effect.gen(function* () {
    const { en, sv } = yield* project(yield* runReviewDemo(), "example")
    expect(sv.model).toBe("Förskrivet exempel")
    expect(sv.repo).toBe(en.repo)
    expect(sv.head).toBe(en.head)
    expect(sv.notes.items[0]).toContain("Ingen extern modell")
    expect(sv.coverage.columns).toEqual(["Omfattning", "Resultat"])
    expect(sv.coverage.rows).toEqual([["src/shipping.ts", "Grupp 1 svarade"]])
    expect(sv.findings[0]).toMatchObject({
      path: "src/shipping.ts", line: 2, evidence: "  return subtotal > 50", status: "confirmed",
      card: { title: expect.stringContaining("testa subtotal >= 50"), body: expect.stringContaining("jämförelsen false") },
    })
    expect(en.model).toBe("Scripted demo")
    expect(en.findings[0]?.card.title).toStartWith("A $50 order")
    expect(en.coverage.rows).toEqual([["src/shipping.ts", "Group 1 answered"]])
  }).pipe(Effect.provide(offline))))

test("a local scan keeps exact code, counts and skipped paths with Swedish limitations", () =>
  Effect.runPromise(Effect.gen(function* () {
    const diff = [
      "--- a/app.test.ts", "+++ b/app.test.ts", "@@ -0,0 +1 @@", "+  test.only('abc', fn)",
      "--- a/app.ts", "+++ b/app.ts", "@@ -0,0 +1,3 @@", "+<<<<<<< HEAD", "+=======", "+>>>>>>> branch",
      "--- a/bun.lock", "+++ b/bun.lock", "@@ -1 +1 @@", "-old", "+new",
      "--- a/only.ts", "+++ b/only.ts", "@@ -1,2 +1 @@", "-old", " keep",
    ].join("\n")
    const { sv } = yield* project(yield* inspectDiff(diff), "diff")
    expect(sv.model).toBe("Lokala kontroller")
    expect(sv.coverage.rows).toEqual([
      ["app.test.ts", "Kontrollerade 1 tillagd rad · +1 −0"],
      ["app.ts", "Kontrollerade 3 tillagda rader · +3 −0"],
      ["bun.lock", "Överhoppad · låsfil · +1 −1"],
      ["only.ts", "Överhoppad · inga tillagda rader · +0 −1"],
    ])
    expect(sv.notes.items[0]).toStartWith("Endast lokala kontroller.")
    expect(sv.notes.items[1]).toContain("missa fel")
    expect(sv.findings[0]?.card.title).toContain("olöst konflikt")
    expect(sv.findings[1]?.card.title).toContain("Ta bort .only")
    expect(sv.findings.map((item) => item.evidence)).toEqual(["<<<<<<< HEAD\n=======\n>>>>>>> branch", "  test.only('abc', fn)"])
  }).pipe(Effect.provide(offline))))

test("imported and live claims, checks, notes and models keep their own wording even when they resemble the demo", () =>
  Effect.runPromise(Effect.gen(function* () {
    const demo = yield* runReviewDemo()
    const notes = ["<b>literal report text</b>", ...demo.notes, "Showing 4 of 7 paths. Keep this line."]
    for (const source of ["import", "live"] as const) {
      const { sv, en } = yield* project({
        ...demo, notes, mode: "review", complete: false, coverageComplete: false,
        coverage: [
          { path: "Read requested", status: "Read requested" },
          { path: "path.ts", status: "Group 13 answered · no successful read recorded" },
          { path: "config.js", status: "Outside groups · config" },
          { path: "foo.ts", status: "Incomplete · a model call failed" },
          { path: "other.ts", status: "Outside groups · other reason" },
        ],
      }, source)
      expect(sv.model).toBe("Scripted demo")
      expect(sv.findings).toEqual(en.findings)
      expect(sv.notes.items.slice(-notes.length)).toEqual(notes)
      expect(sv.notes.items.join(" ")).toContain("Ofullständig rapport.")
      expect(sv.notes.items.join(" ")).toContain("Täckningen är ofullständig")
      expect(sv.notes.items.some((line) => line.includes("rapportens äkthet"))).toBe(source === "import")
      expect(sv.coverage.rows).toEqual([
        ["Read requested", "Läsning begärd"],
        ["path.ts", "Grupp 13 svarade · ingen lyckad läsning registrerad"],
        ["config.js", "Utanför grupperna · konfiguration"],
        ["foo.ts", "Ofullständig · ett modellanrop misslyckades"],
        ["other.ts", "Outside groups · other reason"],
      ])
    }
  }).pipe(Effect.provide(offline))))

test("the localized projection keeps the limits for findings, paths, notes and diff matches visible", () =>
  Effect.runPromise(Effect.gen(function* () {
    const demo = yield* runReviewDemo()
    const { sv } = yield* project({
      ...demo, reported: Array.from({ length: 61 }, () => demo.reported[0]!),
      coverage: Array.from({ length: 305 }, () => demo.coverage[0]!),
      notes: Array.from({ length: 22 }, () => "Keep me"),
    }, "import")
    expect(sv.notes.items).toContain("Visar 60 av 61 fynd.")
    expect(sv.notes.items).toContain("Visar 300 av 305 sökvägar.")
    expect(sv.notes.items.at(-1)).toBe("Fler anteckningar finns i originalrapporten.")
    const diff = ["--- a/x.test.ts", "+++ b/x.test.ts", "@@ -0,0 +1,101 @@", ...Array(101).fill("+test.only('x', run)")].join("\n")
    const { sv: local } = yield* project(yield* inspectDiff(diff), "diff")
    expect(local.notes.items).toContain("Visar 100 av 101 träffar, med de allvarligaste först.")
  }).pipe(Effect.provide(offline))))

test("imported copies of generated warnings stay literal between translated warnings and the preview limit", () =>
  Effect.runPromise(Effect.gen(function* () {
    const usage = { calls: 0, input: 0, cached: 0, output: 0, cost: 0 }
    const interim = "This is an interim report. Later stages may change the results."
    const extra = "Additional notes are available in the original report."
    const imported = [interim, "Partial report. The review did not finish.", "Showing 4 of 7 paths.",
      "Checks without a verdict · 8.", ...Array(14).fill("Original note"), extra, "Outside the preview"]
    const summary = yield* decodeReviewSummary(JSON.stringify({
      run: "in-progress", repo: "example/project", number: 12, at: { source: "head", sha: "a".repeat(40), base: "b".repeat(40) },
      toolsVersion: "tools", promptVersion: "prompt", model: "example", hostTools: [],
      limits: { readTokens: null, replayThinking: true }, effort: { find: "default", check: "default" },
      focus: "groups", finder: "candidates", vote: false, complete: false, verify: true,
      changedFiles: 1, packedFiles: 1, wallMs: 1, turnsAsked: 0, turns: [], checks: [], groups: [],
      ungrouped: [], notes: imported, findings: [], buckets: [], verdicts: [], reported: [], unsettled: [],
      stages: { find: usage, verify: usage }, usage,
    }))
    const { en, sv } = yield* project(summary, "import")
    expect(en.notes.items.slice(3, 5)).toEqual([interim, interim])
    expect(sv.notes.items[1]).toBe("Ofullständig rapport. Granskningen slutfördes inte.")
    expect(sv.notes.items[3]).toBe("Detta är en delrapport. Senare steg kan ändra resultatet.")
    expect(sv.notes.items.slice(4, -1)).toEqual(imported.slice(0, -1))
    expect(sv.notes.items.slice(-2)).toEqual([extra, "Fler anteckningar finns i originalrapporten."])
    expect(swedishReview(en).notes).toEqual(en.notes)
  }).pipe(Effect.provide(offline))))

test("reviewer warnings preserve group and check numbers and package paths", () =>
  Effect.runPromise(Effect.gen(function* () {
    const demo = yield* runReviewDemo()
    const { sv } = yield* project({
      ...demo, mode: "review", verify: false, coverageComplete: false,
      notes: [lookupFailedNote("packages/total"), uncachedCheckNote(17, 5),
        "Checks without a verdict · 8.", "Finder turn 6 incomplete · a model call failed"],
    }, "live")
    expect(sv.notes.items).toContain("Verifieringen var avstängd. Fynden är preliminära.")
    expect(sv.notes.items).toContain("Kontroller utan beslut · 8")
    expect(sv.notes.items).toContain("Sökning 6 ofullständig · ett modellanrop misslyckades")
    expect(sv.notes.items.join(" ")).toContain("package.json i packages/total")
    expect(sv.notes.items.join(" ")).toContain("Kontroll 17 använde samma inledning som grupp 5")
  }).pipe(Effect.provide(offline))))
