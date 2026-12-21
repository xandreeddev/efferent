import { describe, expect, test } from "bun:test"
import { Option, Result, Schema } from "effect"
import { dataOf, readJournal, Seq, SessionId, stored, storedEvent, turnEnded, TurnNumber, userMessage } from "@xandreed/core"
import type { StoredDraft, StoredEvent } from "@xandreed/core"
import { OwnerId } from "../erasure/erasure.entity.js"
import type { Redaction } from "../erasure/erasure.entity.js"
import { ownerIdOf, redactedEvent } from "../erasure/erasure.entity.functions.js"
import {
  curatedEvent, curationRetriedEvent, EntityKind, EntityName, knowledgeErasedEvent, knowledgeTombstoneEvent, KNOWLEDGE_VOCABULARY, MemoryData, MemoryDay, memoryEvent, MemoryId, MemoryText, Quote, SourceData,
  sourceEvent,
  SourceId, USER_ENTITY,
} from "./knowledge.entity.js"
import type { KnowledgeTombstoneData } from "./knowledge.entity.js"
import {
  contextHeld, conversationKeyOf, conversationTombstoneOf, curationsUnderWay, dayOf, endedBy, erasureOf, evidenceOf, folded, holdsRun, keptFrom, knowledgeOf, nextIds, ownedKnowledgeId,
  quoted, sourceText, standing, tombstoned, tombstoneOf, visibleRecords, wholeTombstoneOf,
} from "./knowledge.entity.functions.js"
import { aliased, called, curated, ended, entity, failed, journalOf, memory, noon, parts, restated, source } from "./knowledge.testing.js"

const texts = (knowledge: ReturnType<typeof knowledgeOf>) => knowledge.memories.map((one) => `${one.id}: ${one.text}`)

/** The tests' knowledge session. */
const KNOWLEDGE = SessionId.make("plugin.knowledge/test")
/** A conversation's key in the tests' knowledge session. */
const keyOf = (conversation: SessionId) => conversationKeyOf(KNOWLEDGE, conversation)
/** What an erasure of `sources` from the tests' knowledge session decides. */
const decided = (journal: ReadonlyArray<StoredEvent>, sources: ReadonlyArray<SourceId>) => tombstoneOf(KNOWLEDGE, journal, sources)
/** The journal with a tombstone appended, as an erasure stores it before it redacts. */
const marked = (journal: ReadonlyArray<StoredEvent>, tombstone: KnowledgeTombstoneData): ReadonlyArray<StoredEvent> => withRecords(journal, stored(knowledgeTombstoneEvent, tombstone))
/** The journal with more records stored after it. */
const withRecords = (journal: ReadonlyArray<StoredEvent>, ...drafts: ReadonlyArray<StoredDraft>): ReadonlyArray<StoredEvent> =>
  [...journal, ...drafts.map((draft, at) => ({ ...draft, seq: Seq.make(journal.length + at + 1), at: 0, turn: TurnNumber.make(journal.length + at + 1) }))]
/** The journal with the redaction its tombstones decided made, as `eraseSources` makes it. */
const finished = (journal: ReadonlyArray<StoredEvent>): ReadonlyArray<StoredEvent> => applied(journal, erasureOf(journal))
/** A journal with `changes` made, as a store makes them. */
const applied = (journal: ReadonlyArray<StoredEvent>, changes: ReadonlyArray<Redaction>): ReadonlyArray<StoredEvent> => {
  const drafts = new Map(changes.map((change) => [change.place, change.draft]))
  return journal.map((event) => Option.match(Option.fromNullishOr(drafts.get(event.seq)), { onNone: () => event, onSome: (draft) => redactedEvent(event, draft) }))
}

describe("text as names and quotes are compared", () => {
  test.each([
    ["João Reis", "joao reis"],
    ["  St Mary's   Hospital ", "st mary s hospital"],
    ["QX-77120", "qx 77120"],
    ["“Tomás”, she said…", "tomas she said"],
    // Every script's letters and digits are kept: Cyrillic, Greek, Chinese, Arabic digits.
    ["Ольга Петрова", "ольга петрова"],
    ["Ελένη Παππά", "ελενη παππα"],
    ["田中 太郎", "田中 太郎"],
    ["٣ قطط", "٣ قطط"],
    // A mark another script writes inside a word stays in it, so the word is not split.
    ["किताब", "किताब"],
    ["?!", ""],
  ])("%s folds to %s", (text, expected) => {
    expect(folded(text)).toBe(expected)
  })

  test("a name is held as a run of whole words, never as part of a word", () => {
    expect(holdsRun(folded("My friend Ana Silva works at Acme."), folded("Ana Silva"))).toBe(true)
    expect(holdsRun(folded("A banana."), folded("Ana"))).toBe(false)
    expect(holdsRun(folded("Ana Costa."), folded("Ana Silva"))).toBe(false)
    expect(holdsRun(folded("anything"), "")).toBe(false)
    expect(holdsRun(folded("Вчера Ольга Петрова переехала."), folded("ольга петрова"))).toBe(true)
  })

  test("a quote is held when its words are, in order, whatever the case, the accents, the quote marks and the spacing", () => {
    expect(quoted("I’m flying to  Rome next Friday.", "i'm flying to rome")).toBe(true)
    expect(quoted("Tomás was born on 2 November.", "Tomas was born")).toBe(true)
    expect(quoted("Она переехала в Брагу в прошлом месяце.", "переехала в брагу")).toBe(true)
    expect(quoted("I am flying to Rome.", "flying to Paris")).toBe(false)
    expect(quoted("I am flying to Rome.", " …")).toBe(false)
  })

  test("a time is written as its UTC day, and a time that is no date as the first day there is", () => {
    expect(dayOf(noon("2026-11-12"))).toBe("2026-11-12")
    expect(dayOf(Date.parse("2026-11-12T23:59:59Z"))).toBe("2026-11-12")
    expect([dayOf(Number.NaN), dayOf(-1), dayOf(Number.POSITIVE_INFINITY)]).toEqual(["1970-01-01", "1970-01-01", "1970-01-01"])
  })
})

