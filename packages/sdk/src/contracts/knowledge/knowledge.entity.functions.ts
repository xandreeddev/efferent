import { Option } from "effect"
import { dataOf, SessionId, stored, turnEnded, turnEndedEvent } from "@xandreed/core"
import type { Seq, StoredDraft, StoredEvent, TurnNumber } from "@xandreed/core"
import type { OwnerId, Redaction } from "../erasure/erasure.entity.js"
import { ownerKeyOf } from "../erasure/erasure.entity.functions.js"
import { mediaHashOf } from "../media/media.entity.functions.js"
import {
  aliasedEvent, ConversationKey, curatedEvent, curationFailedEvent, EntityId, entityEvent, knowledgeErasedEvent, knowledgeTombstoneEvent, memoryEndedEvent, memoryEvent,
  MemoryId, memoryRestatedEvent, NOT_CURATED, OWNED_KNOWLEDGE_PREFIX, SourceId, sourceEvent, SourceState, USER_ALIASES, USER_ENTITY, USER_NAME,
} from "./knowledge.entity.js"
import type {
  Erasures, KeptRecords, Knowledge, KnowledgeTombstoneData, KnownEntity, KnownMemory, KnownSource, Lineage, NextIds, SaidBy, SourceData, SourcePart, TombstonedTurn,
} from "./knowledge.entity.js"

/**
 * A text as names and quotes are compared: its words in lower case, one space between them. Case, accent marks
 * and punctuation do not tell two texts apart ("João" is "joao", "St Mary's" is "st mary s"). Every letter and
 * digit of every script is kept, never only a to z. Only the accent marks of Latin, Greek and Cyrillic letters
 * (U+0300 to U+036F) are taken off; the marks other scripts write inside a word stay in it.
 *
 * @public
 */
export const folded = (text: string): string =>
  text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, " ").trim()

/** Whether a folded text holds a folded name as a run of whole words: "ana silva" is in "my friend ana silva works", "ana" is not in "banana". */
export const holdsRun = (text: string, name: string): boolean => name.length > 0 && ` ${text} `.includes(` ${name} `)

/** Whether a text holds a quote, both folded: the quote's words, in order, whatever the case, the accents, the quote marks and the spacing. */
export const quoted = (text: string, quote: string): boolean => folded(quote).length > 0 && folded(text).includes(folded(quote))

/** The UTC day of a time in milliseconds, `YYYY-MM-DD`: how a prompt writes when something was said. A time that is no date reads as the first day there is. */
export const dayOf = (at: number): string => new Date(Number.isFinite(at) ? Math.min(Math.max(at, 0), 8.64e15) : 0).toISOString().slice(0, 10)

/** How each part of a source is labelled in the text a curator reads, by who said it. */
const LABELS: Record<SaidBy, string> = {
  user: "User: ",
  tool: "Tool ",
  assistant: "Assistant's final answer: ",
  host: "Host: ",
}

/**
 * One part of a source as a curator reads it: its label, then its text. A tool's part that names its call is the
 * call, then what it came to: `Tool lookupOrder, called with {"order":"QX-1"}, returned: shipped` (or `failed:`).
 */
export const partText = (part: SourcePart): string =>
  part.by === "tool" && part.call !== undefined
    ? `${LABELS.tool}${part.call.text}, ${part.call.failed ? "failed" : "returned"}: ${part.text}`
    : `${LABELS[part.by]}${part.text}`

/**
 * What a part says, to find names in: its text, and for a tool's part its call too. A name the model put in a
 * call's parameters still shows its entity to the curator; it is evidence of nothing (`evidenceOf`).
 */
export const saidText = (part: SourcePart): string => (part.by === "tool" && part.call !== undefined ? `${part.call.text}\n${part.text}` : part.text)

/**
 * A source as the text a curator reads: its parts in order, a line each, labelled by who said it (`User: …`,
 * `Tool …`, `Assistant's final answer: …`, `Host: …`). It is made from the parts each time and never stored.
 *
 * @public
 */
export const sourceText = (source: { readonly said: ReadonlyArray<SourcePart> }): string => source.said.map(partText).join("\n")

/**
 * What of a source a memory may rest on: what the user said, what a tool returned and what the host wrote, each
 * with who said it. Never the assistant's words, and never a tool call's name or parameters, which the model wrote:
 * a quote is looked for in a part's own text.
 */
