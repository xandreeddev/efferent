import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { Effect, Exit, Layer, Option, Schema, ScopedCache } from "effect"
import { kernel, Sessions } from "@xandreed/core"
import { erasableInProcessJournal, JournalErasure, sessions } from "@xandreed/sdk"
import { currentPage, inspect, startPage } from "./agents.usecase.js"
import { ReviewAction } from "./desk.entity.js"
import { RequestRefused } from "./screen.entity.js"
import { errorText, preferredLocale } from "./locale.entity.functions.js"
import type { Locale } from "./locale.entity.js"
import type { Reviewer } from "./reviewer.port.js"

export const hostKernel = sessions().pipe(Layer.provideMerge(erasableInProcessJournal()), Layer.provideMerge(kernel()))

const unavailable = new RequestRefused({ status: 503, message: "The service is unavailable." })
const invalid = new RequestRefused({ status: 400, message: "Invalid review request." })
const forbidden = new RequestRefused({ status: 403, message: "Use the local page to send a request." })
const tooLarge = new RequestRefused({ status: 413, message: "The review input exceeds the size limit." })
const missing = new RequestRefused({ status: 409, message: "Your session expired. Reload the page." })

const readBody = (request: IncomingMessage, max: number) => Effect.tryPromise({
  try: async () => {
    const chunks: Array<Buffer> = []
    let size = 0
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      const bytes = Buffer.from(chunk)
      size += bytes.length
      if (size > max) return Option.none<string>()
      chunks.push(bytes)
    }
    return Option.some(Buffer.concat(chunks).toString("utf8"))
  },
  catch: () => invalid,
}).pipe(Effect.flatMap(Option.match({ onSome: Effect.succeed, onNone: () => Effect.fail(tooLarge) })))

const post = Effect.fnUntraced(function* (id: import("@xandreed/core").SessionId, request: IncomingMessage, locale: Locale) {
  if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") return yield* Effect.fail(invalid)
  const raw = yield* readBody(request, 5_000_000)
  const action = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ReviewAction))(raw, { onExcessProperty: "error" }).pipe(Effect.mapError(() => invalid))
  if (action._tag === "Inspect" && Buffer.byteLength(action.report) > 2_097_152) return yield* Effect.fail(tooLarge)
  if (action._tag === "Diff" && Buffer.byteLength(action.diff) > 262_144) return yield* Effect.fail(tooLarge)
  return yield* inspect(id, action, locale)
})

const files = new Map([
  ["/", ["index.html", "text/html"] as const],
  ["/review", ["index.html", "text/html"] as const],
  ["/elements.js", ["elements.js", "text/javascript"] as const],
  ["/locale.js", ["locale.js", "text/javascript"] as const],
  ["/review.js", ["review.js", "text/javascript"] as const],
  ["/app.js", ["app.js", "text/javascript"] as const],
  ["/style.css", ["style.css", "text/css"] as const],
  ["/mark.svg", ["mark.svg", "image/svg+xml"] as const],
])

const send = (res: ServerResponse, status: number, body: unknown) => {
  if (!res.destroyed && !res.writableEnded) {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
    res.end(JSON.stringify(body))
  }
}

// Only cookies minted by this process can select an existing session. A missing
// POST never initializes a session, so it cannot replay a previous command.
const browserSessions = Effect.fnUntraced(function* () {
  const all = yield* Sessions
  const erase = yield* JournalErasure
  return yield* ScopedCache.make({
    capacity: 32, timeToLive: "4 hours",
    lookup: (_token: string) => Effect.gen(function* () {
      const id = yield* Effect.acquireRelease(all.create({ owner: "browser-review" }), (id) =>
        erase.erase(id).pipe(Effect.ignore({ log: "Warn", message: "Could not retire a browser session" })))
      yield* startPage(id)
      return id
    }),
  })
})

