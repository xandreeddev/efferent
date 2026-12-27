// Lesson 22 on the page's runtime, with Echo: pins every claim 22-enterprise-sdk.mdx
// makes — read-only lookupCharge without asking, raw 16-digit card refusal by
// pciGuard, repair note from triageFlow (`P.gt(0)`), progressive
// `refund-checklist` prompt part matched on "refund" while keeping system
// cache-identical, enforced floor criticalToolApproval on issueRefund (both
// Approved and Refused), all 7 kit checks (`capabilityConformance` +
// `flowConformance`) leaving zero chat/journal traces, controls, and all 3
// experiments.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Option, Result } from "effect"
import { dataOf } from "@xandreed/core"
import { APPROVAL_REFUSED, decidedEvent } from "@xandreed/sdk"
import type { Decision } from "@xandreed/sdk"
import { emptyChat, hear, questionsWaiting, sent } from "../../chat-model.ts"
import type { ChatBoard, ChatRow } from "../../chat-model.ts"
import { kitLine } from "../../lesson.ts"
import { loadEcho } from "../../models/mock.ts"
import { LessonRuntime } from "../../runtime.ts"
import type { Trace } from "../../runtime.ts"
import { enterpriseSdk } from "./lesson.ts"

setDefaultTimeout(60_000)

const SOURCES: Record<string, string> = Object.fromEntries(
  enterpriseSdk.files.map((file) => [file.id, file.defaultText]),
)

const applied = (id: string, sources = SOURCES) => {
  const experiment = enterpriseSdk.experiments[id]!
  return { ...sources, [experiment.file]: Option.getOrThrow(experiment.apply(sources[experiment.file] ?? "")) }
}

const opened: Array<LessonRuntime> = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((runtime) => runtime.dispose()))
})

type Question = Extract<Trace, { readonly _tag: "Asking" }>
const told = (row: ChatRow) => `${row.kind}${row.seq === undefined ? "*" : ""}: ${row.text}`

const openPage = async (sources = SOURCES) => {
  const runtime = await LessonRuntime.create(enterpriseSdk)
  opened.push(runtime)
  runtime.setModel(loadEcho())
  const heard: Array<Trace> = []
  let board: ChatBoard = emptyChat
  runtime.onTrace((trace) => {
    heard.push(trace)
    board = hear(board, trace, runtime.conversation)
  })
  const built = await runtime.start(sources)
  const until = <T extends Trace>(match: (trace: Trace) => trace is T) =>
    new Promise<T>((resolve) => {
      const stop = runtime.onTrace((trace) => {
        if (match(trace)) {
          stop()
          resolve(trace)
        }
      })
    })
  const isQuestion = (trace: Trace): trace is Question => trace._tag === "Asking"
  const isEnd = (trace: Trace): trace is Trace =>
    trace._tag === "Reply" || trace._tag === "Failed" || trace._tag === "Ended"
  const send = (text: string) => {
    board = sent(board, text)
    runtime.send(text)
  }
  const say = async (text: string) => {
    const done = until(isEnd)
    send(text)
    await done
  }
  const ask = async (text: string): Promise<Question> => {
    const question = until(isQuestion)
    send(text)
    return question
  }
  const answer = async (id: string, decision: Decision) => {
    const done = until(isEnd)
    runtime.decide(id, decision)
    await done
  }
  const replies = () => heard.flatMap((t) => (t._tag === "Reply" ? [t.text] : []))
  const prompts = () => heard.flatMap((t) => (t._tag === "Prompt" ? [t] : []))
  const questions = () => heard.flatMap((t) => (t._tag === "Asking" ? [t] : []))
  const rows = () => board.rows.map(told)
  const decisions = async () =>
    (await runtime.journal())
      .flatMap((ev) => Option.toArray(dataOf(decidedEvent, ev)))
      .map((d) => [d.action, d.detail, d.decision._tag])
  return { runtime, heard, built, send, say, ask, answer, replies, prompts, questions, rows, decisions, board: () => board }
}