export const evidenceOf = (source: { readonly said: ReadonlyArray<SourcePart> }): ReadonlyArray<{ readonly by: "user" | "tool" | "host"; readonly text: string }> =>
  source.said.flatMap((part) => (part.by === "assistant" ? [] : [{ by: part.by, text: part.text }]))

const PENDING: SourceState = { _tag: "Pending" }
const CURATED: SourceState = { _tag: "Curated" }

/** The user's entity, which every fold holds and no record stores. */
const USER: KnownEntity = { id: USER_ENTITY, name: USER_NAME, kind: "person", aliases: USER_ALIASES, source: Option.none() }

/**
 * What a knowledge session's journal holds (ADR 0022): a pure fold of its records, in order, that refuses no
 * journal.
 *
 * - `entities`: the user's first (`USER_ENTITY`), then each `plugin.knowledge.entity`, with the other names its
 *   `plugin.knowledge.aliased` records gave it, each once however often it was said.
 * - `memories`: every `plugin.knowledge.memory`, in the order written, with how often it was said (1, and one more
 *   for each `plugin.knowledge.restated`), when it was first and last said, the sources that said it, and how it
 *   ended, if a `plugin.knowledge.ended` names it. A memory that ended stays in the list: nothing is deleted.
 * - Every time of a memory is its source's `at`, when what the source holds happened, never when a record was
 *   stored: a turn curated a week late is still said on its own day, and ends what it ends on that day.
 * - `sources`: each `plugin.knowledge.source` with its state: `Pending`, `Curated` once a
 *   `plugin.knowledge.curated` names it, or `Failed` with how many tries and why the last failed. A source that
 *   was curated stays so, whatever failed before or after.
 *
 * - `erased`: the sources an erasure took out (`plugin.knowledge.erased`, ADR 0046) or decided to
 *   (`plugin.knowledge.tombstone`, ADR 0048). An entity one of them named stands while a memory of a kept source is
 *   about it.
 * - `erasures`: what the tombstones left (ADR 0048): their count, the turns they took out, and `unplaced`.
 *
 * A tombstone decides at once (ADR 0048): what its sources said and what was made of it is left out as the redaction
 * would take it out, and the contexts it names are left out, whether the redaction has run yet or not.
 *
 * A record it does not know is passed over. So is a record that names an id no earlier record made (a memory about
 * an entity that is not there, an end of a memory that is not there), one whose own id is taken, a second end of a
 * memory, and a restatement of a memory that ended.
 *
 * @public
 */
export const knowledgeOf = (journal: ReadonlyArray<StoredEvent>): Knowledge => {
  const decided = tombstonesOf(journal)
  if (decided.sources.size === 0 && decided.contexts.size === 0) return foldOf(journal, new Set(), new Set(), new Set())
  return foldOf(journal, new Set(erasedPlaces(journal, [...decided.sources])), decided.sources, decided.contexts)
}

/**
 * The fold of a knowledge session's journal as its records stand, the tombstones not applied: what an erasure reads
 * to make its redaction (ADR 0048). Never what recall or a curation reads: that is `knowledgeOf`.
 *
 * @public
 */
export const storedKnowledgeOf = (journal: ReadonlyArray<StoredEvent>): Knowledge => foldOf(journal, new Set(), new Set(), new Set())