describe("a source's text", () => {
  const said = parts(["user", "Look up my order QX-77120."], called(`lookupOrder, called with {"order":"QX-77120"}`, `{"status":"shipped"}`), ["assistant", "It has shipped."], ["host", "The user is on the free plan."])

  test("each part is a line, labelled by who said it", () => {
    expect(sourceText({ said })).toBe([
      "User: Look up my order QX-77120.",
      `Tool lookupOrder, called with {"order":"QX-77120"}, returned: {"status":"shipped"}`,
      "Assistant's final answer: It has shipped.",
      "Host: The user is on the free plan.",
    ].join("\n"))
  })

  test("a tool's part reads as its call and what it returned, or as what failed; one that names no call as its text", () => {
    expect(sourceText({ said: parts(called(`search, called with {"query":"DHL"}`, "The service is down.", true), called("ping, called with {}", ""), ["tool", "A note a host took from a tool."]) })).toBe([
      `Tool search, called with {"query":"DHL"}, failed: The service is down.`,
      "Tool ping, called with {}, returned: ",
      "Tool A note a host took from a tool.",
    ].join("\n"))
  })

  test("what a memory may rest on is every part's own text but the assistant's: a tool's call, which the model wrote, is no part of it", () => {
    expect(evidenceOf({ said })).toEqual([
      { by: "user", text: "Look up my order QX-77120." },
      { by: "tool", text: `{"status":"shipped"}` },
      { by: "host", text: "The user is on the free plan." },
    ])
  })
})

describe("the schemas of what is stored", () => {
  const accepts = <A, I>(schema: Schema.Codec<A, I>) => (value: unknown) => Option.isSome(Schema.decodeUnknownOption(schema)(value))

  test("a name is one line of 1 to 80 characters; a kind one word with no capital; a memory one line of 1 to 300; a quote 1 to 300 characters; a day a day or a month", () => {
    expect(["Ana Silva", "a".repeat(80), "", " Ana", "Ana\nSilva", "a".repeat(81)].map(accepts(EntityName))).toEqual([true, true, false, false, false, false])
    expect(["person", "organização", "人", "Person", "two words", "", "a".repeat(21), "pet2"].map(accepts(EntityKind))).toEqual([true, true, true, false, false, false, false, false])
    expect(["Ana Silva lives in Braga.", "a".repeat(300), "a".repeat(301), "two\nlines", ""].map(accepts(MemoryText))).toEqual([true, true, false, false, false])
    expect(["moved to Braga", "two\nlines", "", "a".repeat(301)].map(accepts(Quote))).toEqual([true, true, false, false])
    expect(["2026-11-20", "2026-10", "2026", "2026-13", "2026-11-32", "20 November"].map(accepts(MemoryDay))).toEqual([true, true, false, false, false, false])
  })

  test("a source has one part or more, and a memory is about at most eight entities", () => {
    const one = { id: "s1", said: [{ by: "user", text: "Hello." }], at: 1 }
    expect([one, { ...one, said: [] }, { ...one, said: [{ by: "system", text: "Hello." }] }, { ...one, context: "a".repeat(4_001) }, { ...one, meta: { channel: "mail" }, from: { session: "c1", turn: 2 } }].map(accepts(SourceData)))
      .toEqual([true, false, false, false, true])
    const held = { id: "m1", kind: "fact", text: "The launch moved.", about: [], quote: "launch moved", by: "tool", source: "s1" }
    expect([held, { ...held, about: Array.from({ length: 8 }, (_, at) => `n${at + 2}`) }, { ...held, about: Array.from({ length: 9 }, (_, at) => `n${at + 2}`) }, { ...held, by: "assistant" }, { ...held, on: "2027-01-15" }, { ...held, on: "soon" }].map(accepts(MemoryData)))
      .toEqual([true, true, false, false, true, false])
  })

  test("the vocabulary knows the eleven records, passes over a skippable one it does not know and refuses any other", () => {
    expect<unknown>(KNOWLEDGE_VOCABULARY.knows.filter((name) => name.startsWith("plugin.knowledge."))).toEqual([
      "plugin.knowledge.source", "plugin.knowledge.entity", "plugin.knowledge.aliased", "plugin.knowledge.memory", "plugin.knowledge.restated", "plugin.knowledge.ended",
      "plugin.knowledge.curated", "plugin.knowledge.failed", "plugin.knowledge.retried", "plugin.knowledge.erased", "plugin.knowledge.tombstone",
    ])
    expect(knowledgeErasedEvent.skippable).toBe(true)
    expect(knowledgeTombstoneEvent.skippable).toBe(true)
    expect(curationRetriedEvent.skippable).toBe(true)
    const later = (skippable: boolean) => stored(storedEvent("knowledge", "weighed", { data: Schema.Json, skippable, tags: ["memory"] }), {})
    const read = readJournal(KNOWLEDGE_VOCABULARY)
    expect<unknown>(Result.map(read(journalOf(source("s1"), later(true), entity("n2", "Ana Silva"))), (known) => known.map((event) => event.name)))
      .toEqual(Result.succeed(["plugin.knowledge.source", "plugin.knowledge.entity"]))
    expect(Result.isFailure(read(journalOf(source("s1"), later(false))))).toBe(true)
    expect(sourceEvent.skippable).toBe(false)
  })

  test("a curation is under way from its source's record or a try again until its curated or failed record (ADR 0049); the fold reads a try again as nothing", () => {
    const retried = (from: string, attempt: number) => stored(curationRetriedEvent, { source: SourceId.make(from), attempt })
    const journal = journalOf(
      noon("2026-11-12"), source("s1"), source("s2"), curated("s2"), source("s3"), failed("s3", 1, "down"),
      noon("2026-11-13"), retried("s3", 2), source("s4"), failed("s4", 1, "down"),
    )
    expect<unknown>(curationsUnderWay(journal).map((one) => [one.source, one.since, one.place])).toEqual([
      ["s1", noon("2026-11-12"), 1], ["s3", noon("2026-11-13"), 6],
    ])
    expect(knowledgeOf(journal).sources.map((one) => `${one.source.id} ${one.state._tag}`)).toEqual(["s1 Pending", "s2 Curated", "s3 Failed", "s4 Failed"])
  })
})

