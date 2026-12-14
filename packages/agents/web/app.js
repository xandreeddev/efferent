import { button, el, svg } from "./elements.js"
import { locale, selectLanguage, t } from "./locale.js"
import { renderReview } from "./review.js"

const language = document.querySelector("#language")
const main = document.querySelector("main")
const options = document.querySelector("#options")
const modal = document.querySelector("dialog")
const notice = document.querySelector("#notice")
const busy = document.querySelector("#busy")
let view
let pending = false

const paths = {
  down: "m6 9 6 6 6-6",
  x: "M6 6l12 12M6 18 18 6",
  upload: "M4 15v5h16v-5M12 3v12M7 8l5-5 5 5",
  diff: "M5 3h14v18H5Zm7 3v5M9.5 8.5h5m-5 7h5",
}

function icon(name) {
  const image = svg("svg", { class: "icon", viewBox: "0 0 24 24", "aria-hidden": true })
  image.append(svg("path", { d: paths[name] }))
  return image
}

function header() {
  document.documentElement.lang = locale
  language.value = locale
  language.setAttribute("aria-label", t("Språk", "Language"))
  const title = t("Granskning", "Review desk")
  document.title = title + " · Efferent"
  document.querySelector("#skip").textContent = t("Hoppa till innehållet", "Skip to content")
  document.querySelector("h1 span").textContent = title
}

function dialog(title, ...children) {
  const close = t("Stäng", "Close")
  const heading = el("h2", "", title)
  heading.id = "modal-title"
  const problem = el("div", "problem")
  problem.setAttribute("role", "alert")
  modal.replaceChildren(el("div", "row", heading,
    button(close, "icon-button", () => modal.close(), icon("x"))), ...children, problem)
  if (!modal.open) modal.showModal()
  else modal.querySelector(".icon-button").focus()
  modal.scrollTop = 0
}

function allowed(tag) {
  return view.actions.includes(tag)
}

function showMessage(message, reload) {
  const label = t("Hämta igen", "Reload")
  const target = modal.open ? modal.querySelector(".problem") : notice
  target.replaceChildren(message)
  if (reload) target.append(button(label, "secondary", () => request(), label))
  target.scrollIntoView({ block: "nearest" })
}

// Switching language is a GET of the same revision. The draft stays in this tab.
language.addEventListener("change", () => request(undefined, language.value))

async function request(action, nextLanguage = locale) {
  if (pending || (action && !allowed(action._tag))) return
  pending = true
  language.disabled = true
  const changing = nextLanguage !== locale
  const url = "/api/review?lang=" + nextLanguage
  const wasFocused = document.activeElement
  const paid = action?._tag === "Run"
  const controller = new AbortController()
  const { signal } = controller
  const cancel = () => controller.abort()
  const loadingText = paid ? t("Granskning pågår…", "Review running…") : t("Hämtar…", "Loading…")
  const timer = setTimeout(() => {
    if (modal.open) showMessage(loadingText, false)
    else busy.textContent = loadingText
  }, 180)
  notice.replaceChildren()
  modal.querySelector(".problem")?.replaceChildren()
  main.setAttribute("aria-busy", "true")
  main.inert = options.inert = true
  for (const child of modal.children) child.inert = !child.classList.contains("problem")
  let stop
  if (modal.open) {
    modal.addEventListener("cancel", cancel)
    if (paid) {
      stop = button(t("Stoppa granskning", "Stop review"), "secondary", cancel, t("Stoppa granskning", "Stop review"))
      modal.append(stop)
      stop.focus()
    }
  }
  let focus
  try {
    let response = await fetch(url, action ? {
      method: "POST", signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...action, revision: view.revision }),
    } : { signal })
    const stale = response.status === 409
    // A competing tab advanced the session. Never replay a stale action.
    if (stale) response = await fetch(url, { signal })
    const body = await response.json()
    if (!response.ok) {
      showMessage(body.error, !modal.open)
      return
    }
    if (body._tag !== "Review") throw new Error("Unexpected view")
    const sameStep = !action && view?.revision === body.revision
    if (changing) {
      selectLanguage(nextLanguage)
      header()
    }
    view = body
    modal.close()
    renderReview({ view, request, dialog, allowed, main, options, modal, icon, keepDraft: changing && sameStep })
    if (action) focus = main
    if (stale) showMessage(t("Granskningen ändrades. Här är den senaste rapporten.", "The review changed. Showing the latest report."), false)
  } catch {
    if (signal.aborted) {
      modal.close()
      focus = main
      showMessage(paid ? t("Väntan avbröts. Skickade anrop kan fortfarande kosta pengar. Kontrollera loggarna innan du försöker igen.",
        "Stopped waiting. Calls already sent can still incur charges. Check the records before trying again.") : t("Avbrutet.", "Request cancelled."), true)
    } else {
      showMessage(t("Det gick inte att hämta granskningen. Kolla anslutningen.", "Could not load the review. Check your connection."), !modal.open)
    }
  } finally {
    pending = false
    language.disabled = false
    language.value = locale
    clearTimeout(timer)
    modal.removeEventListener("cancel", cancel)
    stop?.remove()
    busy.replaceChildren()
    main.removeAttribute("aria-busy")
    main.inert = options.inert = false
    for (const child of modal.children) child.inert = false
    if (focus) {
      focus.focus({ preventScroll: true })
      main.querySelector("article")?.scrollIntoView({ block: "nearest" })
    } else wasFocused.focus({ preventScroll: true })
  }
}

header()
request()
