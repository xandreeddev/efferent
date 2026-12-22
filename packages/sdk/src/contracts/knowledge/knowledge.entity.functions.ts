import { Option } from "effect"
import { dataOf, SessionId, stored, turnEnded, turnEndedEvent } from "@xandreed/core"
import type { StoredDraft, StoredEvent, TurnNumber } from "@xandreed/core"
import type { Generation, OwnerId, Redaction } from "../erasure/erasure.entity.js"
import { ownerKeyOf, redactedEvent } from "../erasure/erasure.entity.functions.js"
import { mediaHashOf } from "../media/media.entity.functions.js"
import {
  aliasedEvent, ConversationKey, curatedEvent, curationFailedEvent, curationRetriedEvent, EntityId, entityEvent, knowledgeErasedEvent, knowledgeTombstoneEvent, memoryEndedEvent, memoryEvent,
  MemoryId, memoryRestatedEvent, OWNED_KNOWLEDGE_PREFIX, SourceId, sourceEvent, SourceState, USER_ALIASES, USER_ENTITY, USER_NAME,
} from "./knowledge.entity.js"
import type {
  Erasures, KeptRecords, Knowledge, KnowledgeTombstoneData, KnownEntity, KnownMemory, KnownSource, MemoryEndedData, NextIds, SaidBy, SourceData, SourcePart,
  TombstonedTurn,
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
 * - `erasures`: what the tombstones left (ADR 0048): their count, and the turns and conversations they took out.
 *
 * It folds `visibleRecords(journal)`: a tombstone decides at once (ADR 0048), so what its sources said, what was made
 * of it and what the curations of the sources it resets made is left out as the redaction would take it out, whether
 * the redaction has run yet or not.
 *
 * A record it does not know is passed over. So is a record that names an id no earlier record made (a memory about
 * an entity that is not there, an end of a memory that is not there), one whose own id is taken, a second end of a
 * memory, and a restatement of a memory that ended.
 *
 * @public
 */
export const knowledgeOf = (journal: ReadonlyArray<StoredEvent>): Knowledge => {
  const decided = decidedOf(journal)
  const withheld = { entities: new Set<EntityId>(), memories: new Set<MemoryId>() }
  for (const event of journal) {
    if (!decided.hidden.has(event.seq)) continue
    // A record still stored keeps its id from every new one until the redaction takes it out.
    Option.map(dataOf(entityEvent, event), ({ id }) => withheld.entities.add(id))
    Option.map(dataOf(memoryEvent, event), ({ id }) => withheld.memories.add(id))
  }
  return { ...foldOf(visibleOf(journal, decided), decided.erased), withheld: { entities: [...withheld.entities], memories: [...withheld.memories] } }
}

/** The fold of records as given: never exported, so no reader folds the journal as stored (ADR 0048). */
const foldOf = (journal: ReadonlyArray<StoredEvent>, initialErased: Iterable<SourceId> = []): Knowledge => {
  const sources = new Map<SourceId, KnownSource>()
  const entities = new Map<EntityId, KnownEntity>([[USER.id, USER]])
  const memories = new Map<MemoryId, KnownMemory>()
  const erased = new Set<SourceId>(initialErased)
  let generation = 0
  const tombstones: Array<TombstonedTurn> = []
  const conversations = new Set<ConversationKey>()
  for (const event of journal) {
    Option.map(dataOf(knowledgeErasedEvent, event), (data) => {
      for (const source of data.sources) erased.add(source)
    })
    Option.map(dataOf(knowledgeTombstoneEvent, event), (data) => {
      generation += 1
      tombstones.push(...data.turns)
      for (const conversation of data.conversations) conversations.add(conversation)
      for (const source of data.sources) erased.add(source)
    })
    Option.map(dataOf(sourceEvent, event), (source) => {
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
    Option.map(dataOf(memoryEvent, event), ({ id, kind, text, about, quote, by, source, on, replaces }) => {
      const said = sources.get(source)
      if (memories.has(id) || said === undefined || about.some((entity) => !entities.has(entity))) return
      memories.set(id, { id, kind, text, about, quote, by, on: Option.fromNullishOr(on), count: 1, first: said.source.at, last: said.source.at, sources: [source], ended: Option.none() })
      // What it replaces ends with it, as an end naming it in `by` would end it (ADR 0049): one that stands, once.
      for (const old of replaces?.ids ?? []) {
        const memory = memories.get(old)
        if (memory === undefined || old === id || Option.isSome(memory.ended)) continue
        memories.set(old, { ...memory, ended: Option.some({ at: said.source.at, why: replaces?.why ?? "changed", by: Option.some(id) }) })
      }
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
    erasures: { generation, turns: tombstones, conversations: [...conversations] },
    withheld: { entities: [], memories: [] },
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
 * source, by kind, in the order stored (`KeptRecords`), among the records a reader may show (`visibleRecords`), so
 * nothing a tombstone takes out is read back. Pure, and it refuses no journal: what it does not know it passes over.
 * A client draws what a curation did from it, the same after a reload.
 *
 * @public
 */
export const keptFrom = (journal: ReadonlyArray<StoredEvent>, source: SourceId): KeptRecords => {
  const visible = visibleRecords(journal)
  const of = <D extends { readonly source: SourceId }>(read: (event: StoredEvent) => Option.Option<D>): ReadonlyArray<D> =>
    visible.flatMap((event) => Option.toArray(Option.filter(read(event), (data) => data.source === source)))
  return {
    entities: of((event) => dataOf(entityEvent, event)),
    aliases: of((event) => dataOf(aliasedEvent, event)),
    memories: of((event) => dataOf(memoryEvent, event)),
    restated: of((event) => dataOf(memoryRestatedEvent, event)),
    // An end is its own record, or what a memory replaces in its record (ADR 0049), read as the end it stands for.
    ended: visible.flatMap((event): ReadonlyArray<MemoryEndedData> => [
      ...Option.toArray(Option.filter(dataOf(memoryEndedEvent, event), (data) => data.source === source)),
      ...Option.match(Option.filter(dataOf(memoryEvent, event), (data) => data.source === source), {
        onNone: () => [],
        onSome: (data) => (data.replaces?.ids ?? []).map((id): MemoryEndedData => ({ id, why: data.replaces?.why ?? "changed", by: data.id, source })),
      }),
    ]),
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
 * Whether a turn is one an erasure took out (ADR 0048): the turn itself, or a turn of a conversation an erasure took
 * out whole, by the conversation's key. A branch is a conversation of its own: a turn it copied is its own turn, and
 * an erasure in the conversation it was cut from does not reach it.
 */
export const tombstoned = (erasures: Erasures, conversation: ConversationKey, turn: TurnNumber): boolean =>
  erasures.conversations.includes(conversation) || erasures.turns.some((said) => said.conversation === conversation && said.turn === turn)

/**
 * Whether the context a host gives with a new source of `turn` may hold a turn an erasure took out (ADR 0048): an
 * earlier turn of the same conversation was erased, and the host reads its context again from the conversation, which
 * still holds it.
 */
export const contextHeld = (erasures: Erasures, conversation: ConversationKey, turn: TurnNumber): boolean =>
  erasures.turns.some((said) => said.conversation === conversation && said.turn < turn)

/**
 * The tombstone an erasure of `sources` from the knowledge session `knowledge` appends (ADR 0048), from what a reader
 * sees of its journal (`knowledgeOf`): the sources held among them, with every other source of one of their turns
 * (the turn kept twice, under two ids); those turns, keyed; and every later source of the same conversations
 * (`reset`: a turn after one erased, whose curation may have been made with it in view, as context or as what was
 * known). A source that names no conversation is erased alone. Pure.
 *
 * @public
 */
export const tombstoneOf = (knowledge: SessionId, journal: ReadonlyArray<StoredEvent>, sources: ReadonlyArray<SourceId>): KnowledgeTombstoneData => {
  const all = knowledgeOf(journal).sources.map((one) => one.source)
  const named = new Set(sources)
  const keys = all.map((one) => ({
    source: one,
    at: Option.map(Option.fromNullishOr(one.from), (from) => ({ conversation: conversationKeyOf(knowledge, from.session), turn: from.turn })),
  }))
  const turns = new Map<string, TombstonedTurn>()
  const minTurn = new Map<ConversationKey, number>()
  for (const { source, at } of keys) {
    if (!named.has(source.id) || Option.isNone(at)) continue
    turns.set(`${at.value.conversation} ${at.value.turn}`, at.value)
    const earlier = minTurn.get(at.value.conversation)
    if (earlier === undefined || at.value.turn < earlier) minTurn.set(at.value.conversation, at.value.turn)
  }
  const erased = keys.filter(({ source, at }) => named.has(source.id) || Option.exists(at, (one) => turns.has(`${one.conversation} ${one.turn}`))).map(({ source }) => source)
  const gone = new Set(erased.map((one) => one.id))
  const reset = keys
    .filter(({ source, at }) => !gone.has(source.id) && Option.exists(at, (one) => {
      const floor = minTurn.get(one.conversation)
      return floor !== undefined && floor < one.turn
    }))
    .map(({ source }) => source)
  return { turns: [...turns.values()], conversations: [], sources: erased.map((one) => one.id), reset: reset.map((one) => one.id), whole: false }
}

/**
 * The tombstone an erasure of a whole conversation from the knowledge session `knowledge` appends (ADR 0048): the
 * conversation's key, so no turn of it is curated again, and every source of it a reader sees. Pure.
 *
 * @public
 */
export const conversationTombstoneOf = (knowledge: SessionId, journal: ReadonlyArray<StoredEvent>, conversation: SessionId): KnowledgeTombstoneData => ({
  turns: [],
  conversations: [conversationKeyOf(knowledge, conversation)],
  sources: knowledgeOf(journal).sources.filter((one) => one.source.from?.session === conversation).map((one) => one.source.id),
  reset: [],
  whole: false,
})

/**
 * The tombstone an erasure of a whole knowledge session `knowledge` appends (ADR 0048): every source a reader sees,
 * each turn of one, keyed, so none is curated again, and `whole`, which takes out every record before it but core's
 * own. Pure.
 *
 * @public
 */
export const wholeTombstoneOf = (knowledge: SessionId, journal: ReadonlyArray<StoredEvent>): KnowledgeTombstoneData => {
  const all = knowledgeOf(journal).sources.map((one) => one.source)
  return {
    turns: all.flatMap((one) => (one.from === undefined ? [] : [{ conversation: conversationKeyOf(knowledge, one.from.session), turn: one.from.turn }])),
    conversations: [],
    sources: all.map((one) => one.id),
    reset: [],
    whole: true,
  }
}

/**
 * The curations of a knowledge journal still under way (ADR 0049): each source whose latest start, its own record or
 * a try again of it (`plugin.knowledge.retried`), nothing settled since (no `curated`, no `failed` after it), with when
 * that start was stored, by the store's clock, and its place. A curation that died leaves its start unsettled; its
 * reader bounds how long that counts. Pure.
 *
 * @public
 */
export const curationsUnderWay = (journal: ReadonlyArray<StoredEvent>): ReadonlyArray<{ readonly source: SourceId; readonly since: number; readonly place: number }> => {
  const started = new Map<SourceId, { readonly source: SourceId; readonly since: number; readonly place: number }>()
  for (const event of journal) {
    Option.map(dataOf(sourceEvent, event), ({ id }) => started.set(id, { source: id, since: event.at, place: event.seq }))
    Option.map(dataOf(curationRetriedEvent, event), ({ source }) => started.set(source, { source, since: event.at, place: event.seq }))
    Option.map(dataOf(curatedEvent, event), ({ source }) => started.delete(source))
    Option.map(dataOf(curationFailedEvent, event), ({ source }) => started.delete(source))
    Option.map(dataOf(knowledgeTombstoneEvent, event), (data) => {
      if (data.whole) started.clear()
      for (const source of data.sources) started.delete(source)
      for (const source of data.reset) started.delete(source)
    })
  }
  return [...started.values()]
}

/**
 * Whether an owner's space of `VectorSpaces` still owes a drop to an erasure of their knowledge (ADR 0049): a tombstone
 * of the journal owes one (`drop`) and no drop since it was stored was recorded in it (`dropped`). Decided from the
 * journal alone: no generation of the space can tell a drop made after the tombstone from another erasure's made
 * between this one's read and its tombstone. Pure.
 *
 * @public
 */
export const owedDrop = (journal: ReadonlyArray<StoredEvent>): boolean => paidBy(journal).length > 0

/**
 * What a drop of an owner's space pays (ADR 0049): each tombstone of `journal`, read just before the drop began, that
 * owes one, rewritten as paid (`dropped`), a compare and set of the record it was read from. Only these: a tombstone
 * stored after the drop began may erase a sentence a request put after it. Pure.
 *
 * @public
 */
export const paidBy = (journal: ReadonlyArray<StoredEvent>): ReadonlyArray<Redaction> =>
  journal.flatMap((event) => Option.toArray(Option.flatMap(dataOf(knowledgeTombstoneEvent, event), (data): Option.Option<Redaction> =>
    data.drop === undefined || data.dropped === true ? Option.none() : Option.some({ place: event.seq, was: event, draft: stored(knowledgeTombstoneEvent, { ...data, dropped: true }) }))))

/** What the tombstones of a journal decided (ADR 0048), read once for every reader and every redaction. */
interface Decided {
  /** Failures before this tombstone may quote erased text, even when it named no stored sources. */
  readonly latest: number
  /** The places of the records the tombstones take out. */
  readonly hidden: ReadonlySet<number>
  /** The sources whose context a tombstone takes out. */
  readonly contextless: ReadonlySet<SourceId>
  /** The sources erased: a tombstone's, and those an earlier redaction's stubs name. */
  readonly erased: ReadonlySet<SourceId>
  /** The memories taken out, which a kept memory's `replaces` names no more (ADR 0049). */
  readonly goneMemories: ReadonlySet<MemoryId>
}

const NOTHING_DECIDED: Decided = { latest: 0, hidden: new Set(), contextless: new Set(), erased: new Set(), goneMemories: new Set() }

/**
 * What the tombstones of a journal decided: the records they take out and the contexts. Every record of an erased
 * source; every record a reset source's curation made before the tombstone that reset it (never its source record, and
 * never what a later curation of it made); every restatement or end of a memory taken out, and every end whose
 * replacement is one; every entity an erased or reset source made that no kept memory is about, with its names; and
 * every record before the last whole erasure's tombstone that is not core's own, a stub or a tombstone.
 */
const decidedOf = (journal: ReadonlyArray<StoredEvent>): Decided => {
  // An entity an earlier erasure's source made is erased with the last memory about it too.
  const erased = new Set<SourceId>(stubbedOf(journal))
  const resetBefore = new Map<SourceId, number>()
  let latest = 0
  let whole = 0
  for (const event of journal) {
    Option.map(dataOf(knowledgeTombstoneEvent, event), (data) => {
      latest = event.seq
      for (const source of data.sources) erased.add(source)
      for (const source of data.reset) resetBefore.set(source, event.seq)
      if (data.whole) whole = event.seq
    })
  }
  if (erased.size === 0 && resetBefore.size === 0 && whole === 0) return latest === 0 ? NOTHING_DECIDED : { ...NOTHING_DECIDED, latest }
  const named = (source: SourceId, at: number) => erased.has(source) || (resetBefore.get(source) ?? 0) > at
  const goneMemories = new Set<MemoryId>()
  const keptAbout = new Set<EntityId>()
  for (const event of journal) {
    Option.map(dataOf(memoryEvent, event), ({ id, about, source }) => {
      if (named(source, event.seq) || event.seq < whole) goneMemories.add(id)
      else for (const entity of about) keptAbout.add(entity)
    })
  }
  const goneEntities = new Set<EntityId>()
  for (const event of journal) {
    Option.map(dataOf(entityEvent, event), ({ id, source }) => {
      if ((named(source, event.seq) && !keptAbout.has(id)) || event.seq < whole) goneEntities.add(id)
    })
  }
  const before = (event: StoredEvent) =>
    event.seq < whole && !event.name.startsWith("core.") && event.name !== knowledgeErasedEvent.name && event.name !== knowledgeTombstoneEvent.name
  const holds = (event: StoredEvent): boolean =>
    before(event)
    || Option.exists(dataOf(sourceEvent, event), (data) => erased.has(data.id))
    || Option.exists(dataOf(entityEvent, event), (data) => goneEntities.has(data.id))
    || Option.exists(dataOf(aliasedEvent, event), (data) => named(data.source, event.seq) || goneEntities.has(data.id))
    || Option.exists(dataOf(memoryEvent, event), (data) => named(data.source, event.seq))
    || Option.exists(dataOf(memoryRestatedEvent, event), (data) => named(data.source, event.seq) || goneMemories.has(data.id))
    || Option.exists(dataOf(memoryEndedEvent, event), (data) => named(data.source, event.seq) || goneMemories.has(data.id) || (data.by !== undefined && goneMemories.has(data.by)))
    || Option.exists(dataOf(curatedEvent, event), (data) => named(data.source, event.seq))
    || Option.exists(dataOf(curationFailedEvent, event), (data) => named(data.source, event.seq))
    || Option.exists(dataOf(curationRetriedEvent, event), (data) => named(data.source, event.seq))
  const hidden = new Set(journal.filter(holds).map((event) => event.seq))
  return { latest, hidden, contextless: new Set(resetBefore.keys()), erased, goneMemories }
}

/**
 * A kept memory's record without the memories taken out among what it replaces (ADR 0049), as an end naming one is
 * taken out: none when it names none of them.
 */
const withoutGoneReplaced = (event: StoredEvent, gone: ReadonlySet<MemoryId>): Option.Option<StoredDraft> =>
  Option.flatMap(dataOf(memoryEvent, event), ({ replaces, ...rest }) => {
    if (replaces === undefined || !replaces.ids.some((id) => gone.has(id))) return Option.none()
    const kept = replaces.ids.filter((id) => !gone.has(id))
    const [first, ...more] = kept
    return Option.some(stored(memoryEvent, first === undefined ? rest : { ...rest, replaces: { ids: [first, ...more], why: replaces.why } }))
  })

const ERASED_REASON = "erased"

/**
 * The replacement for a record a reader keeps. A tombstone covers earlier failed turns immediately, including when
 * the store could not redact them. Physical redaction also clears all failures present when it runs (ADR 0048).
 */
const rewritten = (event: StoredEvent, decided: Decided, failuresBefore: number): Option.Option<StoredDraft> => {
  if (event.name === sourceEvent.name) return Option.flatMap(dataOf(sourceEvent, event), ({ context, ...rest }) =>
    context !== undefined && decided.contextless.has(rest.id) ? Option.some(stored(sourceEvent, rest)) : Option.none())
  if (event.name === turnEndedEvent.name && event.seq < failuresBefore) return Option.flatMap(dataOf(turnEndedEvent, event), ({ turn, outcome }) =>
    outcome._tag === "Failed" && outcome.reason !== ERASED_REASON
      ? Option.some(turnEnded(turn, { _tag: "Failed", reason: ERASED_REASON }))
      : Option.none())
  return withoutGoneReplaced(event, decided.goneMemories)
}

/** The records of `journal` as `decided` leaves them. */
const visibleOf = (journal: ReadonlyArray<StoredEvent>, decided: Decided): ReadonlyArray<StoredEvent> =>
  decided === NOTHING_DECIDED
    ? journal
    : journal.flatMap((event) => {
      if (decided.hidden.has(event.seq)) return []
      return [Option.match(rewritten(event, decided, decided.latest), { onNone: () => event, onSome: (draft) => redactedEvent(event, draft) })]
    })

/**
 * The records of a knowledge session's journal that a reader may show (ADR 0048): every record a tombstone takes out
 * left out, each reset source without its context and earlier failed turns with their reasons erased, even when
 * the redaction has yet to run. What
 * `knowledgeOf` folds and `keptFrom` reads, and what a client that reads the records itself reads, never the journal as
 * stored. Pure.
 *
 * @public
 */
export const visibleRecords = (journal: ReadonlyArray<StoredEvent>): ReadonlyArray<StoredEvent> => visibleOf(journal, decidedOf(journal))

/**
 * What a redaction changes in a knowledge session's journal to carry out what its tombstones decided and its records
 * do not show yet (ADRs 0046 and 0048). Each change is made from the record as the journal holds it
 * (`Redaction.was`), so a store refuses it once another writer changed that record; with everything carried out, it
 * is none. Pure.
 *
 * - Taken out, each replaced by `plugin.knowledge.erased`: every record a reader no longer sees (`visibleRecords`):
 *   every record of an erased source, every record a reset source's curation made before it was reset, every
 *   restatement or end of a memory taken out and every end whose replacement is one, every entity taken out with its
 *   names, and every record but core's own before a whole erasure's tombstone. The stub at an erased source's own
 *   record names that source, never what it said; every other stub names none, so an erasure of many sources stores
 *   each once.
 * - Rewritten: each reset source without its context, every kept memory without the memories taken out among what it
 *   replaces (ADR 0049), and every failed turn's end with the reason `erased`, a failure's words (a listener's, a
 *   store's) being what may quote what was erased.
 *
 * An entity an erased source made, this erasure's or an earlier one's, stays while a memory of a kept source is about
 * it: that memory names it; once none is, it goes. A memory a kept source said again goes with the source that said
 * it first, and the restatement with it. The session stays, its records' places, turns and times too: its stubs are
 * what tells a later curation that its source is gone, and no source's id is given again.
 *
 * @public
 */
export const erasureOf = (journal: ReadonlyArray<StoredEvent>): ReadonlyArray<Redaction> => {
  const decided = decidedOf(journal)
  const stub = stubOf(decided.erased)
  return journal.flatMap((event): ReadonlyArray<Redaction> => {
    if (decided.hidden.has(event.seq)) return [{ place: event.seq, was: event, draft: stub(event) }]
    return Option.toArray(Option.map(rewritten(event, decided, Number.POSITIVE_INFINITY), (draft) => ({ place: event.seq, was: event, draft })))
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

/**
 * The sources that tombstones in `journal` reset for re-curation (`curateAgain`), and that still wait in `Pending`
 * state: optionally filtered to tombstones that erased at least one source in `erasedSources`. Replaces ad-hoc host
 * loops over `knowledgeTombstoneEvent` after an erasure or retry.
 *
 * @public
 */
export const resetSourcesOf = (
  journal: ReadonlyArray<StoredEvent>,
  erasedSources?: ReadonlyArray<SourceId>,
): ReadonlyArray<SourceId> => {
  const filter = erasedSources === undefined ? undefined : new Set<SourceId>(erasedSources)
  const pending = new Set<SourceId>(
    knowledgeOf(journal).sources
      .filter((known) => known.state._tag === "Pending")
      .map((known) => known.source.id),
  )
  const seen = new Set<SourceId>()
  const out: Array<SourceId> = []
  for (const event of journal) {
    Option.match(dataOf(knowledgeTombstoneEvent, event), {
      onNone: () => {},
      onSome: (tombstone) => {
        if (filter !== undefined && !tombstone.sources.some((id) => filter.has(id))) return
        for (const id of tombstone.reset) {
          if (pending.has(id) && !seen.has(id)) {
            seen.add(id)
            out.push(id)
          }
        }
      },
    })
  }
  return out
}