/** The fold, the records at `hidden` left out, `decided` counted erased, and the contexts of `contextless` left out. */
const foldOf = (journal: ReadonlyArray<StoredEvent>, hidden: ReadonlySet<number>, decided: ReadonlySet<SourceId>, contextless: ReadonlySet<SourceId>): Knowledge => {
  const sources = new Map<SourceId, KnownSource>()
  const entities = new Map<EntityId, KnownEntity>([[USER.id, USER]])
  const memories = new Map<MemoryId, KnownMemory>()
  const erased = new Set<SourceId>(decided)
  let generation = 0
  const tombstones: Array<TombstonedTurn> = []
  let unplaced = false
  const withheld = { entities: new Set<EntityId>(), memories: new Set<MemoryId>() }
  for (const event of journal) {
    if (hidden.has(event.seq)) {
      // A record still stored keeps its id from every new one until the redaction takes it out.
      Option.map(dataOf(entityEvent, event), ({ id }) => withheld.entities.add(id))
      Option.map(dataOf(memoryEvent, event), ({ id }) => withheld.memories.add(id))
      continue
    }
    Option.map(dataOf(knowledgeErasedEvent, event), (data) => {
      for (const source of data.sources) erased.add(source)
    })
    Option.map(dataOf(knowledgeTombstoneEvent, event), (data) => {
      generation += 1
      tombstones.push(...data.turns)
      unplaced = unplaced || data.unplaced
    })
    Option.map(dataOf(sourceEvent, event), (data) => {
      const { context: _context, ...rest } = data
      const source: SourceData = contextless.has(data.id) ? rest : data
      if (!sources.has(source.id)) sources.set(source.id, { source, stored: event.at, state: PENDING })
    })
    Option.map(dataOf(entityEvent, event), ({ id, name, kind, source }) => {
      if (!entities.has(id) && (sources.has(source) || erased.has(source))) entities.set(id, { id, name, kind, aliases: [], source: Option.some(source) })
    })
    Option.map(dataOf(aliasedEvent, event), ({ id, alias, source }) => {
      const entity = entities.get(id)
      if (entity === undefined || !sources.has(source)) return
      const known = [entity.name, ...entity.aliases].map(folded)
      if (!known.includes(folded(alias))) entities.set(id, { ...entity, aliases: [...entity.aliases, alias] })
    })
    Option.map(dataOf(memoryEvent, event), ({ id, kind, text, about, quote, by, source, on }) => {
      const said = sources.get(source)
      if (memories.has(id) || said === undefined || about.some((entity) => !entities.has(entity))) return
      memories.set(id, { id, kind, text, about, quote, by, on: Option.fromNullishOr(on), count: 1, first: said.source.at, last: said.source.at, sources: [source], ended: Option.none() })
    })
    Option.map(dataOf(memoryRestatedEvent, event), ({ id, source }) => {
      const memory = memories.get(id)
      const said = sources.get(source)
      if (memory === undefined || Option.isSome(memory.ended) || said === undefined) return
      memories.set(id, {
        ...memory,
        count: memory.count + 1,
        first: Math.min(memory.first, said.source.at),
        last: Math.max(memory.last, said.source.at),
        sources: memory.sources.includes(source) ? memory.sources : [...memory.sources, source],
      })
    })
    Option.map(dataOf(memoryEndedEvent, event), ({ id, why, by, source }) => {
      const memory = memories.get(id)
      const said = sources.get(source)
      if (memory === undefined || Option.isSome(memory.ended) || said === undefined || (by !== undefined && !memories.has(by))) return
      memories.set(id, { ...memory, ended: Option.some({ at: said.source.at, why, by: Option.fromNullishOr(by) }) })
    })
    Option.map(dataOf(curatedEvent, event), ({ source }) => {
      const known = sources.get(source)
      if (known !== undefined) sources.set(source, { ...known, state: CURATED })
    })
    Option.map(dataOf(curationFailedEvent, event), ({ source, attempt, reason }) => {
      const known = sources.get(source)
      if (known === undefined) return
      sources.set(source, {
        ...known,
        state: SourceState.match(known.state, {
          Pending: (): SourceState => ({ _tag: "Failed", attempts: Math.max(1, attempt), reason }),
          Curated: (curated): SourceState => curated,
          Failed: ({ attempts }): SourceState => ({ _tag: "Failed", attempts: Math.max(attempts + 1, attempt), reason }),
        }),
      })
    })
  }
  return {
    entities: [...entities.values()],
    memories: [...memories.values()],
    sources: [...sources.values()],
    erased: [...erased],
    erasures: { generation, turns: tombstones, unplaced },
    withheld: { entities: [...withheld.entities], memories: [...withheld.memories] },
  }
}

/**
 * The memories that stand: those no `plugin.knowledge.ended` names, in the order written.
 *
 * @public
 */
export const standing = (knowledge: Knowledge): ReadonlyArray<KnownMemory> => knowledge.memories.filter((memory) => Option.isNone(memory.ended))

/**
 * What a memory replaced: the memories that ended with `id` as what came in their place, in the order written.
 * None for a memory that replaced nothing.
 *
 * @public
 */
export const endedBy = (knowledge: Knowledge, id: MemoryId): ReadonlyArray<KnownMemory> =>
  knowledge.memories.filter((memory) => Option.exists(memory.ended, (ended) => Option.contains(ended.by, id)))

