import { dataOf, readJournal, stored, vocabularyOf } from "@xandreed/core"
import type { SessionId, StoredEvent } from "@xandreed/core"
import { clipTo, showView, ViewId, viewsOf } from "@xandreed/sdk"
import type { View } from "@xandreed/sdk"
import type { ReviewSummary } from "@xandreed/review"
import { Option, Result } from "effect"
import { swedishReview } from "./review-locale.entity.functions.js"
import { previewNotes, type Desk, type ReviewSettings } from "./desk.entity.js"
import type { Locale } from "./locale.entity.js"
import { RequestRefused, screenEvent } from "./screen.entity.js"

const readScreens = readJournal(vocabularyOf("agents", [screenEvent]))
const view = (name: string, value: View) => showView(ViewId.make(name), value)

const limit = (s: string) => clipTo(s, 2000)
const maxFindings = 60
const maxFiles = 300
const priority = { high: 0, medium: 1, low: 2 }

/** Keep review scope and uncertainty visible even when the preview has to truncate. */
export const reviewRecords = (summary: ReviewSummary, source: Desk["source"]) => {
  const issues = [
    ...summary.reported.map((item) => ({ item, status: summary.verify ? "confirmed" as const : "unverified" as const })),
    ...summary.unsettled.map((item) => ({ item, status: "unsure" as const })),
  ]
  // Keep the most serious claims visible across both lists. A tie keeps the reviewer's original order.
  const visible = issues.sort((a, b) => priority[a.item.severity] - priority[b.item.severity]).slice(0, maxFindings)
  const highest = visible[0]?.item.severity
  const { repo, number, head, model, changedFiles, packedFiles, turns, checks, coverage, complete } = summary
  const warnings = [
    ...(source === "import" ? ["Status reflects the supplied report. This import did not check the repository or authenticate the report."] : []),
    ...(!complete ? ["Partial report. The review did not finish."] : []),
    ...(!summary.coverageComplete && source !== "diff" ? ["Coverage is incomplete or could not be established."] : []),
    ...(!summary.verify && source !== "diff" ? ["Verification was disabled. These findings are candidates."] : []),
    ...(issues.length > maxFindings ? [`Showing ${maxFindings} of ${issues.length} findings.`] : []),
    ...(coverage.length > maxFiles ? [`Showing ${maxFiles} of ${coverage.length} paths.`] : []),
  ]
  const preview = summary.notes.slice(0, previewNotes).map(limit)
  const generated = Math.min(preview.length, summary.generatedNoteCount ?? 0)
  const notes = [
    ...warnings, ...preview,
    ...(summary.notes.length > previewNotes ? ["Additional notes are available in the original report."] : []),
  ]
  const desk: Desk = {
    _tag: "Desk", source, repo: limit(repo), number, head, model: limit(model), changedFiles, packedFiles, turns, checks,
    ...(source === "import" ? { literalNotes: { start: warnings.length + generated, count: preview.length - generated } } : {}),
    cost: summary.usage.cost, complete,
    risk: highest ?? (summary.coverageComplete ? "clear" : "unknown"),
    findings: visible.map(({ item, status }) => ({
      severity: item.severity, status, path: limit(item.path), line: item.line, evidence: limit(item.evidence),
    })),
  }
  return [
    view("notes", { _tag: "List", items: notes }),
    view("coverage", {
      _tag: "Table", columns: ["Scope", "Result"],
      rows: coverage.slice(0, maxFiles).map(({ path, status }) => [limit(path), limit(status)]),
    }),
    ...visible.map(({ item }, i) => view("finding-" + i, {
      _tag: "Card", title: limit(item.claim), body: limit(item.checked),
    })),
    stored(screenEvent, desk),
  ]
}

const broken = new RequestRefused({ status: 503, message: "This session could not be read." })
/** A failed turn can leave a partial set of views. Only draw a set with its final state record. */
export const lastScreen = (id: SessionId, events: ReadonlyArray<StoredEvent>) => {
  const read = readScreens(events)
  if (Result.isFailure(read)) return Result.fail(broken)
  const marker = read.success.findLast((event) => event.name === screenEvent.name)
  if (!marker) return Result.fail(broken)
  const data = dataOf(screenEvent, marker)
  if (Option.isNone(data)) return Result.fail(broken)
  const views = viewsOf(events.filter((event) => event.turn === marker.turn && event.seq < marker.seq))
  const slots = new Map<string, View>(views.map(({ id, view }) => [id, view]))
  return Result.succeed({ revision: id + "/" + marker.seq, state: data.value, slots })
}

export const draw = (screen: { revision: string; state: Desk; slots: ReadonlyMap<string, View> }, settings: ReviewSettings, locale?: Locale) => {
  const { slots, revision } = screen
  const { _tag, findings, literalNotes, ...report } = screen.state
  const notes = slots.get("notes")
  const coverage = slots.get("coverage")
  const cards = findings.flatMap((item, i) => {
    const card = slots.get("finding-" + i)
    return card?._tag === "Card" ? [{ ...item, card }] : []
  })
  if (notes?._tag !== "List" || coverage?._tag !== "Table" || findings.length !== cards.length) return Result.fail(broken)
  const projected = { ...report, notes, coverage, findings: cards }
  return Result.succeed({
    _tag: "Review" as const, locale: locale ?? "en", revision, model: settings.model, maxCost: settings.maxCost,
    actions: ["Example", "Inspect", "Diff", ...(settings.enabled ? ["Run"] : [])],
    report: locale === "sv" ? swedishReview(projected, literalNotes) : projected,
  })
}
