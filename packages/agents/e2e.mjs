// Exercise the real transport without credentials, external assets or a persistent profile.
import assert from "node:assert/strict"
import { tmpdir } from "node:os"
import { Effect, Layer } from "effect"
import { chromium } from "playwright"
import { hostKernel, serve } from "./src/http.adapter.ts"
import { localReviews } from "./src/reviewer.adapter.ts"

const usage = { calls: 0, input: 0, cached: 0, output: 0, cost: 0 }
const note = "<b>literal report text</b>"
const interim = {
  run: "in-progress", repo: "example/garden", number: 12, at: { source: "head", sha: "a".repeat(40), base: "b".repeat(40) },
  toolsVersion: "tools", promptVersion: "prompt", model: "example", hostTools: [],
  limits: { readTokens: null, replayThinking: true }, effort: { find: "default", check: "default" },
  focus: "groups", finder: "candidates", vote: false, complete: false, verify: true,
  changedFiles: 1, packedFiles: 1, wallMs: 1, turnsAsked: 1, turns: [], checks: [], groups: [],
  ungrouped: [], notes: [note], findings: [], buckets: [], verdicts: [], reported: [], unsettled: [],
  stages: { find: usage, verify: usage }, usage,
}

const check = async (browser, origin, width) => {
  const phone = width < 400
  const page = await browser.newPage({
    locale: "sv-SE", viewport: { width, height: 840 }, reducedMotion: "reduce", hasTouch: phone, isMobile: phone,
  })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on("pageerror", (e) => errors.push(e.message))
  page.on("console", (log) => { if (log.type() === "error") errors.push(log.text()) })
  page.on("request", (req) => { if (!req.url().startsWith(origin + "/")) errors.push(req.url()) })
  const fits = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  const press = (name) => page.getByRole("button", { name, exact: true }).click()
  await page.goto(origin + "/review?lang=en")
  await page.getByText("src/shipping.ts:2").waitFor()
  assert.equal(await page.getByRole("button", { name: "Run review" }).count(), 0)
  await fits()
  await press("Check a diff")
  await page.fill("#data", "--- a/tests/x.test.ts\n+++ b/tests/x.test.ts\n@@ -0,0 +1 @@\n+test.only('sum', sum)\n")
  await press("Check diff")
  await page.getByText("tests/x.test.ts:1").waitFor()
  assert.equal(await page.locator("pre").innerText(), "test.only('sum', sum)")
  await press("Check a diff")
  await page.fill("#data", "--- a/tests/x.test.ts\n+++ b/tests/x.test.ts\n@@ -0,0 +1 @@\n+test.only('sum', sum)\n" +
    "--- a/total.ts\n+++ b/total.ts\n@@ -0,0 +1,5 @@\n+<<<<<<< a\n+3\n+=======\n+4\n+>>>>>>> b\n")
  await press("Check diff")
  await page.getByLabel("Severity", { exact: true }).selectOption("medium")
  assert.equal(await page.locator(".filter-count").innerText(), "Showing 1 of 2 findings")
  for (const [language, severity, count] of [
    ["sv", "Allvarlighetsgrad", "Visar 1 av 2 fynd"],
    ["en", "Severity", "Showing 1 of 2 findings"],
  ]) {
    await page.selectOption("#language", language)
    assert.equal(await page.getByLabel(severity, { exact: true }).inputValue(), "medium")
    assert.equal(await page.locator(".filter-count").innerText(), count)
    assert.deepEqual(await page.locator(".findings details:visible .path").allInnerTexts(), ["tests/x.test.ts:1"])
    assert.deepEqual(await page.locator(".findings details[hidden] .path").allTextContents(), ["total.ts:1"])
    await fits()
  }
  await page.getByLabel("Path", { exact: true }).fill("total")
  await page.getByText("No findings match these filters.").waitFor()
  await press("Reset filters")
  assert.equal(await page.locator(".findings details:visible").count(), 2)
  await fits()
  await press("Import report")
  await page.locator("input[type=file]").setInputFiles({
    name: "review.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(interim)),
  })
  await page.waitForFunction(() => document.querySelector("#data")?.value.includes("example/garden"))
  await press("Inspect report")
  await page.getByText(note, { exact: true }).waitFor()
  assert.equal(await page.locator(".notes b").count(), 0)
  assert.equal(await page.locator(".findings details").count(), 0)
  await fits()
  await press("Load example")
  await page.getByText("src/shipping.ts:2").waitFor()
  // Simulate a long-running provider at the browser boundary. The server
  // stays offline and neither POST can reach it.
  await page.addInitScript(() => {
    const request = window.fetch
    window.fetch = async (target, options) => {
      if (new URL(target, location.href).pathname !== "/api/review") return request(target, options)
      if (options?.method === "POST") return new Promise((_, reject) => {
        options.signal.addEventListener("abort", () => reject(options.signal.reason))
      })
      const response = await request(target, options)
      const page = await response.json()
      return Response.json({ ...page, actions: [...page.actions, "Run"] })
    }
  })
  await page.reload()
  for (const key of ["Escape", "Enter"]) {
    await press("Run review")
    await page.getByLabel("GitHub repository").fill("example/garden")
    await page.getByLabel("Pull request number").fill("12")
    await page.getByRole("button", { name: /Run paid review/ }).click()
    await page.getByRole("button", { name: "Stop review" }).waitFor()
    assert.equal(await page.evaluate(() => document.activeElement.textContent), "Stop review")
    await page.keyboard.press(key)
    await page.locator("dialog").waitFor({ state: "hidden" })
    await page.getByText(/incur charges/).waitFor()
  }
  assert.deepEqual(errors, [])
  await page.close()
  console.log("Review desk passed in Chromium at " + width + "px")
}

const offline = localReviews({ enabled: false, model: "claude", maxCost: 1 }, tmpdir(), {})
await Effect.runPromise(Effect.gen(function* () {
  const port = yield* serve(0)
  yield* Effect.tryPromise(async () => {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined })
    try {
      for (const width of [1366, 768, 375]) await check(browser, "http://127.0.0.1:" + port, width)
    } finally {
      await browser.close()
    }
  })
}).pipe(Effect.scoped, Effect.provide(Layer.merge(hostKernel, offline))))