/** One more than the highest number among ids of one letter (`n7` is 7): the number the next one takes. */
const numberAfter = (ids: ReadonlyArray<string>): number => 1 + ids.reduce((highest, id) => Math.max(highest, Number(id.slice(1))), 0)

/**
 * The ids the next source, entity and memory take: one more than the highest the knowledge holds of each. The
 * user's entity is `n1`, so the first stored entity is `n2`; a memory that ended is still held, so its id is not
 * given again, and neither is an erased source's.
 *
 * @public
 */
export const nextIds = (knowledge: Knowledge): NextIds => ({
  source: SourceId.make(`s${numberAfter([...knowledge.sources.map((one) => one.source.id), ...knowledge.erased])}`),
  entity: EntityId.make(`n${numberAfter([...knowledge.entities.map((one) => one.id), ...knowledge.withheld.entities])}`),
  memory: MemoryId.make(`m${numberAfter([...knowledge.memories.map((one) => one.id), ...knowledge.withheld.memories])}`),
})

/**
 * What a curation stored for one source, read back from the knowledge session's journal: every record that names the
 * source, by kind, in the order stored (`KeptRecords`). Pure, and it refuses no journal: what it does not know it
 * passes over. A client draws what a curation did from it, the same after a reload.
 *
 * @public
 */
export const keptFrom = (journal: ReadonlyArray<StoredEvent>, source: SourceId): KeptRecords => {
  const of = <D extends { readonly source: SourceId }>(read: (event: StoredEvent) => Option.Option<D>): ReadonlyArray<D> =>
    journal.flatMap((event) => Option.toArray(Option.filter(read(event), (data) => data.source === source)))
  return {
    entities: of((event) => dataOf(entityEvent, event)),
    aliases: of((event) => dataOf(aliasedEvent, event)),
    memories: of((event) => dataOf(memoryEvent, event)),
    restated: of((event) => dataOf(memoryRestatedEvent, event)),
    ended: of((event) => dataOf(memoryEndedEvent, event)),
    curated: Option.fromNullishOr(of((event) => dataOf(curatedEvent, event))[0]),
    failed: of((event) => dataOf(curationFailedEvent, event)),
  }
}

/**
 * The id of an owner's knowledge session (ADR 0046): `OWNED_KNOWLEDGE_PREFIX`, then the SHA-256 of the owner's UTF-8
 * bytes in hexadecimal, whatever the owner holds: 81 characters, safe for a file's name and a database's key, and
 * two owners never share one. It is read by this id, never looked for in a list, and an owner's vectors are kept in
 * the space of the same name.
 *
 * @public
 */
export const ownedKnowledgeId = (owner: OwnerId): SessionId => SessionId.make(`${OWNED_KNOWLEDGE_PREFIX}${ownerKeyOf(owner)}`)

/**
 * The key a knowledge session keeps a conversation under in its tombstones (ADR 0048): the SHA-256 of the knowledge
 * session's id, a line feed and the conversation's id, so no conversation's id is kept, and two knowledge sessions,
 * two owners', key one conversation apart.
 *
 * @public
 */
export const conversationKeyOf = (knowledge: SessionId, conversation: SessionId): ConversationKey =>
  ConversationKey.make(mediaHashOf(new TextEncoder().encode(`${knowledge}\n${conversation}`)))

/**
 * A conversation's lineage when nothing more is known of it: its own turns, all of them.
 *
 * @public
 */
export const ownLineage = (conversation: ConversationKey): Lineage => [{ conversation, through: Number.POSITIVE_INFINITY }]

/**
 * Where a turn of a conversation was first said (ADR 0048): the turn of the deepest conversation of its lineage whose
 * cut holds it. A branch's copied turn is the turn it copies.
 *
 * @public
 */
export const originOf = (turn: TurnNumber, lineage: Lineage): Option.Option<TombstonedTurn> => {
  const deepest = [...lineage].reverse().find((entry) => turn <= entry.through)
  return Option.map(Option.fromNullishOr(deepest), (entry) => ({ conversation: entry.conversation, turn }))
}

/** Whether the turn `turn` of a conversation of `lineage` is, or copies, the turn `said`. */
const traces = (lineage: Lineage, turn: number, said: TombstonedTurn): boolean =>
  said.turn === turn && lineage.some((entry) => entry.conversation === said.conversation && turn <= entry.through)