const route = (cache: Effect.Success<ReturnType<typeof browserSessions>>, req: IncomingMessage, res: ServerResponse) => {
  const [path = "", query] = (req.url ?? "").split("?", 2)
  // WebKit can replace Accept-Language with the device language even on a same-origin fetch.
  const choice = new URLSearchParams(query).get("lang")
  const locale = choice === "en" || choice === "sv"
    ? choice : preferredLocale(req.headers["accept-language"] ?? "", "en")
  const deny = (error: RequestRefused) => Effect.sync(() => send(res, error.status, { error: errorText(error, locale) }))
  const notFound = () => send(res, 404, { error: locale === "sv" ? "Sidan finns inte." : "No such route." })
  res.setHeader("vary", "Accept-Language")
  res.setHeader("content-language", locale)
  return Effect.gen(function* () {
    const port = req.socket.localPort
    const host = req.headers.host
    if (host !== "127.0.0.1:" + port && host !== "localhost:" + port) return yield* Effect.fail(forbidden)
    if (req.method === "POST" && req.headers.origin !== "http://" + host) return yield* Effect.fail(forbidden)
    // A link in the README may open the static shell. It cannot load session data or submit an action.
    const navigation = req.method === "GET" && (path === "/" || path === "/review") &&
      req.headers["sec-fetch-mode"] === "navigate" && req.headers["sec-fetch-dest"] === "document"
    if (req.headers["sec-fetch-site"] === "cross-site" && !navigation) return yield* Effect.fail(forbidden)
    const file = files.get(path)
    if (req.method === "GET" && file) {
      const bytes = yield* Effect.tryPromise({
        try: () => readFile(new URL("../web/" + file[0], import.meta.url)),
        catch: () => unavailable,
      })
      res.writeHead(200, { "content-type": file[1] + "; charset=utf-8" })
      res.end(bytes)
      return
    }
    if (path !== "/api/review" || (req.method !== "GET" && req.method !== "POST")) {
      notFound()
      return
    }
    const name = "efferent_review_" + port + "="
    const cookie = (req.headers.cookie ?? "").split(";").map((part) => part.trim()).find((part) => part.startsWith(name))
    const cached = cookie ? yield* ScopedCache.getOption(cache, cookie.slice(name.length)) : Option.none()
    if (Option.isNone(cached) && req.method !== "GET") return yield* Effect.fail(missing)
    const id = yield* Option.match(cached, {
      onSome: Effect.succeed,
      onNone: () => Effect.gen(function* () {
        const token = randomUUID()
        const created = yield* ScopedCache.get(cache, token)
        res.setHeader("set-cookie", name + token + "; Path=" + path + "; HttpOnly; SameSite=Strict; Max-Age=14400")
        return created
      }),
    })
    const body = yield* (req.method === "GET" ? currentPage(id, locale) : post(id, req, locale))
    send(res, 200, body)
  }).pipe(
    Effect.catchTag("RequestRefused", deny),
    Effect.catchTag("SessionRefused", () => deny(new RequestRefused({ status: 409, message: "Another turn is running. Please reload." }))),
    Effect.catch(() => deny(unavailable)),
  )

}

/** Only a local browser can reach this host. */
export const serve = Effect.fn("agents.serve")(function* (port: number) {
  const cache = yield* browserSessions()
  const run = Effect.runCallbackWith(yield* Effect.context<Sessions | Reviewer>())
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    res.setHeader("cache-control", "no-store")
    res.setHeader("x-content-type-options", "nosniff")
    res.setHeader("referrer-policy", "no-referrer")
    res.setHeader("content-security-policy", "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'self'")
    const interrupt = run(route(cache, req, res), {
      onExit: (exit) => {
        if (Exit.isFailure(exit)) send(res, 500, { error: res.getHeader("content-language") === "sv" ? "Begäran kunde inte slutföras." : "The request could not be completed." })
      },
    })
    res.once("close", () => { if (!res.writableEnded) interrupt() })
  })
  return yield* Effect.acquireRelease(
    Effect.callback<number, RequestRefused>((resume) => {
      server.once("error", () => resume(Effect.fail(unavailable)))
      server.listen(port, "127.0.0.1", () => {
        const address = server.address()
        resume(address && typeof address !== "string" ? Effect.succeed(address.port) : Effect.fail(unavailable))
      })
    }),
    () => Effect.callback<void>((resume) => {
      server.close(() => resume(Effect.void))
      server.closeAllConnections()
    }),
  )
})
