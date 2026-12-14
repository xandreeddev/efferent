import { button, el } from "./elements.js"
import { locale, t } from "./locale.js"

export function renderReview({ view, request, dialog, allowed, main, options, modal, icon, keepDraft }) {
  // Read the existing controls before replacing this revision in another language.
  const previous = keepDraft ? Array.from(main.querySelectorAll(".findings details"), (row) => row.open) : []
  const labels = {
    high: t("hög", "high"), medium: t("medel", "medium"), low: t("låg", "low"),
    confirmed: t("bekräftat", "confirmed"), unverified: t("ej verifierat", "unverified"),
    unsure: t("osäkert", "unsure"), unknown: t("okänd", "unknown"),
    clear: t("Inga fynd rapporterade", "No findings reported"),
  }
  const checkDiff = t("Kontrollera en diff", "Check a diff")
  const importReport = t("Importera rapport", "Import report")
  const runReview = t("Starta granskning", "Run review")
  const loadExample = t("Läs in exempel", "Load example")
  const resetFilters = t("Rensa filter", "Reset filters")

  // Pull requests and pasted diffs are deliberately separate. Only a live run
  // can reach a model, and its own form always names the price limit.
  const money = new Intl.NumberFormat(locale === "sv" ? "sv-SE" : "en-US", {
    currencyDisplay: locale === "sv" ? "code" : "symbol",
    style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6,
  })

  function importDialog(kind) {
    const diff = kind === "Diff"
    const title = diff ? checkDiff : importReport
    const limit = diff ? 256 * 1024 : 2 * 1024 * 1024
    const size = diff ? "256 KiB" : "2 MiB"
    const input = el("textarea")
    input.id = "data"
    input.name = diff ? "diff" : "report"
    input.placeholder = diff ? "diff --git a/file.ts b/file.ts" : t("Klistra in rapporten i JSON-format", "Paste report JSON here")
    input.spellcheck = false
    input.required = true
    const label = el("label", "", diff
      ? t("Diff i unified-format", "Unified diff")
      : t("Granskningsrapport i JSON-format", "Review report JSON"))
    label.htmlFor = input.id
    const form = el("form", "source")
    const submit = el("button", "primary", diff
      ? t("Kontrollera diff", "Check diff")
      : t("Granska rapport", "Inspect report"))
    const validate = () => {
      const tooBig = new TextEncoder().encode(input.value).byteLength > limit
      input.setCustomValidity(tooBig ? t("Välj en fil eller klistra in text på högst ", "Choose a file or paste text up to ") + size + "." : "")
      return !tooBig
    }
    input.addEventListener("input", validate)
    const file = el("input")
    file.type = "file"
    file.accept = diff ? ".diff,.patch,text/plain" : ".json,application/json"
    file.addEventListener("change", async () => {
      const picked = file.files[0]
      if (!picked) return
      const issue = modal.querySelector(".problem")
      issue.replaceChildren()
      input.value = ""
      if (picked.size > limit) {
        issue.textContent = t("Filen är större än ", "File exceeds ") + size + "."
        return
      }
      submit.disabled = true
      try {
        input.value = await picked.text()
        if (!input.value.trim()) issue.textContent = t("Filen är tom.", "The file is empty.")
        validate()
      } catch {
        issue.textContent = t("Filen gick inte att läsa. Prova att klistra in innehållet.", "Could not read the file. Try pasting the contents.")
      } finally {
        submit.disabled = false
      }
    })
    form.append(label, input, el("label", "file", t(`Eller välj en fil · högst ${size}`, `Or choose a file · ${size} max`), file), submit)
    form.addEventListener("submit", (event) => {
      event.preventDefault()
      if (validate()) request({ _tag: kind, [input.name]: input.value })
      else input.reportValidity()
    })
    dialog(title, el("p", "", diff
      ? t("Kontrollera om tillagda rader innehåller konfliktmarkörer eller tester som körs ensamma. Kontrollen görs lokalt utan modell.",
        "Check added lines for conflict markers and focused tests. Runs locally without a model.")
      : t("Öppna en granskningsrapport från Efferent. Du ser det sparade resultatet utan att en ny granskning startas.",
        "Open an Efferent review report. This reads the saved results without running a new review.")), form)
  }

  function liveDialog() {
    const repo = el("input")
    repo.placeholder = t("ägare/projektnamn", "owner/repository")
    repo.required = true
    repo.autocomplete = "off"
    const number = el("input")
    number.type = "number"
    number.min = 1
    number.required = true
    const budget = money.format(view.maxCost)
    const form = el("form", "source", el("label", "", t("GitHub-projekt", "GitHub repository"), repo),
      el("label", "", t("Nummer på pull request", "Pull request number"), number),
      el("button", "primary", t(`Starta betald granskning · budget ${budget}`, `Run paid review · ${budget} budget`)))
    form.addEventListener("submit", (event) => {
      event.preventDefault()
      request({ _tag: "Run", repo: repo.value.trim(), number: Number(number.value) })
    })
    dialog(runReview, el("p", "", t(
      `Uppgifter från din pull request skickas till ${view.model}. Den beräknade budgeten är ${budget} per granskning. Leverantörens faktiska avgift kan bli en annan.`,
      `This sends pull request data to ${view.model}. The estimated budget is ${budget} USD per run. Actual provider charges can differ.`,
    )), form)
  }

  function findingFilters(findings, details) {
    const choice = (values) => {
      const select = el("select")
      select.add(new Option(t("Alla", "All"), ""))
      for (const value of values) {
        const label = labels[value]
        select.add(new Option(label[0].toUpperCase() + label.slice(1), value))
      }
      return select
    }
    const severity = choice(["high", "medium", "low"])
    const verification = choice(["confirmed", "unverified", "unsure"])
    const path = el("input")
    path.type = "search"
    path.placeholder = t("Del av en sökväg", "Part of a path")
    path.spellcheck = false
    const field = (key, label, control) => {
      const name = el("label", "", label)
      control.id = "filter-" + key
      if (keepDraft) control.value = main.querySelector("#" + control.id)?.value ?? ""
      name.htmlFor = control.id
      return el("div", "", name, control)
    }
    const fields = el("fieldset", "filters", el("legend", "sr", t("Filtrera fynd", "Filter findings")),
      field("severity", t("Allvarlighetsgrad", "Severity"), severity),
      field("verification", t("Verifiering", "Verification"), verification),
      field("path", t("Sökväg", "Path"), path))
    const count = el("span", "filter-count")
    count.setAttribute("role", "status")
    const empty = el("p", "no-matches", t("Inga fynd matchar filtren.", "No findings match these filters."))
    function filter() {
      const query = path.value.trim().toLowerCase()
      let visible = 0
      findings.forEach((finding, i) => {
        const match = (!severity.value || finding.severity === severity.value)
          && (!verification.value || finding.status === verification.value)
          && finding.path.toLowerCase().includes(query)
        details[i].hidden = !match
        if (match) visible++
      })
      count.textContent = t(`Visar ${visible} av ${findings.length} fynd`, `Showing ${visible} of ${findings.length} findings`)
      empty.hidden = visible !== 0
    }
    const reset = button(resetFilters, "link", () => {
      severity.value = verification.value = path.value = ""
      filter()
    }, resetFilters)
    fields.addEventListener("input", filter)
    filter()
    return el("div", "filter-panel", fields, el("div", "row", count, reset), empty)
  }

  function findingsPanel(findings, risk) {
    const area = el("section", "panel findings",
      el("h3", "", t("Fynd ", "Findings "), el("span", "", String(findings.length))))
    if (!findings.length) area.append(el("p", "", risk === "clear"
      ? t("Inga fynd rapporterade.", "No findings reported.")
      : t("Inga fynd rapporterade. Kontrollera granskningsanteckningarna och täckningen.",
        "No findings reported. Check the review notes and coverage.")))
    const rows = findings.map(({ severity, status, path, line, card, evidence }, index) => {
      const summary = el("summary", "",
        el("span", "flags", el("span", "pill " + severity, labels[severity]),
          el("span", "check-status", labels[status]), icon("down")),
        el("strong", "", card.title), el("code", "path", path + (line > 0 ? ":" + line : "")))
      const details = el("details", "", summary)
      details.open = previous[index] ?? (index === 0)
      if (card.body) details.append(el("p", "", card.body))
      details.append(el("h4", "", t("Belägg", "Evidence")), evidence
        ? el("pre", "", el("code", "", evidence))
        : el("p", "", t("Inget utdrag har bifogats.", "No excerpt included.")))
      return details
    })
    if (rows.length > 1) area.append(findingFilters(findings, rows))
    area.append(...rows)
    return area
  }

  function scopePanel({ coverage, notes }) {
    const section = el("section", "panel scope", el("h3", "", t("Täckning", "Coverage")))
    if (coverage.rows.length) {
      const table = el("table")
      const row = el("tr")
      for (const column of coverage.columns) row.append(el("th", "", column))
      const body = el("tbody")
      for (const values of coverage.rows) {
        const row = el("tr")
        for (const value of values) row.append(el("td", "", value))
        body.append(row)
      }
      table.append(el("thead", "", row), body)
      const scroller = el("div", "table-wrap", table)
      if (coverage.rows.length > 6) scroller.tabIndex = 0
      section.append(scroller)
    } else section.append(el("p", "", t("Uppgifter om täckning saknas.", "No coverage details available.")))
    const side = el("aside", "review-side")
    if (notes.items.length) {
      const notesList = el("ul")
      for (const note of notes.items) notesList.append(el("li", "", note))
      side.append(el("section", "panel notes", el("h3", "", t("Granskningsanteckningar", "Review notes")), notesList))
    }
    side.append(section)
    return side
  }

  const data = view.report
  const actions = el("div", "actions")
  if (allowed("Inspect")) actions.append(button(importReport, "secondary",
    () => importDialog("Inspect"), icon("upload"), importReport))
  if (allowed("Diff")) actions.append(button(checkDiff, "primary",
    () => importDialog("Diff"), icon("diff"), checkDiff))
  if (allowed("Run")) actions.append(button(runReview, "secondary", liveDialog, runReview))
  options.replaceChildren()
  if (allowed("Example")) options.append(button(loadExample, "link",
    () => request({ _tag: "Example" }), loadExample))
  const source = {
    example: t("Exempelrapport", "Example report"), live: t("Modellgranskning", "Live review"),
    import: t("Importerad rapport", "Imported report"), diff: t("Lokal diff", "Local diff"),
  }
  const top = el("div", "row tools", el("div", "source-name", source[data.source]), actions)
  const diff = data.source === "diff"
  const target = el("h2", "", diff ? t("Lokal diffkontroll", "Local patch check") : data.repo)
  if (data.number > 0) target.append(el("span", "", " #" + data.number))
  const meta = el("div", "meta", data.complete
    ? t("Slutförd granskning", "Run complete")
    : t("Ofullständig granskning", "Partial run"), el("span", "", data.model))
  if (data.head) {
    const hash = el("code", "", data.head.slice(0, 10))
    hash.title = data.head
    meta.append(hash)
  }
  const summary = el("article", "panel summary", el("div", "row", el("div", "", target, meta),
    el("div", "risk " + data.risk, el("span", "", "Risk"),
      el("strong", "", labels[data.risk]))))
  const stats = el("div", "stats")
  for (const [label, value] of [
    [t("Ändrade filer", "Changed files"), data.changedFiles],
    [diff ? t("Kontrollerade filer", "Files checked") : t("Paketerade filer", "Packed files"), data.packedFiles],
    [t("Modellturer", "Model turns"), data.turns],
    [t("Kontroller av fynd", "Finding checks"), data.checks],
    [t("Kostnad", "Cost"), money.format(data.cost)],
  ])
    stats.append(el("div", "", label, el("strong", "", String(value))))
  summary.append(stats)
  main.replaceChildren(top, summary, el("div", "workspace",
    findingsPanel(data.findings, data.risk), scopePanel(data)))
}