/**
 * Whether a turn is one an erasure took out (ADR 0048), by where it was first said: a turn of a branch that copies an
 * erased turn is erased too, whatever conversation and source id it comes under. `lineage` is the turn's
 * conversation's.
 *
 * @public
 */
export const tombstoned = (erasures: Erasures, turn: TurnNumber, lineage: Lineage): boolean =>
  erasures.turns.some((said) => traces(lineage, turn, said))

/**
 * Whether a source's context may hold a turn an erasure took out (ADRs 0046 and 0048): one of its own lineage's turns
 * not after it, by where each was first said and never by where a source was stored; or a source with no turn when
 * anything was erased, or after an erasure of a source that was no turn, taken as the worst case. `lineage` is the
 * source's conversation's.
 *
 * @public
 */
export const contextHeld = (erasures: Erasures, turn: Option.Option<TurnNumber>, lineage: Lineage): boolean =>
  erasures.unplaced
  || Option.match(turn, {
    onNone: () => erasures.generation > 0,
    onSome: (at) => erasures.turns.some((said) => said.turn <= at && traces(lineage, said.turn, said)),
  })

/** A conversation's lineage by its id, as the use case reads it: the kernel's rules need nothing more of a session. */
type LineageOf = (conversation: SessionId) => Lineage

/**
 * The tombstone an erasure of `sources` appends (ADR 0048), from the journal as stored: each of them that was a turn as
 * the turn it was first said (`lineageOf` gives each conversation's lineage, keyed), whether one was no turn, the
 * sources themselves, and every other source held whose context may hold one of their turns (`contextHeld`). Pure.
 *
 * @public
 */
export const tombstoneOf = (journal: ReadonlyArray<StoredEvent>, sources: ReadonlyArray<SourceId>, lineageOf: LineageOf): KnowledgeTombstoneData => {
  const named = new Set(sources)
  const all = storedKnowledgeOf(journal).sources.map((one) => one.source)
  const held = all.filter((one) => named.has(one.id))
  const turns = held.flatMap((one) => (one.from === undefined ? [] : Option.toArray(originOf(one.from.turn, lineageOf(one.from.session)))))
  const unplaced = held.some((one) => one.from === undefined)
  const erasures: Erasures = { generation: held.length > 0 ? 1 : 0, turns, unplaced }
  const contexts = all
    .filter((one) => !named.has(one.id) && one.context !== undefined)
    .filter((one) => contextHeld(erasures, Option.map(Option.fromNullishOr(one.from), (from) => from.turn), one.from === undefined ? [] : lineageOf(one.from.session)))
    .map((one) => one.id)
  return { turns, unplaced, sources: held.map((one) => one.id), contexts, whole: false }
}

/**
 * The tombstone an erasure of a whole knowledge session appends (ADR 0048): every source held, each turn where it was
 * first said, and `whole`. Pure.
 *
 * @public
 */
export const wholeTombstoneOf = (journal: ReadonlyArray<StoredEvent>, lineageOf: LineageOf): KnowledgeTombstoneData => ({
  ...tombstoneOf(journal, storedKnowledgeOf(journal).sources.map((one) => one.source.id), lineageOf),
  contexts: [],
  whole: true,
})

/**
 * What the tombstones of a journal decided that its records do not yet show (ADR 0048): the sources still held as
 * stored that a tombstone erases, the kept sources whose context one takes out that still hold it, and the place
 * of the last tombstone that erased the whole knowledge, with records before it not yet stubs. What `finishErasures`,
 * and every erasure before its own, redacts. Pure.
 *
 * @public
 */
export const unfinishedOf = (journal: ReadonlyArray<StoredEvent>): { readonly sources: ReadonlyArray<SourceId>; readonly contexts: ReadonlyArray<SourceId>; readonly whole: Option.Option<Seq> } => {
  const decided = tombstonesOf(journal)
  const held = storedKnowledgeOf(journal).sources.map((one) => one.source)
  const whole = Option.filter(decided.whole, (at) => erasureOfAll(journal, at).length > 0)
  return {
    sources: held.filter((one) => decided.sources.has(one.id)).map((one) => one.id),
    contexts: held.filter((one) => decided.contexts.has(one.id) && one.context !== undefined).map((one) => one.id),
    whole,
  }
}

