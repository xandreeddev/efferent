import { DROPPED_BECAUSE, NO_GROUP_NOTE, NOT_REVIEWED_BECAUSE, SKILLS_UNSHOWN_NOTE } from "@xandreed/review"
import type { View } from "@xandreed/sdk"
import type { Desk } from "./desk.entity.js"

type Card = Extract<View, { _tag: "Card" }>
type Report = Omit<Desk, "_tag" | "findings" | "literalNotes"> & {
  readonly findings: ReadonlyArray<Desk["findings"][number] & { readonly card: Card }>
  readonly notes: Extract<View, { _tag: "List" }>
  readonly coverage: Extract<View, { _tag: "Table" }>
}

// Coverage rows contain a path followed by a generated status. Only the second cell is localized.
const reasons = new Map([
  [DROPPED_BECAUSE.lockfile, "låsfil"],
  [DROPPED_BECAUSE.binary, "binärfil"],
  [DROPPED_BECAUSE.deleted, "borttagen fil"],
  [DROPPED_BECAUSE.generated, "markerad som genererad"],
  [DROPPED_BECAUSE.vendored, "inkluderad tredjepartskod"],
  [DROPPED_BECAUSE["over-budget"], "rymdes inte i tokenbudgeten"],
  ["no added lines", "inga tillagda rader"],
  [NOT_REVIEWED_BECAUSE.noCall, "inget modellanrop fick svar under granskningen"],
  [NOT_REVIEWED_BECAUSE.spent, "budgeten räckte inte till det första anropet och reserven för att avsluta"],
  [NOT_REVIEWED_BECAUSE.stopped, "granskningen stoppades när en tidigare grupp nekades innan något anrop fick svar"],
  ["the turn reached its step cap", "gränsen för antalet steg nåddes"],
  ["the spend cap refused a model call", "kostnadsgränsen stoppade ett modellanrop"],
  ["a model call failed", "ett modellanrop misslyckades"],
  ["an answer was cut at the output cap", "svaret avbröts vid längdgränsen"],
  ["the turn's journal could not be kept", "det gick inte att spara journalen"],
  ["the turn could not run", "granskningen kunde inte köras"],
  ["a manifest or CI file", "manifest eller CI-fil"],
  ["config", "konfiguration"],
  ["docs", "dokumentation"],
  ["code no group holds", "kod som inte ingår i någon grupp"],
])

const status = (value: string) => {
  if (value === "Read requested") return "Läsning begärd"
  if (value === "No turn recorded") return "Ingen granskning registrerad"
  const checked = /^Checked (\d+) added lines? · (\+\d+ −\d+)$/u.exec(value)
  if (checked) return `Kontrollerade ${checked[1]} ${checked[1] === "1" ? "tillagd rad" : "tillagda rader"} · ${checked[2]}`
  const group = /^Group (\d+) answered( · no successful read recorded)?$/u.exec(value)
  if (group) return `Grupp ${group[1]} svarade${group[2] ? " · ingen lyckad läsning registrerad" : ""}`
  const parts = /^(Incomplete|Outside groups|Skipped) · ([^·]+?)( · \+\d+ −\d+)?$/u.exec(value)
  if (!parts) return value
  const [, kind, why, counts] = parts
  const reason = why && reasons.get(why)
  if (!reason) return value
  if (kind === "Incomplete") return "Ofullständig · " + reason
  if (kind === "Outside groups") return "Utanför grupperna · " + reason
  if (kind === "Skipped") return "Överhoppad · " + reason + (counts ?? "")
  return value
}

const messages = new Map([
  ["Status reflects the supplied report. This import did not check the repository or authenticate the report.",
    "Statusen kommer från den importerade rapporten. Varken projektets innehåll eller rapportens äkthet har kontrollerats vid importen."],
  ["Partial report. The review did not finish.", "Ofullständig rapport. Granskningen slutfördes inte."],
  ["Coverage is incomplete or could not be established.", "Täckningen är ofullständig eller kunde inte fastställas."],
  ["Verification was disabled. These findings are candidates.", "Verifieringen var avstängd. Fynden är preliminära."],
  ["Additional notes are available in the original report.", "Fler anteckningar finns i originalrapporten."],
  ["This is an interim report. Later stages may change the results.", "Detta är en delrapport. Senare steg kan ändra resultatet."],
  ["These are unmerged candidates. Their display numbers are provisional, and several may describe the same issue.",
    "Fynden har ännu inte sammanställts. Numreringen är preliminär och flera fynd kan gälla samma problem."],
  ["No finder turn ran.", "Ingen sökning efter fynd kördes."],
  ["Coverage lists read requests only. The packed diff can include other files.",
    "Täckningen visar bara begärda läsningar. Den sammanställda diffen kan innehålla andra filer."],
  ["Verification was off. The findings have no independent check.", "Verifieringen var avstängd. Fynden saknar oberoende kontroll."],
  ["Some findings had missing or conflicting confirmation evidence. They need human review.",
    "För vissa fynd saknas belägg eller så är de motstridiga. Fynden behöver granskas av en person."],
  [NO_GROUP_NOTE, "Ingen ändrad fil innehåller kod för en grupp. Hela ändringen granskades därför tillsammans (--focus whole)."],
  [SKILLS_UNSHOWN_NOTE, "Projektets instruktioner lästes in. De visas bara vid gruppvis granskning och användes därför inte här."],
])
const demoNote = "Scripted answers on an example change. No external model or repository was contacted."
const diffNotes = new Map([
  ["Local checks only. Scans added lines for complete conflict blocks and JavaScript or TypeScript test files for .only calls. No model, test runner or repository access.",
    "Endast lokala kontroller. Söker efter hela konfliktblock i tillagda rader och .only i testfiler för JavaScript och TypeScript. Ingen modell, testkörning eller åtkomst till projektet."],
  ["These text patterns can match examples and miss defects. Removed lines and skipped files need separate review.",
    "Textmönstren kan ge träffar på exempel och missa fel. Borttagna rader och överhoppade filer behöver granskas separat."],
  ["No eligible added lines were checked.", "Inga tillagda rader kunde kontrolleras."],
])

