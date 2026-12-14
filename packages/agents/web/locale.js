// The choice belongs to the viewer. Two tabs can follow the same review in different languages.
const supported = (tag) => /^(sv|en)(?:-|$)/i.exec(tag ?? "")?.[1].toLowerCase()
const key = "efferent.locale"
const query = new URLSearchParams(location.search)
function preferred() {
  const explicit = supported(query.get("lang"))
  if (explicit) return explicit
  try {
    const saved = supported(localStorage.getItem(key))
    if (saved) return saved
  } catch {
    // Storage can be blocked in a private browser.
  }
  return navigator.languages.map(supported).find(Boolean) ?? "en"
}
export let locale = preferred()
export const t = (swedish, english) => locale === "en" ? english : swedish

export function selectLanguage(next) {
  locale = supported(next) ?? locale
  try {
    localStorage.setItem(key, locale)
  } catch {
    // Keep an explicit URL and language links for browsers without storage.
  }
  const url = new URL(location.href)
  url.searchParams.set("lang", locale)
  history.replaceState(null, "", url)
}