describe("what a knowledge session's journal holds", () => {
  const first = noon("2026-11-12")
  const second = noon("2026-11-14")
  const third = noon("2026-11-17")

  test("an empty journal holds the user and nothing else", () => {
    const knowledge = knowledgeOf([])
    expect(knowledge).toEqual({ entities: [{ id: USER_ENTITY, name: "the user", kind: "person", aliases: ["I", "me"], source: Option.none() }], memories: [], sources: [], erased: [], erasures: { generation: 0, turns: [], conversations: [] }, withheld: { entities: [], memories: [] } })
    expect<unknown>(nextIds(knowledge)).toEqual({ source: "s1", entity: "n2", memory: "m1" })
  })

  test("the next ids are one more than the highest held, whatever was passed over before", () => {
    const knowledge = knowledgeOf(journalOf(source("s1"), source("s4"), entity("n2", "Ana Silva"), entity("n7", "Porto", "place"), memory("m3", "Ana Silva lives in Porto.", ["n2", "n7"])))
    expect<unknown>(nextIds(knowledge)).toEqual({ source: "s5", entity: "n8", memory: "m4" })
  })

  test("entities come after the user, each with its other names, a name said twice kept once", () => {
    const knowledge = knowledgeOf(journalOf(
      source("s1"), entity("n2", "Lisbon", "place"), entity("n3", "Ana Silva"),
      aliased("n2", "Lisboa"), aliased("n2", "LISBOA"), aliased("n2", "lisbon"), aliased("n3", "Ana"), aliased("n1", "Sam"),
    ))
    expect<unknown>(knowledge.entities.map((one) => [one.id, one.name, one.kind, one.aliases, Option.getOrNull(one.source)])).toEqual([
      ["n1", "the user", "person", ["I", "me", "Sam"], null],
      ["n2", "Lisbon", "place", ["Lisboa"], "s1"],
      ["n3", "Ana Silva", "person", ["Ana"], "s1"],
    ])
  })

  test("a memory said again is counted, with when it was first and last said and the sources that said it", () => {
    const knowledge = knowledgeOf(journalOf(
      first, source("s1", undefined, { at: first }), entity("n2", "Ana Silva"), memory("m1", "Ana Silva works at Acme.", ["n2"]),
      second, source("s2", undefined, { at: second }), restated("m1", "s2"), restated("m1", "s2"),
      third, source("s3", undefined, { at: third }), restated("m1", "s3"),
    ))
    expect<unknown>(knowledge.memories.map((one) => [one.id, one.count, dayOf(one.first), dayOf(one.last), one.sources])).toEqual([["m1", 4, "2026-11-12", "2026-11-17", ["s1", "s2", "s3"]]])
  })

  test("when a memory was said, and when it ended, is when its source happened, not when a record was stored", () => {
    // Three turns curated late, all on the 20th, and the oldest of them last.
    const knowledge = knowledgeOf(journalOf(
      noon("2026-11-20"),
      source("s1", undefined, { at: second }), entity("n2", "Ana Silva"), memory("m1", "Ana Silva works at Acme.", ["n2"]), memory("m2", "Ana Silva lives in Porto.", ["n2"]),
      source("s2", undefined, { at: third }), restated("m1", "s2"), ended("m2", "changed", { from: "s2" }),
      source("s3", undefined, { at: first }), restated("m1", "s3"),
    ))
    expect(knowledge.memories.map((one) => [one.count, dayOf(one.first), dayOf(one.last), Option.getOrNull(Option.map(one.ended, (end) => dayOf(end.at)))])).toEqual([
      [3, "2026-11-12", "2026-11-17", null],
      [1, "2026-11-14", "2026-11-14", "2026-11-17"],
    ])
    expect(knowledge.sources.map((one) => dayOf(one.stored))).toEqual(["2026-11-20", "2026-11-20", "2026-11-20"])
  })

  test("a memory that ended stays in the list, with when and why it ended and what came in its place", () => {
    const knowledge = knowledgeOf(journalOf(
      first, source("s1"), entity("n2", "Ana Silva"), entity("n3", "Porto", "place"), entity("n4", "Braga", "place"),
      memory("m1", "Ana Silva lives in Porto.", ["n2", "n3"]), memory("m2", "The user's order is QX-77120.", ["n1"]),
      second, source("s2", undefined, { at: second }), memory("m3", "Ana Silva lives in Braga since 2026-10.", ["n2", "n4"], { from: "s2", on: "2026-10" }), ended("m1", "changed", { by: "m3", from: "s2" }),
      third, source("s3", undefined, { at: third }), ended("m2", "asked", { from: "s3" }),
    ))
    expect(texts(knowledge)).toEqual(["m1: Ana Silva lives in Porto.", "m2: The user's order is QX-77120.", "m3: Ana Silva lives in Braga since 2026-10."])
    expect(knowledge.memories.map((one) => Option.match(one.ended, { onNone: () => "stands", onSome: (end) => `${end.why} on ${dayOf(end.at)} by ${Option.getOrElse(end.by, () => "nothing")}` })))
      .toEqual(["changed on 2026-11-14 by m3", "asked on 2026-11-17 by nothing", "stands"])
    expect<unknown>(standing(knowledge).map((one) => one.id)).toEqual(["m3"])
    expect<unknown>(endedBy(knowledge, MemoryId.make("m3")).map((one) => one.id)).toEqual(["m1"])
    expect(endedBy(knowledge, MemoryId.make("m1"))).toEqual([])
    expect(knowledge.memories.map((one) => Option.getOrNull(one.on))).toEqual([null, null, "2026-10"])
    // A memory that ended keeps its id: the next one takes a new one.
    expect<unknown>(nextIds(knowledge)).toEqual({ source: "s4", entity: "n5", memory: "m4" })
  })

  test("a source is pending until it is curated; a failed one says how many tries and why; curated wins over failed", () => {
    const knowledge = knowledgeOf(journalOf(
      first, source("s1"), second, source("s2"), source("s3"), source("s4"),
      failed("s2", 1, "the model is down"), failed("s2", 2, "the reply was no JSON"),
      failed("s3", 1, "the model is down"), curated("s3"), failed("s3", 2, "late"),
      curated("s4", 3),
    ))
    expect<unknown>(knowledge.sources.map((one) => [one.source.id, dayOf(one.stored), one.state])).toEqual([
      ["s1", "2026-11-12", { _tag: "Pending" }],
      ["s2", "2026-11-14", { _tag: "Failed", attempts: 2, reason: "the reply was no JSON" }],
      ["s3", "2026-11-14", { _tag: "Curated" }],
      ["s4", "2026-11-14", { _tag: "Curated" }],
    ])
  })

  test.each([
    ["an entity of a source that is not there", [source("s1"), entity("n2", "Ana Silva", "person", "s9")]],
    ["an entity under an id that is taken", [source("s1"), entity("n1", "Somebody")]],
    ["an alias of an entity that is not there", [source("s1"), aliased("n7", "Ana")]],
    ["a memory about an entity that is not there", [source("s1"), memory("m1", "Ana Silva works at Acme.", ["n7"])]],
    ["a memory of a source that is not there", [source("s1"), memory("m1", "The launch moved.", [], { from: "s9" })]],
    ["a restatement of a memory that is not there", [source("s1"), restated("m4")]],
    ["an end of a memory that is not there", [source("s1"), ended("m4", "wrong")]],
    ["a curation of a source that is not there", [source("s1"), curated("s9")]],
    ["a failure of a source that is not there", [source("s1"), failed("s9", 1, "down")]],
    ["a record of the conversation, and one of another plugin", [source("s1"), userMessage("Hello."), stored(storedEvent("other", "noted", { data: Schema.Json, skippable: true, tags: ["memory"] }), { id: "m1" })]],
  ])("%s is passed over", (_what, drafts) => {
    expect(knowledgeOf(journalOf(...drafts))).toEqual(knowledgeOf(journalOf(source("s1"))))
  })

  test("a second record under one id, a second end, an end by a memory that is not there and a restatement after the end are passed over", () => {
    const knowledge = knowledgeOf(journalOf(
      first, source("s1"), source("s1", parts(["user", "Another."])), entity("n2", "Ana Silva"), entity("n2", "Ana Costa"),
      memory("m1", "Ana Silva works at Acme.", ["n2"]), memory("m1", "Ana Silva works at Globex.", ["n2"]),
      ended("m1", "wrong", { by: "m9" }),
      second, source("s2", undefined, { at: second }), ended("m1", "wrong", { from: "s2" }),
      third, source("s3", undefined, { at: third }), ended("m1", "asked", { from: "s3" }), restated("m1", "s3"),
    ))
    expect(knowledge.sources.map((one) => sourceText(one.source))).toEqual(["User: Hello.", "User: Hello.", "User: Hello."])
    expect(knowledge.entities.map((one) => one.name)).toEqual(["the user", "Ana Silva"])
    expect(knowledge.memories.map((one) => [one.text, one.count, dayOf(one.last), Option.map(one.ended, (end) => `${end.why} on ${dayOf(end.at)}`)]))
      .toEqual([["Ana Silva works at Acme.", 1, "2026-11-12", Option.some("wrong on 2026-11-14")]])
  })
})

