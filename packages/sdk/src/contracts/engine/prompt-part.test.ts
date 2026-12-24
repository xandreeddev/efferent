import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { Tool } from "effect/ai"
import {
  activePromptPartsNote,
  definePromptPart,
  LoadPromptPart,
  memoryWrapperConformance,
  noPromptPartNamed,
  promptPartCatalogue,
  PromptPartId,
  promptParts,
  promptPartsReloadNote,
} from "../../index.js"

const proofs = definePromptPart({
  id: "proofs",
  summary: "Step-by-step proof rubric and counterexample checks.",
  instructions: "Cite the definition or lemma used at each step.",
  match: ({ request }) => /\bprove\b/i.test(request),
})

const hints = definePromptPart({
  id: "socratic-hints",
  summary: "Nudging Socratic hints when a learner is stuck.",
  instructions: "Ask one guiding question without revealing the answer.",
})

describe("progressive prompt parts (ADR 0053)", () => {
  test("promptPartCatalogue names every prompt part in fixed words", () => {
    expect(promptPartCatalogue([proofs, hints])).toBe(
      [
        "You have prompt parts: detailed instructions you are not given until needed. Parts matching this request may appear in a host note; call loadPromptPart with a part's name whenever you need another part's instructions.",
        "- proofs: Step-by-step proof rubric and counterexample checks.",
        "- socratic-hints: Nudging Socratic hints when a learner is stuck.",
      ].join("\n"),
    )
  })

  test("loadPromptPart says what loading gives and describes its part parameter", () => {
    expect(Tool.getDescription(LoadPromptPart)).toBe(
      "Load a prompt part: returns that part's instructions so you can follow them in this conversation. Call loadPromptPart before you handle a topic a prompt part covers when its instructions are not already shown. Loading one again returns its instructions again.",
    )
    expect(Tool.getJsonSchema(LoadPromptPart)).toEqual({
      type: "object",
      properties: {
        part: { type: "string", description: "The prompt part's name." },
      },
      required: ["part"],
      additionalProperties: true,
    })
  })

  test("an unknown prompt part's failure names what was asked for and clips long names", () => {
    expect(noPromptPartNamed("geometry", [proofs, hints])).toBe(
      'No prompt part is named "geometry". The prompt parts are: proofs, socratic-hints.',
    )
    const longName = "x".repeat(70)
    expect(noPromptPartNamed(longName, [proofs])).toBe(
      `No prompt part is named "${"x".repeat(64)}" [… 6 characters clipped]. The prompt parts are: proofs.`,
    )
  })

  test("activePromptPartsNote frames matching parts as a host note in fixed words", () => {
    expect(activePromptPartsNote([proofs, hints])).toBe(
      [
        "[Host note: these prompt parts apply to this request: proofs, socratic-hints. Follow their instructions.]",
        "## proofs\nCite the definition or lemma used at each step.",
        "## socratic-hints\nAsk one guiding question without revealing the answer.",
      ].join("\n\n"),
    )
  })

  test("promptPartsReloadNote names compacted parts in fixed words", () => {
    expect(promptPartsReloadNote([PromptPartId.make("proofs"), PromptPartId.make("socratic-hints")])).toBe(
      "[Host note: these prompt parts were loaded earlier, and their instructions are no longer in this conversation: proofs, socratic-hints. Call loadPromptPart again with a part's name to read its instructions.]",
    )
  })

  test("promptParts(...).withMemory passes memoryWrapperConformance", async () => {
    const bundle = promptParts(
      definePromptPart({
        id: "always-on",
        summary: "Always active for wrapper check.",
        instructions: "Follow concise steps.",
        match: () => true,
      }),
    )
    const checks = memoryWrapperConformance({
      name: "promptParts",
      wrap: (inner) => bundle.withMemory(inner),
    })
    for (const check of checks) {
      const res = await Effect.runPromise(Effect.option(Effect.flip(check.run)))
      expect([check.id, Option.isNone(res)]).toEqual([check.id, true])
    }
  })
})