/** Every tombstone's sources and contexts, and the place of the last one that erased the whole knowledge. */
const tombstonesOf = (journal: ReadonlyArray<StoredEvent>) => {
  const sources = new Set<SourceId>()
  const contexts = new Set<SourceId>()
  let whole = Option.none<Seq>()
  for (const event of journal) {
    Option.map(dataOf(knowledgeTombstoneEvent, event), (data) => {
      for (const source of data.sources) sources.add(source)
      for (const source of data.contexts) contexts.add(source)
      if (data.whole) whole = Option.some(event.seq)
    })
  }
  return { sources, contexts, whole }
}

/**
 * What a redaction changes in a knowledge session's journal to carry out what a tombstone decided (ADRs 0046 and
 * 0048): `sources` erased, and the context of each of `contexts` taken out. Each change is made from the record as
 * the journal holds it (`Redaction.was`), so a store refuses it once another writer changed that record. Pure.
 *
 * - Taken out, each replaced by `plugin.knowledge.erased`: every record of one of the sources (the
 *   source itself, and each entity, name, memory, restatement, end, `curated` with what its checks dropped and
 *   `failed` that names it); every restatement or end of a memory taken out, and every end whose
 *   replacement is one; every name of an entity taken out.
 * - Rewritten: each of `contexts` without its context, its `curated` without what its checks dropped (the curator's
 *   words, made over that context), and each `failed` of it stored in other words than the kernel's (an earlier
 *   release stored the curator's) with `NOT_CURATED.call`. Nothing reads a context but a curation of its source; a kept
 *   source not yet curated is curated without it.
 *
 * An entity an erased source made, this erasure's or an earlier one's, stays while a memory of a kept source is about
 * it: that memory names it; once none is, it goes. A memory a kept source said again goes with the source that said
 * it first, and the restatement with it. The stub at a source's own record names it, never what it said; every other
 * stub names none, so an erasure of many sources stores each once.
 *
 * @public
 */
export const erasureOf = (journal: ReadonlyArray<StoredEvent>, decided: { readonly sources: ReadonlyArray<SourceId>; readonly contexts: ReadonlyArray<SourceId> }): ReadonlyArray<Redaction> => {
  const named = new Set(decided.sources)
  const gone = new Set<number>(erasedPlaces(journal, decided.sources))
  const stub = stubOf(named)
  const rewritten = new Set(decided.contexts.filter((id) => !named.has(id)))
  return journal.flatMap((event): ReadonlyArray<Redaction> => {
    if (gone.has(event.seq)) return [{ place: event.seq, was: event, draft: stub(event) }]
    const withoutContext = Option.flatMap(Option.filter(dataOf(sourceEvent, event), (data) => rewritten.has(data.id) && data.context !== undefined), (data): Option.Option<Redaction> => {
      const { context: _context, ...rest } = data
      return Option.some({ place: event.seq, was: event, draft: stored(sourceEvent, rest) })
    })
    const withoutDropped = Option.flatMap(Option.filter(dataOf(curatedEvent, event), (data) => rewritten.has(data.source)), (data): Option.Option<Redaction> =>
      data.dropped.length === 0 ? Option.none() : Option.some({ place: event.seq, was: event, draft: stored(curatedEvent, { ...data, dropped: [] }) }))
    // A failure stored before the kernel kept its own words (ADR 0048) may hold the curator's, made over that context.
    const withoutWords = Option.flatMap(Option.filter(dataOf(curationFailedEvent, event), (data) => rewritten.has(data.source) && !FIXED_REASONS.has(data.reason)), (data): Option.Option<Redaction> =>
      Option.some({ place: event.seq, was: event, draft: stored(curationFailedEvent, { ...data, reason: NOT_CURATED.call }) }))
    return Option.toArray(Option.orElse(Option.orElse(withoutContext, () => withoutDropped), () => withoutWords))
  })
}

/** The words a failure of a curation is stored in: the kernel's own. */
const FIXED_REASONS: ReadonlySet<string> = new Set([NOT_CURATED.call, NOT_CURATED.reply, NOT_CURATED.review])

/** The reason a failed turn of an erased owner's knowledge session is left with: no words of what failed. */
const ERASED_REASON = "erased"