describe("what a curation stored for a source", () => {
  test("keptFrom reads back every record that names the source, by kind, in the order stored, and passes over the rest", () => {
    const journal = journalOf(
      source("s1"), entity("n2", "Ana Silva"), memory("m1", "Ana Silva lives in Porto.", ["n2"]), curated("s1", 2),
      source("s2"), failed("s2", 1, "The curator's reply holds no JSON object."),
      entity("n3", "Braga", "place", "s2"), aliased("n2", "Ana", "s2"), memory("m2", "Ana Silva lives in Braga.", ["n2", "n3"], { from: "s2" }),
      ended("m1", "changed", { by: "m2", from: "s2" }), restated("m2", "s2"), ended("m2", "asked", { from: "s3" }), curated("s2", 5),
      userMessage("Not a record of the knowledge."),
    )
    const kept = keptFrom(journal, SourceData.fields.id.make("s2"))
    expect<unknown>({ ...kept, curated: Option.getOrNull(kept.curated) }).toEqual({
      entities: [{ id: "n3", name: "Braga", kind: "place", source: "s2" }],
      aliases: [{ id: "n2", alias: "Ana", source: "s2" }],
      memories: [{ id: "m2", kind: "fact", text: "Ana Silva lives in Braga.", about: ["n2", "n3"], quote: "Ana Silva lives in Braga.", by: "user", source: "s2" }],
      restated: [{ id: "m2", source: "s2", quote: "said again" }],
      ended: [{ id: "m1", why: "changed", by: "m2", source: "s2" }],
      curated: { source: "s2", calls: 1, kept: 5, dropped: [] },
      failed: [{ source: "s2", attempt: 1, reason: "The curator's reply holds no JSON object." }],
    })
    expect(Option.isNone(keptFrom(journal, SourceData.fields.id.make("s9")).curated)).toBe(true)
  })
})

