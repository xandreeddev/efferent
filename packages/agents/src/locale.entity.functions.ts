import type { Locale } from "./locale.entity.js"
import type { RequestRefused } from "./screen.entity.js"

/** Language is a read preference. It never grants access to a session or adds a turn. */
export const preferredLocale = (header: string, fallback: Locale): Locale => {
  let language = fallback
  let best = 0
  for (const item of header.split(",")) {
    const match = /^(en|sv)(?:-[a-z0-9-]+)?(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(item.trim())
    const quality = Number(match?.[2] ?? "1")
    if (match && quality > best) {
      best = quality
      language = match[1]!.toLowerCase() === "en" ? "en" : "sv"
    }
  }
  return language
}

const errors = {
  400: "Ogiltig begäran om granskning.",
  403: "Använd appens egen sida för att skicka en begäran.",
  409: "Sidan har ändrats. Hämta den senaste versionen.",
  413: "Underlaget för granskningen är för stort.",
  422: "Kontrollera uppgifterna och försök igen.",
  502: "Granskningen misslyckades. Kontrollera åtkomsten till ändringen och inställningarna för granskaren.",
  503: "Tjänsten är inte tillgänglig just nu.",
}

export const errorText = ({ status, message }: RequestRefused, language: Locale) => {
  if (language === "en") return message
  if (message === "Live review is disabled.") return "Livegranskning är avstängd."
  if (message === "Your session expired. Reload the page.") return "Sessionen har gått ut. Ladda om sidan."
  if (message === "Another turn is running. Please reload.") return "En annan granskning pågår. Ladda om sidan."
  if (message === "The review timed out. Check the records before trying again.") return "Tidsgränsen för granskningen har nåtts. Kontrollera loggarna innan du försöker igen."
  if (status === 422 && message.startsWith("Expected a review.json")) return "Välj en review.json från den här versionen av granskaren."
  const line = /unified diff at line (\d+)/.exec(message)
  if (line) return "Fel i diffen på rad " + line[1] + ". Ta med filhuvuden och alla rader i varje ändringsblock."
  if (status === 422 && /diff|patch|hunks/.test(message)) return "Ange en komplett diff med filhuvuden och en unik relativ sökväg för varje fil."
  return errors[status]
}