/**
 * What `eraseKnowledgeOf` changes in an owner's knowledge session to erase all of it before the place `before` (its
 * tombstone's; ADRs 0046 and 0048): every record that is not core's own and not a stub or a tombstone, replaced by
 * `plugin.knowledge.erased`, the stub at each source's record naming that source; and every failed turn's end left
 * with the reason `erased`, a failure's words being what a curation held. Each change is made from the record as the
 * journal holds it (`Redaction.was`). The session stays, its records' places, turns and times too (no words of what it
 * held): its stubs are what tells a later curation that its source is gone, and no source's id is given again. Pure.
 *
 * @public
 */
export const erasureOfAll = (journal: ReadonlyArray<StoredEvent>, before: Seq): ReadonlyArray<Redaction> => {
  const stub = stubOf(new Set(storedKnowledgeOf(journal).sources.map((one) => one.source.id)))
  return journal.filter((event) => event.seq < before).flatMap((event): ReadonlyArray<Redaction> => {
    if (event.name === knowledgeErasedEvent.name || event.name === knowledgeTombstoneEvent.name) return []
    if (!event.name.startsWith("core.")) return [{ place: event.seq, was: event, draft: stub(event) }]
    return Option.toArray(Option.flatMap(dataOf(turnEndedEvent, event), (data): Option.Option<Redaction> => (data.outcome._tag === "Failed" && data.outcome.reason !== ERASED_REASON
      ? Option.some({ place: event.seq, was: event, draft: turnEnded(data.turn, { _tag: "Failed", reason: ERASED_REASON }) })
      : Option.none())))
  })
}

/**
 * The stub that takes a record's place: at an erased source's own record it names that source; every other stub names
 * none. A source's record comes before every record made from it, so the fold knows it erased before it meets them,
 * and an erasure of many sources stores each once.
 */
const stubOf = (erased: ReadonlySet<SourceId>) => (event: StoredEvent): StoredDraft =>
  stored(knowledgeErasedEvent, { sources: Option.toArray(Option.filter(Option.map(dataOf(sourceEvent, event), (data) => data.id), (id) => erased.has(id))) })

/** The sources the stubs of a journal name: those a redaction took out. */
const stubbedOf = (journal: ReadonlyArray<StoredEvent>): ReadonlyArray<SourceId> =>
  journal.flatMap((event) => Option.match(dataOf(knowledgeErasedEvent, event), { onNone: () => [], onSome: (data) => data.sources }))

/** The places of a knowledge session's journal that hold what `sources` said or what was made of it, in order. */
const erasedPlaces = (journal: ReadonlyArray<StoredEvent>, sources: ReadonlyArray<SourceId>): ReadonlyArray<Seq> => {
  // An entity an earlier erasure's source made is erased with the last memory about it too.
  const erased = new Set<SourceId>([...sources, ...stubbedOf(journal)])
  const goneMemories = new Set<MemoryId>()
  const keptAbout = new Set<EntityId>()
  for (const event of journal) {
    Option.map(dataOf(memoryEvent, event), ({ id, about, source }) => {
      if (erased.has(source)) goneMemories.add(id)
      else for (const entity of about) keptAbout.add(entity)
    })
  }
  const goneEntities = new Set<EntityId>()
  for (const event of journal) {
    Option.map(dataOf(entityEvent, event), ({ id, source }) => {
      if (erased.has(source) && !keptAbout.has(id)) goneEntities.add(id)
    })
  }
  const named = (source: SourceId) => erased.has(source)
  const holds = (event: StoredEvent): boolean =>
    Option.exists(dataOf(sourceEvent, event), (data) => named(data.id))
    || Option.exists(dataOf(entityEvent, event), (data) => goneEntities.has(data.id))
    || Option.exists(dataOf(aliasedEvent, event), (data) => named(data.source) || goneEntities.has(data.id))
    || Option.exists(dataOf(memoryEvent, event), (data) => named(data.source))
    || Option.exists(dataOf(memoryRestatedEvent, event), (data) => named(data.source) || goneMemories.has(data.id))
    || Option.exists(dataOf(memoryEndedEvent, event), (data) => named(data.source) || goneMemories.has(data.id) || (data.by !== undefined && goneMemories.has(data.by)))
    || Option.exists(dataOf(curatedEvent, event), (data) => named(data.source))
    || Option.exists(dataOf(curationFailedEvent, event), (data) => named(data.source))
  return journal.filter(holds).map((event) => event.seq)
}