describe("what an erasure of sources takes out (ADRs 0046 and 0048)", () => {
  // Turns 1 to 3 of one conversation, and turn 1 of another. s1 names Ana Silva and says she lives in Porto; s2 says
  // she moved to Braga, ending it; s3 says the move again and names her parrot, with the two turns before as its
  // context, and its curation dropped an item about Porto; s4, of the other conversation, failed.
  const c1 = SessionId.make("conversation-1")
  const c2 = SessionId.make("conversation-2")
  const at = (conversation: SessionId, turn: number) => ({ session: conversation, turn: TurnNumber.make(turn) })
  const journal = journalOf(
    source("s1", parts(["user", "My sister Ana Silva lives in Porto."]), { from: at(c1, 1) }), entity("n2", "Ana Silva"), aliased("n2", "Ana"),
    memory("m1", "Ana Silva lives in Porto.", ["n2"], { quote: "Ana Silva lives in Porto" }), curated("s1", 3),
    source("s2", parts(["user", "She moved to Braga last month."]), { from: at(c1, 2) }), memory("m2", "Ana Silva lives in Braga.", ["n2"], { from: "s2", quote: "moved to Braga" }),
    ended("m1", "changed", { by: "m2", from: "s2" }), curated("s2", 2),
    source("s3", parts(["user", "Ana is in Braga now, with her parrot Pip."]), { context: "User: My sister Ana Silva lives in Porto.\nUser: She moved to Braga last month.", from: at(c1, 3) }),
    restated("m2", "s3", "in Braga now"), entity("n3", "Pip", "animal", "s3"),
    memory("m3", "Ana Silva has a parrot called Pip.", ["n2", "n3"], { from: "s3", quote: "her parrot Pip" }),
    stored(curatedEvent, { source: SourceId.make("s3"), calls: 1, kept: 3, dropped: [{ what: "Ana Silva lived in Porto.", why: "its quote is not in the turn" }] }),
    source("s4", parts(["user", "A secret the curator never read."]), { from: at(c2, 1) }), failed("s4", 1, "the model is down"),
  )
  const ids = (...names: ReadonlyArray<string>) => names.map((name) => SourceId.make(name))
  /** The journal with the erasure of `names` decided, before any redaction. */
  const decidedOn = (...names: ReadonlyArray<string>) => marked(journal, decided(journal, ids(...names)))
  /** The journal with the erasure of `names` carried out, as `eraseSources` carries it out. */
  const erased = (...names: ReadonlyArray<string>): ReadonlyArray<StoredEvent> => finished(decidedOn(...names))
  /** Each change as the place, the record that was there and what took it (`erased`, or the record rewritten). */
  const placesOf = (...names: ReadonlyArray<string>) => erasureOf(decidedOn(...names)).map((change) => {
    const short = (name: string | undefined) => name?.slice("plugin.knowledge.".length)
    const was = short(journal[change.place - 1]?.name)
    const now = short(change.draft.name)
    return now === "erased" ? `${change.place}:${was}` : `${change.place}:${was} rewritten`
  })

  test("the first turn erased: its words, its entity, its name for her and its memory go, and every later turn of the conversation is reset", () => {
    // s2 and s3 were curated with turn 1 in view: what their curations made goes, s3 loses its context, both wait to be
    // curated again; with no kept memory about Ana Silva, her entity goes too. The other conversation is untouched.
    expect<unknown>(decided(journal, ids("s1"))).toEqual({ turns: [{ conversation: keyOf(c1), turn: 1 }], conversations: [], sources: ["s1"], reset: ["s2", "s3"], whole: false })
    expect(placesOf("s1")).toEqual([
      "1:source", "2:entity", "3:aliased", "4:memory", "5:curated", "7:memory", "8:ended", "9:curated", "10:source rewritten", "11:restated", "12:entity", "13:memory", "14:curated",
    ])
    const after = erased("s1")
    const knowledge = knowledgeOf(after)
    expect(knowledge.entities.map((one) => one.name)).toEqual(["the user"])
    expect(texts(knowledge)).toEqual([])
    expect<unknown>(knowledge.sources.map((one) => [one.source.id, one.state._tag, one.source.context ?? null])).toEqual([["s2", "Pending", null], ["s3", "Pending", null], ["s4", "Failed", null]])
    expect<unknown>(knowledge.erased).toEqual(["s1"])
    expect(JSON.stringify(after)).not.toContain("Porto")
    expect(JSON.stringify(after)).not.toContain("sister")
    // No erased source's id is given again.
    expect<unknown>(nextIds(knowledge).source).toBe("s5")
  })

  test("a memory that holds what it replaces (ADR 0049): erasing it lets what it replaced stand again; erasing what it replaced rewrites it to replace nothing", () => {
    // Two sources of no conversation, so each is erased alone: s1 says Porto, s2 says Braga and replaces it in its own record.
    const replacing = journalOf(
      source("s1", parts(["user", "Ana Silva lives in Porto."])), entity("n2", "Ana Silva"), memory("m1", "Ana Silva lives in Porto.", ["n2"]), curated("s1", 2),
      source("s2", parts(["user", "She moved to Braga."])), memory("m2", "Ana Silva lives in Braga.", ["n2"], { from: "s2", replaces: ["m1"] }), curated("s2", 1),
    )
    const before = knowledgeOf(replacing)
    expect<unknown>(standing(before).map((one) => one.id)).toEqual(["m2"])
    expect<unknown>(endedBy(before, MemoryId.make("m2")).map((one) => one.id)).toEqual(["m1"])
    expect<unknown>(keptFrom(replacing, SourceId.make("s2")).ended).toEqual([{ id: "m1", why: "changed", by: "m2", source: "s2" }])
    const withoutS2 = marked(replacing, tombstoneOf(KNOWLEDGE, replacing, [SourceId.make("s2")]))
    expect<unknown>(standing(knowledgeOf(withoutS2)).map((one) => one.id)).toEqual(["m1"])
    const withoutS1 = marked(replacing, tombstoneOf(KNOWLEDGE, replacing, [SourceId.make("s1")]))
    const changes = erasureOf(withoutS1).map((change) => `${change.place}:${change.draft.name === knowledgeErasedEvent.name ? "erased" : "rewritten"}`)
    expect(changes).toEqual(["1:erased", "3:erased", "4:erased", "6:rewritten"])
    const after = finished(withoutS1)
    const rewritten = Option.flatMap(Option.fromNullishOr(after[5]), (event) => dataOf(memoryEvent, event))
    expect(Option.map(rewritten, (data) => data.replaces)).toEqual(Option.some(undefined))
    expect<unknown>(standing(knowledgeOf(after)).map((one) => one.id)).toEqual(["m2"])
    // A reader sees it rewritten before the redaction runs, as the tombstone decides.
    expect(Option.map(Option.flatMap(Option.fromNullishOr(visibleRecords(withoutS1).find((event) => event.seq === 6)), (event) => dataOf(memoryEvent, event)), (data) => data.replaces)).toEqual(Option.some(undefined))
    expect(erasureOf(after)).toEqual([])
  })

  test("a turn that ended a memory erased: the memory stands again, and the later turn's curation, which said it again, is reset", () => {
    expect(placesOf("s2")).toEqual(["6:source", "7:memory", "8:ended", "9:curated", "10:source rewritten", "11:restated", "12:entity", "13:memory", "14:curated"])
    const knowledge = knowledgeOf(erased("s2"))
    expect(standing(knowledge).map((one) => one.text)).toEqual(["Ana Silva lives in Porto."])
    expect(JSON.stringify(erased("s2"))).not.toContain("Braga last month")
  })

  test("the last turn erased: nothing is reset, and its entity, which no kept memory is about, goes with its memory", () => {
    expect(placesOf("s3")).toEqual(["10:source", "11:restated", "12:entity", "13:memory", "14:curated"])
    const knowledge = knowledgeOf(erased("s3"))
    expect(knowledge.entities.map((one) => one.name)).toEqual(["the user", "Ana Silva"])
    expect(JSON.stringify(erased("s3"))).not.toContain("Pip")
  })

  test("a turn of another conversation: its words and its reason go, and nothing of the first conversation; a source the journal does not hold takes out nothing", () => {
    expect(placesOf("s4")).toEqual(["15:source", "16:failed"])
    expect(JSON.stringify(erased("s4"))).not.toContain("the model is down")
    expect(placesOf("s9")).toEqual([])
    expect(decided(journal, ids("s9")).sources).toEqual([])
  })

  test("a source that names no conversation is erased alone", () => {
    const loose = journalOf(source("s1", parts(["user", "Note: Ana Silva lives in Porto."])), curated("s1"), source("s2", parts(["user", "Note two."]), { context: "Note: Ana Silva lives in Porto." }))
    expect<unknown>(decided(loose, ids("s1"))).toEqual({ turns: [], conversations: [], sources: ["s1"], reset: [], whole: false })
  })

  test("an entity an earlier erasure kept for a memory of another source goes once that source is erased too", () => {
    // s1 named Ana Silva; s2's memory is about her too, so erasing s1 keeps her; erasing s2 then leaves her nothing.
    const two = journalOf(
      source("s1", parts(["user", "My sister Ana Silva lives in Porto."])), entity("n2", "Ana Silva"), memory("m1", "Ana Silva lives in Porto.", ["n2"]), curated("s1", 2),
      source("s2", parts(["user", "Ana Silva likes tea."])), memory("m2", "Ana Silva likes tea.", ["n2"], { from: "s2" }), curated("s2", 1),
    )
    const apply = (journal: ReadonlyArray<StoredEvent>, name: string) => finished(marked(journal, decided(journal, [SourceId.make(name)])))
    const first = apply(two, "s1")
    expect(knowledgeOf(first).entities.map((one) => one.name)).toEqual(["the user", "Ana Silva"])
    const both = apply(first, "s2")
    expect(knowledgeOf(both).entities.map((one) => one.name)).toEqual(["the user"])
    expect(JSON.stringify(both)).not.toContain("Ana Silva")
  })

  test("a later turn is reset by conversation and turn, never by where it was stored", () => {
    // Turn 2 of a conversation was curated before turn 1; turn 1 is erased: turn 2 is reset, wherever it sits.
    const conversation = SessionId.make("conversation-1")
    const at = (turn: number) => ({ session: conversation, turn: TurnNumber.make(turn) })
    const journal = journalOf(
      source("s1", parts(["user", "And she moved to Braga."]), { context: "User: My sister lives in Porto.", from: at(2) }),
      source("s2", parts(["user", "My sister lives in Porto."]), { from: at(1) }),
      source("s3", parts(["user", "Something else."]), { context: "User: Before in another chat.", from: { session: SessionId.make("conversation-2"), turn: TurnNumber.make(2) } }),
    )
    const tombstone = decided(journal, [SourceId.make("s2")])
    const after = marked(journal, tombstone)
    const changes = erasureOf(after).map((change) => `${change.place}:${change.draft.name === knowledgeErasedEvent.name ? "erased" : "rewritten"}`)
    expect(changes).toEqual(["1:rewritten", "2:erased"])
    const stub = erasureOf(after).find((change) => change.place === 2)
    expect<unknown>(stub?.draft.data).toEqual({ sources: ["s2"] })
    // Each change names the record it was made from, so a store refuses it once that changed.
    expect(stub?.was).toEqual(journal[1])
    // The tombstone names the turn by its conversation's key, never its words or the conversation's id.
    expect<unknown>(tombstone).toEqual({ turns: [{ conversation: keyOf(conversation), turn: 1 }], conversations: [], sources: ["s2"], reset: ["s1"], whole: false })
    expect(JSON.stringify(tombstone)).not.toContain("conversation-1")
    // A source curated after it: one of a later turn of that conversation is stored without the context the host gives,
    // one of another conversation keeps it; turn 1 itself, under any source id, is the erased turn.
    const erasures = knowledgeOf(after).erasures
    expect(contextHeld(erasures, keyOf(conversation), TurnNumber.make(3))).toBe(true)
    expect(contextHeld(erasures, keyOf(SessionId.make("conversation-2")), TurnNumber.make(5))).toBe(false)
    expect(tombstoned(erasures, keyOf(conversation), TurnNumber.make(1))).toBe(true)
    expect(tombstoned(erasures, keyOf(conversation), TurnNumber.make(2))).toBe(false)
    // Another knowledge session keys the conversation apart.
    expect(conversationKeyOf(SessionId.make("plugin.knowledge/other"), conversation)).not.toBe(keyOf(conversation))
  })

  test("a turn kept twice, under two ids: erasing one erases both", () => {
    const at = { session: SessionId.make("conversation-1"), turn: TurnNumber.make(1) }
    const twice = journalOf(source("s1", parts(["user", "My sister lives in Porto."]), { from: at }), source("s2", parts(["user", "My sister lives in Porto."]), { from: at }))
    expect<unknown>(decided(twice, [SourceId.make("s1")]).sources).toEqual(["s1", "s2"])
  })

  test("a reset turn's curation, made with the erased turn in view, goes whole: what it made, what its checks dropped, how it failed", () => {
    const conversation = SessionId.make("conversation-1")
    const at = (turn: number) => ({ session: conversation, turn: TurnNumber.make(turn) })
    const journal = journalOf(
      source("s1", parts(["user", "My sister Ana lives in Porto."]), { from: at(1) }),
      source("s2", parts(["user", "She has a cat."]), { context: "User: My sister Ana lives in Porto.", from: at(2) }),
      failed("s2", 1, "The curator's call failed."),
      // The curator read "Ana" in turn 1, the context, and kept it as a name of the user.
      aliased("n1", "Ana's sibling", "s2"), memory("m1", "The user's sister has a cat.", ["n1"], { from: "s2" }),
      stored(curatedEvent, { source: SourceId.make("s2"), calls: 1, kept: 2, dropped: [{ what: "Ana lives in Porto.", why: "its quote is not in the turn" }] }),
    )
    const after = finished(marked(journal, decided(journal, [SourceId.make("s1")])))
    const knowledge = knowledgeOf(after)
    expect(knowledge.entities[0]?.aliases).toEqual(["I", "me"])
    expect(texts(knowledge)).toEqual([])
    expect<unknown>(knowledge.sources.map((one) => [one.source.id, one.state._tag, one.source.context ?? null])).toEqual([["s2", "Pending", null]])
    expect(JSON.stringify(after)).not.toContain("Ana")
    expect(JSON.stringify(after)).not.toContain("Porto")
  })

  test("what a reset turn's curation stores after the erasure stands: the reset takes only what was made before it", () => {
    const conversation = SessionId.make("conversation-1")
    const at = (turn: number) => ({ session: conversation, turn: TurnNumber.make(turn) })
    const journal = journalOf(
      source("s1", parts(["user", "My sister lives in Porto."]), { from: at(1) }),
      source("s2", parts(["user", "She has a cat."]), { from: at(2) }), memory("m1", "The user's sister has a cat, in Porto.", ["n1"], { from: "s2" }), curated("s2", 1),
    )
    const reset = marked(journal, decided(journal, [SourceId.make("s1")]))
    // Curated again after the tombstone, without turn 1 in view.
    const again = withRecords(reset, memory("m2", "The user's sister has a cat.", ["n1"], { from: "s2" }), curated("s2", 1))
    expect(texts(knowledgeOf(again))).toEqual(["m2: The user's sister has a cat."])
    expect(knowledgeOf(again).sources.map((one) => one.state._tag)).toEqual(["Curated"])
    expect(texts(knowledgeOf(finished(again)))).toEqual(["m2: The user's sister has a cat."])
    expect(erasureOf(finished(again))).toEqual([])
  })

  test("a branch is a conversation of its own: a turn erased in the conversation it was cut from does not reach the branch's copy of it", () => {
    const origin = SessionId.make("conversation-1")
    const fork = SessionId.make("conversation-1-fork")
    const journal = journalOf(
      source("s1", parts(["user", "My sister lives in Porto."]), { from: { session: origin, turn: TurnNumber.make(2) } }),
      source("s2", parts(["user", "My sister lives in Porto."]), { from: { session: fork, turn: TurnNumber.make(2) } }),
      source("s3", parts(["user", "She has a cat."]), { from: { session: fork, turn: TurnNumber.make(3) } }),
    )
    const tombstone = decided(journal, [SourceId.make("s1")])
    expect<unknown>([tombstone.sources, tombstone.reset]).toEqual([["s1"], []])
    const erasures = knowledgeOf(marked(journal, tombstone)).erasures
    expect([tombstoned(erasures, keyOf(fork), TurnNumber.make(2)), contextHeld(erasures, keyOf(fork), TurnNumber.make(3))]).toEqual([false, false])
  })

  test("a conversation erased whole: every source of it, and every turn of it, whatever comes later; another conversation untouched", () => {
    const tombstone = conversationTombstoneOf(KNOWLEDGE, journal, c1)
    expect<unknown>(tombstone).toEqual({ turns: [], conversations: [keyOf(c1)], sources: ["s1", "s2", "s3"], reset: [], whole: false })
    const after = finished(marked(journal, tombstone))
    const knowledge = knowledgeOf(after)
    expect<unknown>(knowledge.sources.map((one) => one.source.id)).toEqual(["s4"])
    expect(texts(knowledge)).toEqual([])
    expect([tombstoned(knowledge.erasures, keyOf(c1), TurnNumber.make(9)), tombstoned(knowledge.erasures, keyOf(c2), TurnNumber.make(1))]).toEqual([true, false])
    expect(JSON.stringify(after)).not.toContain("Ana")
    // A conversation the session holds nothing of yet is still named.
    expect<unknown>(conversationTombstoneOf(KNOWLEDGE, [], c1)).toEqual({ turns: [], conversations: [keyOf(c1)], sources: [], reset: [], whole: false })
  })

  test("each tombstone is one generation more, and the turns and conversations of all of them are kept", () => {
    const turn = (n: number) => ({ conversation: keyOf(SessionId.make("c")), turn: TurnNumber.make(n) })
    const knowledge = knowledgeOf(journalOf(
      stored(knowledgeTombstoneEvent, { turns: [turn(1)], conversations: [], sources: [], reset: [], whole: false }),
      stored(knowledgeTombstoneEvent, { turns: [turn(3)], conversations: [keyOf(SessionId.make("d"))], sources: [], reset: [], whole: false }),
    ))
    expect<unknown>(knowledge.erasures).toEqual({ generation: 2, turns: [turn(1), turn(3)], conversations: [keyOf(SessionId.make("d"))] })
  })

  test("a tombstone decides before any redaction: every reader leaves out what it erases and what the curations it resets made, and the redaction is what is left", () => {
    // Read with the tombstone alone, as if the redaction failed after it was stored.
    const before = decidedOn("s1")
    const knowledge = knowledgeOf(before)
    const redacted = knowledgeOf(erased("s1"))
    expect(texts(knowledge)).toEqual(texts(redacted))
    expect(knowledge.entities.map((one) => one.name)).toEqual(redacted.entities.map((one) => one.name))
    expect(knowledge.sources.map((one) => [one.source.id, one.state._tag, one.source.context ?? null])).toEqual(redacted.sources.map((one) => [one.source.id, one.state._tag, one.source.context ?? null]))
    expect<unknown>(knowledge.erased).toEqual(["s1"])
    // The records a client reads, and what a curation kept read back, hold none of it.
    expect(JSON.stringify(visibleRecords(before))).not.toContain("Porto")
    // s3 says what it said, and nothing its curation made of it.
    expect(JSON.stringify(visibleRecords(before))).not.toContain("has a parrot called Pip")
    const kept = keptFrom(before, SourceId.make("s3"))
    expect([kept.memories, kept.entities, kept.restated, Option.isNone(kept.curated)]).toEqual([[], [], [], true])
    // As stored, it is all still there, and the next erasure redacts it; once redacted, nothing is left to do.
    expect(JSON.stringify(before)).toContain("Porto")
    expect(JSON.stringify(finished(before))).not.toContain("Porto")
    expect(erasureOf(finished(before))).toEqual([])
  })

  test("an owner's whole knowledge erased: every record but core's own before its tombstone is a stub naming each source, the places stay, and what comes after stands", () => {
    const whole = marked(journal, wholeTombstoneOf(KNOWLEDGE, journal))
    expect(erasureOf(whole).map((change) => change.place)).toEqual(journal.map((event) => event.seq))
    const after = finished(whole)
    const knowledge = knowledgeOf(after)
    expect([knowledge.sources.length, knowledge.memories.length, knowledge.entities.length]).toEqual([0, 0, 1])
    expect<unknown>(nextIds(knowledge).source).toBe("s5")
    expect(JSON.stringify(after)).not.toContain("Ana")
    expect(erasureOf(after)).toEqual([])
    // Every turn it held is named, so none is curated again; a source curated after it stays.
    expect(tombstoned(knowledge.erasures, keyOf(c1), TurnNumber.make(3))).toBe(true)
    const later = withRecords(after, source("s5", parts(["user", "Person B has a cat."]), { from: at(c1, 4) }))
    expect<unknown>(knowledgeOf(later).sources.map((one) => one.source.id)).toEqual(["s5"])
    expect(erasureOf(later)).toEqual([])
  })

  test("every failed turn's reason is left with a fixed word: a failure's words may quote what was erased", () => {
    const failing = withRecords(journal, turnEnded(TurnNumber.make(9), { _tag: "Failed", reason: "a listener failed: My sister Ana Silva lives in Porto." }))
    const after = finished(failing)
    expect(JSON.stringify(after.at(-1))).not.toContain("Porto")
    expect(JSON.stringify(after.at(-1))).toContain("erased")
    expect(erasureOf(after)).toEqual([])
  })

  test("a tombstone hides prior failure reasons at once, including a conversation with no stored source", () => {
    const failure = (reason: string) => turnEnded(TurnNumber.make(1), { _tag: "Failed", reason })
    const prior = journalOf(failure("private words"))
    const tombstones = [conversationTombstoneOf(KNOWLEDGE, prior, c1), wholeTombstoneOf(KNOWLEDGE, prior)]
    expect(JSON.stringify(visibleRecords(prior))).toContain("private words")
    for (const tombstone of tombstones) {
      const before = marked(prior, tombstone)
      expect(visibleRecords(before)).toEqual(finished(before))
      expect(JSON.stringify(visibleRecords(before))).not.toContain("private words")
      const later = withRecords(before, failure("later failure"))
      expect(JSON.stringify(visibleRecords(later))).toContain("later failure")
      expect(JSON.stringify(visibleRecords(marked(later, tombstone)))).not.toContain("later failure")
    }
  })

  test("an erasure of many sources names each once, at its own record: what it stores grows with the journal, not with its square", () => {
    const many = journalOf(...Array.from({ length: 300 }, (_, at) => [
      source(`s${at + 1}`, parts(["user", `Day ${at + 1}: Person A was here.`])),
      memory(`m${at + 1}`, `Person A was here on day ${at + 1}.`, [USER_ENTITY], { from: `s${at + 1}` }),
      curated(`s${at + 1}`, 1),
    ]).flat())
    for (const tombstone of [wholeTombstoneOf(KNOWLEDGE, many), decided(many, knowledgeOf(many).sources.map((one) => one.source.id))]) {
      const decidedMany = marked(many, tombstone)
      const changes = erasureOf(decidedMany)
      const named = changes.flatMap((change) => Option.toArray(Option.map(dataOf(knowledgeErasedEvent, { ...decidedMany[change.place - 1]!, ...change.draft }), (data) => data.sources)))
      expect(named.flat()).toHaveLength(300)
      expect(new Set(named.flat()).size).toBe(300)
      const after = applied(decidedMany, changes)
      const knowledge = knowledgeOf(after)
      expect([knowledge.sources.length, knowledge.memories.length, knowledge.erased.length]).toEqual([0, 0, 300])
      expect<unknown>(nextIds(knowledge).source).toBe("s301")
    }
  })

  test("a kept memory about an entity introduced in an erased source stands before physical redaction runs, and curationsUnderWay agrees before and after redaction", () => {
    const convA = SessionId.make("conv-a")
    const convB = SessionId.make("conv-b")
    const raw = journalOf(
      source("s1", parts(["user", "My sister Ana Silva lives in Porto."]), { from: { session: convA, turn: TurnNumber.make(1) } }),
      entity("n2", "Ana Silva", "person", "s1"),
      memory("m1", "Ana Silva lives in Porto.", [USER_ENTITY, "n2"], { from: "s1" }),
      curated("s1", 2),
      source("s2", parts(["user", "Ana Silva plays piano."]), { from: { session: convB, turn: TurnNumber.make(1) } }),
      memory("m2", "Ana Silva plays piano.", ["n2"], { from: "s2", quote: "Ana Silva plays piano." }),
      curated("s2", 1),
      source("s3", parts(["user", "Later turn of conv-a to reset."]), { from: { session: convA, turn: TurnNumber.make(2) } }),
      curated("s3", 0),
    )
    const beforeRedaction = marked(raw, decided(raw, [SourceId.make("s1")]))
    const afterRedaction = finished(beforeRedaction)
    const foldedBefore = knowledgeOf(beforeRedaction)
    const foldedAfter = knowledgeOf(afterRedaction)
    expect(foldedBefore.entities.map((one) => one.id)).toEqual(foldedAfter.entities.map((one) => one.id))
    expect(foldedBefore.memories.map((one) => [one.id, one.text, one.count])).toEqual([[MemoryId.make("m2"), "Ana Silva plays piano.", 1]])
    expect(foldedAfter.memories.map((one) => [one.id, one.text, one.count])).toEqual([[MemoryId.make("m2"), "Ana Silva plays piano.", 1]])
    expect(curationsUnderWay(beforeRedaction)).toEqual([])
    expect(curationsUnderWay(afterRedaction)).toEqual([])
  })
})

