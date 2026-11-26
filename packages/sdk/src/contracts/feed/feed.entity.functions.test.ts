import { describe, expect, test } from "bun:test"
import { Effect, Option, Result, Schema } from "effect"
import { Seq } from "@xandreed/core"
import { FeedEvent, FeedHeartbeat, FeedLive, FeedReady, FeedRecord, ssePreamble } from "./feed.entity.js"
import { afterOf, encodeSse, nextPollMs, payloadOf } from "./feed.entity.functions.js"

const event = FeedEvent.make

describe("encodeSse", () => {
  test("a record is its seq as the id, its event and its data on one line", () => {
    expect(encodeSse(FeedRecord.make({ seq: Seq.make(41), event: event("note.kept"), data: { tags: [], text: "line\nbreak é ✓" } })))
      .toBe(`id: 41\nevent: note.kept\ndata: {"tags":[],"text":"line\\nbreak é ✓"}\n\n`)
  })

  test("a live frame has no id, so it never moves a client's cursor", () => {
    const block = encodeSse(FeedLive.make({ event: event("reply.part"), data: { words: "Good mor" } }))
    expect(block).toBe(`event: reply.part\ndata: {"words":"Good mor"}\n\n`)
    expect(block.includes("id:")).toBe(false)
  })

  test("ready is an event of its own, a heartbeat a comment", () => {
    expect(encodeSse(FeedReady.make({}))).toBe("event: ready\ndata: {}\n\n")
    expect(encodeSse(FeedHeartbeat.make({}))).toBe(": heartbeat\n\n")
    expect(ssePreamble).toBe("retry: 1000\n\n")
  })

  test("every frame is one block: data with line breaks stays on one line", () => {
    const block = encodeSse(FeedRecord.make({ seq: Seq.make(1), event: event("a"), data: { text: "a\r\nb c" } }))
    expect(block.endsWith("\n\n")).toBe(true)
    expect(block.slice(0, -2).includes("\n\n")).toBe(false)
    expect(block.split("\n").length).toBe(5)
  })
})

describe("FeedEvent", () => {
  const decode = Schema.decodeUnknownResult(FeedEvent)
  test("a name that could end its line, an empty one, one with a space at an end, and ready are refused", () => {
    for (const name of ["a\nid: 9", "a\rb", "a\0b", "", " a", "a ", "ready"]) expect(Result.isFailure(decode(name))).toBe(true)
    for (const name of ["note.kept", "a b", "readying", "ü"]) expect(Result.isSuccess(decode(name))).toBe(true)
  })
})

describe("payloadOf", () => {
  const Kept = Schema.Struct({ title: Schema.String, count: Schema.NumberFromString, note: Schema.optional(Schema.String) })
  const kept = payloadOf(Kept)

  test("encodes with the host's schema and leaves out a field that is undefined", async () => {
    const payload = await Effect.runPromise(kept("note.kept", { title: "Groceries", count: 3, note: undefined }))
    expect(payload).toEqual({ event: event("note.kept"), data: { title: "Groceries", count: "3" } })
  })

  test("an event name no feed can send fails, named after the event", async () => {
    const failure = await Effect.runPromise(Effect.flip(kept("ready", { title: "Groceries", count: 1 })))
    expect(failure._tag).toBe("FeedPayloadInvalid")
    expect(failure.event).toBe("ready")
  })

  test("an encoded form that is no JSON object fails", async () => {
    const big = payloadOf(Schema.Struct({ n: Schema.BigInt }))
    const failure = await Effect.runPromise(Effect.flip(big("count", { n: 1n })))
    expect(failure._tag).toBe("FeedPayloadInvalid")
  })
})

describe("afterOf", () => {
  test("a record's place is a cursor; anything else is none", () => {
    expect(afterOf("12")).toEqual(Option.some(Seq.make(12)))
    expect(afterOf(" 0 ")).toEqual(Option.some(Seq.make(0)))
    expect(afterOf(["5", "6"])).toEqual(Option.some(Seq.make(5)))
    for (const id of [undefined, "", "-1", "1.5", "1e3", "abc", "9".repeat(16)]) expect(afterOf(id)).toEqual(Option.none())
  })
})

describe("nextPollMs", () => {
  const timing = { pollMs: 100, maxPollMs: 1_000 }
  test("the poll interval once records came, else twice the last wait up to the cap", () => {
    expect([nextPollMs(0, timing, false), nextPollMs(100, timing, false), nextPollMs(800, timing, false), nextPollMs(1_000, timing, true)]).toEqual([100, 200, 1_000, 100])
  })
})