const note = (line: string, source: Desk["source"]) => {
  const fixed = messages.get(line)
  if (fixed) return fixed
  if (source === "example" && line === demoNote) return "Förskrivna svar på en exempeländring. Ingen extern modell eller kodkälla kontaktades."
  const cap = /^Showing (\d+) of (\d+) (findings|paths)\.$/u.exec(line)
  if (cap) return `Visar ${cap[1]} av ${cap[2]} ${cap[3] === "findings" ? "fynd" : "sökvägar"}.`
  if (source === "diff") {
    const matches = /^Showing (\d+) of (\d+) matches, highest severity first\.$/u.exec(line)
    if (matches) return `Visar ${matches[1]} av ${matches[2]} träffar, med de allvarligaste först.`
    return diffNotes.get(line) ?? line
  }
  const turn = /^Finder turn (\d+) incomplete · (.+)$/u.exec(line)
  if (turn && reasons.has(turn[2]!)) return `Sökning ${turn[1]} ofullständig · ${reasons.get(turn[2]!)}`
  const missing = /^The package\.json of (.+) could not be looked up, so its files were grouped as if it held none\.$/u.exec(line)
  if (missing) {
    const folder = missing[1] === "the root" ? "projektets rot" : missing[1]
    return `Det gick inte att läsa package.json i ${folder}. Filerna grupperades som om den saknades.`
  }
  return line
    .replace(/^(\d+) requested finder turns did not start\.$/u, "Antal begärda sökningar som inte startade · $1")
    .replace(/^Groups skipped or without an answer · (\d+)$/u, "Grupper som hoppades över eller saknade svar · $1")
    .replace(/^Checks without a verdict · (\d+)\.$/u, "Kontroller utan beslut · $1")
    .replace(/^Check (\d+) ran on the prefix of group (\d+), whose turn never answered, so it had no cache to read\.$/u,
      "Kontroll $1 använde samma inledning som grupp $2. Gruppen fick aldrig något svar, så det fanns inget sparat svar att återanvända.")
}

const diffTitles = new Map([
  ["These lines look like an unresolved merge conflict. Resolve both sides or confirm this is an intentional example.",
    "Raderna ser ut som en olöst konflikt vid sammanslagning. Lös konflikten eller bekräfta att det är ett avsiktligt exempel."],
  ["This looks like a focused test. Remove .only so the runner can execute the rest of the suite.",
    "Testet ser ut att köras ensamt. Ta bort .only så att resten av testerna också körs."],
])

const cardFor = (source: Desk["source"], card: Card): Card => {
  if (source === "diff") return { ...card, title: diffTitles.get(card.title) ?? card.title }
  if (source === "example" && card.title === "A $50 order still pays shipping. Include the threshold by testing subtotal >= 50." &&
    card.body === "The requirement includes $50. At that amount the new comparison returns false.")
    return {
      ...card, title: "En beställning på 50 dollar får fortfarande fraktkostnad. Ta med gränsvärdet genom att testa subtotal >= 50.",
      body: "Enligt kravet ska även 50 dollar ge fri frakt. Vid just det beloppet ger den nya jämförelsen false.",
    }
  return card
}

/** Project only trusted desk text. The English views in the journal and the original evidence stay intact. */
export const swedishReview = (report: Report, literalNotes?: Desk["literalNotes"]): Report => {
  const { source, model, notes, coverage, findings } = report
  // An older imported screen has no origin information. Keep its notes in the original language.
  const items = notes.items.map((line, index) => {
    if (source === "import" && (!literalNotes || (index >= literalNotes.start && index < literalNotes.start + literalNotes.count))) return line
    return note(line, source)
  })
  return {
    ...report,
    model: source === "example" ? "Förskrivet exempel" : source === "diff" ? "Lokala kontroller" : model,
    notes: { ...notes, items },
    coverage: {
      ...coverage, columns: ["Omfattning", "Resultat"],
      rows: coverage.rows.map((row) => row.map((cell, index) => index === 1 ? status(cell) : cell)),
    },
    findings: findings.map((item) => ({ ...item, card: cardFor(source, item.card) })),
  }
}