describe("an owner whose knowledge is kept apart (ADR 0046)", () => {
  test("an owner's knowledge session is named by the SHA-256 of the owner, the same each time, another for another owner", () => {
    const id = ownedKnowledgeId(OwnerId.make("operator-7"))
    expect<unknown>(id).toBe("plugin.knowledge/d0d93ebf17171259d8f03bea26410bb6108e0f6af80f5dcdf7f12edefa8daf6e")
    expect(ownedKnowledgeId(OwnerId.make("operator-7"))).toBe(id)
    expect(ownedKnowledgeId(OwnerId.make("operator-8"))).not.toBe(id)
    // An owner of any length is kept under an id of one length.
    expect(ownedKnowledgeId(OwnerId.make("x".repeat(200))).length).toBe(id.length)
  })

  test("an owner that is blank, too long, not well-formed or a plugin's is refused in words", () => {
    const refused = (owner: string) => Result.isFailure(ownerIdOf(owner))
    expect(refused("operator-7")).toBe(false)
    expect(refused("Ольга 😀")).toBe(false)
    expect(refused("")).toBe(true)
    expect(refused("   ")).toBe(true)
    expect(refused(" operator-7")).toBe(true)
    expect(refused("operator-7 ")).toBe(true)
    expect(refused(" plugin.knowledge")).toBe(true)
    expect(refused("x".repeat(201))).toBe(true)
    // A surrogate alone could not be told from U+FFFD once encoded: two owners would share one id.
    expect(refused("a\uD800")).toBe(true)
    expect(refused("\uDC00b")).toBe(true)
    expect(refused("plugin.knowledge")).toBe(true)
    expect(refused("plugin.tasks")).toBe(true)
    expect(Result.match(ownerIdOf("plugin.knowledge"), { onFailure: (problem) => problem, onSuccess: () => "" })).toContain("not a plugin's")
  })
})
