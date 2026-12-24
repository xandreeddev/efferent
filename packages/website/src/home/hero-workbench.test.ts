import { afterEach, describe, expect, test } from "bun:test"
import { Option } from "effect"
import { createHeroWorkbench } from "./hero-workbench.ts"
import type { HeroWorkbenchController } from "./hero-workbench.ts"

const active: Array<HeroWorkbenchController> = []
afterEach(async () => {
  await Promise.all(active.splice(0).map((wb) => wb.dispose()))
})

describe("landing page HeroWorkbench controller", () => {
  test("seeds turn 1 with progressive skill unlocking and swaps live between nativeStepBackend and promiseForeignStepBackend without losing state", async () => {
    const wb = await createHeroWorkbench({ stepDelayMs: 0 })
    active.push(wb)

    const initial = await wb.snapshot()
    expect(initial.turnCount).toBe(1)
    expect(initial.items.map((i) => [i.kind, i.text])).toEqual([
      ["user", "How far is 5 km in miles?"],
      ["tool", "loadSkill"],
      ["tool", "convert"],
      ["assistant", "5 km is 3.1 mi."],
    ])
    expect(initial.meteredCalls).toBe(2)
    expect(initial.meteredTokens).toBeGreaterThan(0)

    // Swap StepBackend live from nativeStepBackend to promiseForeignStepBackend!
    await wb.setToggles({ engine: "foreign" })
    const turn2 = await wb.send("Show a table of squares to 4.")
    expect(turn2.turnCount).toBe(2)
    expect(turn2.cacheStable).toBe(true)
    expect(turn2.views.map((v) => [v.id, v.view._tag === "Table" ? v.view.title : ""])).toEqual([
      ["squares", "Squares to 4"],
    ])

    // Write a file in the workspace skill under autoApprove = true:
    const turn3 = await wb.send("Write notes/run.md: 5 km is 3.1 miles.")
    expect(turn3.files.map((f) => f.path)).toEqual(["notes/roadmap.md", "notes/run.md"])
    expect(turn3.files.find((f) => f.path === "notes/run.md")?.text).toBe("5 km is 3.1 miles.")
  })

  test("toggling autoApprove off pauses writeFile for an interactive user decision, and pointer clipping toggles statelessly", async () => {
    const wb = await createHeroWorkbench({ stepDelayMs: 0, seedTurn: false })
    active.push(wb)

    // Pointer clipping ON: lookup returns 350+ chars, clipped to preview + pointer note
    const pointedSnap = await wb.send("Look up tides.")
    expect(pointedSnap.items.at(-1)?.text).toContain("I was sent the first")

    // Toggle autoApprove OFF: writing a file now pauses on Approval.ask
    await wb.setToggles({ autoApprove: false })
    const writePromise = wb.send("Write notes/todo.md: check approvals")
    // Wait briefly for loadSkill -> writeFile -> Approval.ask
    for (let i = 0; i < 40; i += 1) {
      const snap = await wb.snapshot()
      if (Option.isSome(snap.pendingApproval)) break
      await new Promise((r) => setTimeout(r, 5))
    }
    const waiting = await wb.snapshot()
    expect(Option.isSome(waiting.pendingApproval)).toBe(true)

    await wb.decideApproval({ _tag: "Refused" })
    const finished = await writePromise
    expect(finished.files.map((f) => f.path)).toEqual(["notes/roadmap.md"])
    expect(finished.items.some((i) => i.kind === "tool" && i.text === "writeFile" && i.failed)).toBe(true)
  })
})
