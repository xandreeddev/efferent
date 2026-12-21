import { expect, test } from "bun:test"
import { tmpdir } from "node:os"
import { Effect, Layer } from "effect"
import { hostKernel, serve } from "./http.adapter.js"
import { localReviews } from "./reviewer.adapter.js"

const offline = Layer.merge(hostKernel, localReviews({ enabled: false, model: "claude", maxCost: 1 }, tmpdir(), {}))
const browser = (origin: string) => {
  const url = origin + "/api/review"
  const get = (cookie = "") => fetch(url, { headers: { cookie } })
  const post = (cookie: string, command: unknown, from = origin) => fetch(url, {
    method: "POST",
    headers: { origin: from, "content-type": "application/json", cookie },
    body: JSON.stringify(command),
  })
  return { get, post }
}
const run = (check: (origin: string) => Promise<void>) =>
  Effect.runPromise(Effect.gen(function* () {
    const port = yield* serve(0)
    yield* Effect.promise(() => check("http://127.0.0.1:" + port))
  }).pipe(Effect.scoped, Effect.provide(offline)))
const session = (response: Response) => {
  expect(response.status).toBe(200)
  const cookie = response.headers.get("set-cookie") ?? ""
  expect(cookie).toContain("HttpOnly")
  expect(cookie).toContain("SameSite=Strict")
  return cookie.split(";")[0]!
}

test("HTTP sessions isolate browsers, enforce allowed actions and reject stale, cross-origin or oversized requests", () =>
  run(async (origin) => {
    for (const path of ["/", "/review", "/app.js", "/style.css", "/mark.svg"]) {
      const file = await fetch(origin + path)
      expect(file.status).toBe(200)
      expect(file.headers.get("content-security-policy")).toContain("frame-ancestors 'none'")
      expect((await file.text()).length).toBeGreaterThan(0)
    }
    expect((await fetch(origin + "/src/main.ts")).status).toBe(404)
    const link = { headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } }
    for (const path of ["/", "/review"]) expect((await fetch(origin + path, link)).status).toBe(200)
    expect((await fetch(origin + "/api/review", link)).status).toBe(403)
    const review = browser(origin)
    const first = await review.get()
    const cookie = session(first)
    const other = session(await review.get())
    expect(cookie).not.toBe(other)
    const { revision } = await first.json() as { revision: string }
    const command = { _tag: "Diff", revision, diff: patch("test.only('one', sum)") }
    expect((await review.post("", command)).status).toBe(409)
    expect((await review.post(other, command)).status).toBe(409)
    expect((await review.post(cookie, command, "https://example.org")).status).toBe(403)
    expect((await review.post(cookie, { ...command, endpoint: "https://example.org" })).status).toBe(400)
    expect((await review.post(cookie, { ...command, diff: "x".repeat(5_000_000) })).status).toBe(413)
    const changed = await review.post(cookie, command)
    expect(changed.status).toBe(200)
    expect((await review.post(cookie, command)).status).toBe(409)
    expect(await (await review.get(cookie)).json()).toEqual(await changed.json())
    expect(await (await review.get(other)).json()).toMatchObject({ report: { source: "example" } })
  }))

const patch = (line: string) => [
  "diff --git a/test/cart.test.ts b/test/cart.test.ts", "--- a/test/cart.test.ts", "+++ b/test/cart.test.ts",
  "@@ -1 +1 @@", "-test('one', sum)", "+" + line, "",
].join("\n")

test("review desk runs real offline turns, refuses live or malformed requests, and replaces all earlier findings", () =>
  run(async (origin) => {
    const review = browser(origin)
    const first = await review.get()
    const cookie = session(first)
    const demo = await first.json() as { revision: string }
    expect(demo).toMatchObject({
      _tag: "Review", actions: ["Example", "Inspect", "Diff"],
      report: { source: "example", cost: 0, checks: 1, findings: [{ path: "src/shipping.ts", status: "confirmed" }] },
    })
    for (const [query, locale] of [["", "sv"], ["?lang=en", "en"]] as const) {
      const language = await fetch(origin + "/api/review" + query, {
        headers: { cookie, "accept-language": "en;q=0.1,sv-SE;q=0.8" },
      })
      expect(language.headers.get("content-language")).toBe(locale)
      expect(await language.json()).toMatchObject({ locale, revision: demo.revision, report: { source: "example" } })
    }
    const send = (request: object) => review.post(cookie, { revision: demo.revision, ...request })
    expect((await send({ _tag: "Run", repo: "example/store", number: 42 })).status).toBe(403)
    expect((await send({ _tag: "Inspect", report: "{}" })).status).toBe(422)
    expect((await send({ _tag: "Diff", diff: "text" })).status).toBe(422)
    expect((await send({ _tag: "Diff", diff: "å".repeat(140000) })).status).toBe(413)
    expect(await (await review.get(cookie)).json()).toEqual(demo)
    const found = await send({ _tag: "Diff", diff: patch("test.only('one', sum)") })
    expect(found.status).toBe(200)
    const changed = await found.json() as { revision: string }
    expect(changed).toMatchObject({ report: {
      source: "diff", cost: 0, findings: [{ path: "test/cart.test.ts", status: "unverified", line: 1 }],
    } })
    const clean = await review.post(cookie, { revision: changed.revision, _tag: "Diff", diff: patch("test('two', sum)") })
    expect(await clean.json()).toMatchObject({ report: { findings: [], risk: "unknown" } })
    // A stale duplicate cookie before the live one still resolves the active session.
    const cookieName = cookie.split("=")[0]!
    const withStaleFirst = await review.get(`${cookieName}=stale-token; ${cookie}`)
    expect(withStaleFirst.status).toBe(200)
    expect(withStaleFirst.headers.get("set-cookie")).toBeNull()
  }))