describe("lesson 22 on the page (enterprise SDK, Echo)", () => {
  test("Step 2 walk: lookupCharge runs without asking, raw 16-digit card is refused by pciGuard and repaired by triageFlow, enforced floor gates issueRefund on Approval (Approve & Refuse), and Run kit passes all 7 checks without touching chat state", async () => {
    const page = await openPage()
    expect(page.built).toEqual({ _tag: "Built" })

    // 1. Read-only lookupCharge (`risk: "read"`) asks nobody.
    await page.say("Look up Ana's charge.")
    expect(page.questions()).toEqual([])
    expect(page.replies()).toEqual(["Charge ch_tok_4242 for Ana is $49 (paid)."])

    // Turn 1 did NOT mention "refund", so `refund-checklist` was not loaded at the tail.
    const turn1Prompt = page.prompts()[0]!
    expect(turn1Prompt.messages[0]?.text).toContain(
      "Never repeat raw card numbers in answers. Refer to charges only by ch_tok_ tokens.",
    )
    expect(turn1Prompt.messages.some((m) => m.text.includes("## refund-checklist"))).toBe(false)

    // 2. Refund with raw 16-digit card number: refused by pciGuard -> repaired by triageFlow -> gated by enforced floor!
    const q1 = await page.ask("Refund card 4111222233334242 for Ana.")
    expect(q1).toEqual({
      _tag: "Asking",
      id: "question-1",
      action: "issueRefund",
      detail: 'issueRefund({"token":"ch_tok_4242","amountUsd":49})',
    })
    expect(questionsWaiting(page.board())).toBe(1)
    await page.answer(q1.id, { _tag: "Approved" })
    expect(questionsWaiting(page.board())).toBe(0)
    expect(page.replies().at(-1)).toBe("Refunded $49 on ch_tok_4242 for Ana.")

    // Verify turn 2 prompts: system prompt stayed byte-identical to turn 1, `refund-checklist` auto-matched at tail,
    // and call 2 of turn 2 carried pciGuard's refusal + triageFlow's repair note!
    const turn2Prompts = page.prompts().filter((p) => p.turn === 2)
    expect(turn2Prompts).toHaveLength(4)
    expect(turn2Prompts[0]?.messages[0]?.text).toBe(turn1Prompt.messages[0]?.text)
    expect(turn2Prompts[0]?.messages.some((m) => m.text.includes("## refund-checklist"))).toBe(true)
    expect(
      turn2Prompts[1]?.messages.some(
        (m) => m.role === "tool" && m.text.includes("PCI guard: raw card digits are blocked."),
      ),
    ).toBe(true)
    expect(turn2Prompts[1]?.messages.at(-1)?.text).toContain("[Host note: A tool call was refused.")

    // 3. Refund Sam's tokenized charge and press Refuse when the enforced floor asks.
    const q2 = await page.ask("Refund ch_tok_9876.")
    expect([q2.action, q2.detail]).toEqual(["issueRefund", 'issueRefund({"token":"ch_tok_9876","amountUsd":18})'])
    await page.answer(q2.id, { _tag: "Refused" })
    expect(page.replies().at(-1)).toBe("I did not issue the refund: you did not approve it.")
    expect(page.rows().some((r) => r.includes(JSON.stringify(APPROVAL_REFUSED)))).toBe(true)
    expect(await page.decisions()).toEqual([
      ["issueRefund", 'issueRefund({"token":"ch_tok_4242","amountUsd":49})', "Approved"],
      ["issueRefund", 'issueRefund({"token":"ch_tok_9876","amountUsd":18})', "Refused"],
    ])

    // 4. Run kit: passes all 7 checks (4 capabilityConformance + 3 flowConformance) and leaves page traces, rows and journal untouched.
    const tracesBefore = page.heard.length
    const rowsBefore = page.rows()
    const journalBefore = await page.runtime.journal()
    const sessionsBefore = await page.runtime.list()

    const kit = Result.getOrThrow(await page.runtime.runKit("sdk", SOURCES))
    expect(kit.map((c) => [c.id, c.passed])).toEqual([
      ["static-inspection-purity", true],
      ["cache-prefix-stability", true],
      ["kleisli-outside-in-order", true],
      ["value-refusal-no-throw", true],
      ["static-graph-inspection", true],
      ["bounded-termination", true],
      ["tool-call-result-pairing", true],
    ])
    expect(kit.map(kitLine).every((line) => line.state === "passed" && line.head.startsWith("✓ "))).toBe(true)
    expect(page.heard.length).toBe(tracesBefore)
    expect(page.rows()).toEqual(rowsBefore)
    expect(await page.runtime.journal()).toEqual(journalBefore)
    expect(await page.runtime.list()).toEqual(sessionsBefore)
  })

  test("auto-approve-floor experiment: host autoApprove policy answers the enforced floor without waiting while recording Allowed in the journal", async () => {
    const page = await openPage(applied("auto-approve-floor"))
    expect(page.built).toEqual({ _tag: "Built" })

    await page.say("Refund card 4111222233334242 for Ana.")
    expect(page.questions()).toEqual([])
    expect(page.replies()).toEqual(["Refunded $49 on ch_tok_4242 for Ana."])
    expect(await page.decisions()).toEqual([
      ["issueRefund", 'issueRefund({"token":"ch_tok_4242","amountUsd":49})', "Allowed"],
    ])
  })

  test("bypass-pci-guard experiment: raw card digits reach lookupCharge, and Run kit fails value-refusal-no-throw", async () => {
    const brokenCap = applied("bypass-pci-guard")
    const page = await openPage(brokenCap)
    expect(page.built).toEqual({ _tag: "Built" })

    await page.say("Refund card 4111222233334242 for Ana.")
    expect(page.replies().at(-1)).toBe(
      'The tool answered: lookupCharge failed: "No charge found for \\"4111222233334242\\".".',
    )

    const kit = Result.getOrThrow(await page.runtime.runKit("sdk", brokenCap))
    expect(kit.filter((c) => !c.passed).map((c) => c.id)).toEqual(["value-refusal-no-throw"])
  })

  test("reverse-flow-calls experiment: Run kit fails tool-call-result-pairing", async () => {
    const brokenFlow = applied("reverse-flow-calls")
    const page = await openPage(brokenFlow)
    expect(page.built).toEqual({ _tag: "Built" })

    await page.say("Look up Sam's charge.")
    expect(page.replies().at(-1)).toBe("Charge ch_tok_9876 for Sam is $18 (paid).")

    const kit = Result.getOrThrow(await page.runtime.runKit("sdk", brokenFlow))
    expect(kit.filter((c) => !c.passed).map((c) => c.id)).toEqual(["tool-call-result-pairing"])
  })

  test("Send three at once, controls on flow.ts and agent.ts, and all experiments find their target lines", async () => {
    expect(Object.keys(enterpriseSdk.experiments)).toEqual([
      "auto-approve-floor",
      "bypass-pci-guard",
      "reverse-flow-calls",
    ])
    for (const [id, experiment] of Object.entries(enterpriseSdk.experiments)) {
      const source = SOURCES[experiment.file] ?? ""
      const next = experiment.apply(source)
      expect([id, Option.isSome(next) && next.value !== source]).toEqual([id, true])
    }

    const maxSteps = enterpriseSdk.controls.maxSteps!
    expect(maxSteps.read(SOURCES.flow ?? "")).toEqual(Option.some(5))
    const oneStepFlow = Option.getOrThrow(maxSteps.write(SOURCES.flow ?? "", 1))
    expect(maxSteps.read(oneStepFlow)).toEqual(Option.some(1))

    const system = enterpriseSdk.controls.system!
    const editedAgent = Option.getOrThrow(system.write(SOURCES.agent ?? "", "Keep billing answers brief."))
    expect(system.read(editedAgent)).toEqual(Option.some("Keep billing answers brief."))

    // With MAX_STEPS = 1 and edited app system prompt, sdk.ts's enforced floor sentence STILL appears in system,
    // and triageFlow's stage.cap arm finishes cleanly after 1 step.
    const cappedPage = await openPage({ ...SOURCES, flow: oneStepFlow, agent: editedAgent })
    expect(cappedPage.built).toEqual({ _tag: "Built" })
    await cappedPage.say("Look up Ana's charge.")
    expect(cappedPage.prompts()[0]?.messages[0]?.text).toContain("Keep billing answers brief.")
    expect(cappedPage.prompts()[0]?.messages[0]?.text).toContain(
      "Never repeat raw card numbers in answers. Refer to charges only by ch_tok_ tokens.",
    )
    expect(cappedPage.prompts()).toHaveLength(1)

    // Send three at once on starter: three read-only lookups complete in one turn with no question asked.
    const threePage = await openPage()
    const done = new Promise<void>((resolve) => {
      const stop = threePage.runtime.onTrace((t) => {
        if (t._tag === "Reply") {
          stop()
          resolve()
        }
      })
    })
    enterpriseSdk.three.forEach((text) => threePage.send(text))
    await done
    expect(threePage.questions()).toEqual([])
    expect(threePage.replies()).toEqual([
      "Charge ch_tok_4242 for Ana is $49 (paid). Charge ch_tok_9876 for Sam is $18 (paid). Charge ch_tok_4242 for Ana is $49 (paid).",
    ])
  })
})
