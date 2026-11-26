import { Option } from "effect"
import { dataOf, SessionId, stored, turnEnded, turnEndedEvent } from "@xandreed/core"
import type { Seq, StoredDraft, StoredEvent } from "@xandreed/core"
import type { OwnerId, Redaction } from "../erasure/erasure.entity.js"
import { ownerKeyOf } from "../erasure/erasure.entity.functions.js"
import {
  aliasedEvent, curatedEvent, curationFailedEvent, EntityId, entityEvent, knowledgeErasedEvent, knowledgeTombstoneEvent, memoryEndedEvent, memoryEvent, MemoryId,
  memoryRestatedEvent, OWNED_KNOWLEDGE_PREFIX, SourceId, sourceEvent, SourceState, USER_ALIASES, USER_ENTITY, USER_NAME,
} from "./knowledge.entity.js"
import type {
  Erasures, KeptRecords, Knowledge, KnowledgeTombstoneData, KnownEntity, KnownMemory, KnownSource, Lineage, NextIds, SaidBy, SourceFrom, SourcePart,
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
 * - `erased`: the sources an erasure took out (`plugin.knowledge.erased`, ADR 0046). An entity one of them named
 *   stands, since the erasure kept it for a memory of a kept source that is about it.
 *
 * A record it does not know is passed over. So is a record that names an id no earlier record made (a memory about
 * an entity that is not there, an end of a memory that is not there), one whose own id is taken, a second end of a
 * memory, and a restatement of a memory that ended.
 *
 * @public
 */
export const knowledgeOf = (journal: ReadonlyArray<StoredEvent>): Knowledge => {
  const sources = new Map<SourceId, KnownSource>()
  const entities = new Map<EntityId, KnownEntity>([[USER.id, USER]])
  const memories = new Map<MemoryId, KnownMemory>()
  const erased = new Set<SourceId>()
  let generation = 0
  const tombstones: Array<SourceFrom> = []
  let unplaced = false
  for (const event of journal) {
    Option.map(dataOf(knowledgeErasedEvent, event), (data) => {
      for (const source of data.sources) erased.add(source)
    })
    Option.map(dataOf(knowledgeTombstoneEvent, event), (data) => {
      generation += 1
      tombstones.push(...data.turns)
      unplaced = unplaced || data.unplaced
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
  entity: EntityId.make(`n${numberAfter(knowledge.entities.map((one) => one.id))}`),
  memory: MemoryId.make(`m${numberAfter(knowledge.memories.map((one) => one.id))}`),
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
 * A session's lineage when nothing more is known of it: its own turns, all of them.
 *
 * @public
 */
export const ownLineage = (session: SessionId): Lineage => [{ session, through: Number.POSITIVE_INFINITY }]

/**
 * Where a turn was first said (ADR 0048): the turn of the deepest session of its lineage whose cut holds it. A branch's
 * copied turn is the turn it copies.
 *
 * @public
 */
export const originOf = (from: SourceFrom, lineage: Lineage): SourceFrom => {
  const deepest = [...lineage].reverse().find((entry) => from.turn <= entry.through)
  return deepest === undefined ? from : { session: deepest.session, turn: from.turn }
}

/** Whether the turn `turn` of a session of `lineage` is, or copies, the turn `said`. */
const traces = (lineage: Lineage, turn: number, said: SourceFrom): boolean =>
  said.turn === turn && lineage.some((entry) => entry.session === said.session && turn <= entry.through)

/**
 * Whether a turn is one an erasure took out (ADR 0048), by where it was first said: a turn of a branch that copies an
 * erased turn is erased too, whatever session and source id it comes under.
 *
 * @public
 */
export const tombstoned = (erasures: Erasures, from: SourceFrom, lineage: Lineage): boolean =>
  erasures.turns.some((said) => traces(lineage, from.turn, said))

/**
 * Whether a source's context may hold a turn an erasure took out (ADRs 0046 and 0048): one of its own lineage's turns
 * not after it, by where each was first said and never by where a source was stored; or a source with no turn when
 * anything was erased, or after an erasure of a source that was no turn, taken as the worst case.
 *
 * @public
 */
export const contextHeld = (erasures: Erasures, from: Option.Option<SourceFrom>, lineage: Lineage): boolean =>
  erasures.unplaced
  || Option.match(from, {
    onNone: () => erasures.generation > 0,
    onSome: (at) => erasures.turns.some((said) => said.turn <= at.turn && traces(lineage, said.turn, said)),
  })

/**
 * The tombstone an erasure of `sources` appends (ADR 0048): each source that was a turn as the turn it was first said,
 * and whether one was no turn. Pure, given each conversation's lineage.
 *
 * @public
 */
export const tombstoneOf = (journal: ReadonlyArray<StoredEvent>, sources: ReadonlyArray<SourceId>, lineageOf: (session: SessionId) => Lineage = ownLineage): KnowledgeTombstoneData => {
  const named = new Set(sources)
  const held = knowledgeOf(journal).sources.filter((one) => named.has(one.source.id)).map((one) => one.source)
  return {
    turns: held.flatMap((one) => (one.from === undefined ? [] : [originOf(one.from, lineageOf(one.from.session))])),
    unplaced: held.some((one) => one.from === undefined),
  }
}

/**
 * What `eraseSources` changes in a knowledge session's journal to erase `sources` (ADR 0046), in order. Pure.
 *
 * - Taken out, each replaced by `plugin.knowledge.erased`: every record of one of them (the
 *   source itself, and each entity, name, memory, restatement, end, `curated` with what its checks dropped and
 *   `failed` with its reason that names it); every restatement or end of a memory taken out, and every end whose
 *   replacement is one; every name of an entity taken out.
 * - Rewritten: every kept source whose context may hold what an erased source said (`contextHeld` over this erasure's
 *   tombstone: a turn whose lineage holds an erased turn not after it, or a source the erasure cannot place), told by
 *   where the turns were first said and never by where sources were stored; and the `curated` record of each, without
 *   what its checks dropped (the curator's words, made over that context). Nothing reads a context but a curation of
 *   its source; a kept source not yet curated is curated without it.
 *
 * An entity an erased source made, this erasure's or an earlier one's, stays while a memory of a kept source is about
 * it: that memory names it; once none is, it goes. A memory a kept source said again goes with the source that said
 * it first, and the restatement with it. The stub at a source's own record names it, never what it said; every other
 * stub names none, so an erasure of many sources stores each once. `lineageOf` gives each conversation's lineage
 * (`ownLineage` when it is not given).
 *
 * @public
 */
export const erasureOf = (journal: ReadonlyArray<StoredEvent>, sources: ReadonlyArray<SourceId>, lineageOf: (session: SessionId) => Lineage = ownLineage): ReadonlyArray<Redaction> => {
  const named = new Set(sources)
  const tombstone = tombstoneOf(journal, sources, lineageOf)
  const held = knowledgeOf(journal).sources.some((one) => named.has(one.source.id))
  const erasures: Erasures = { generation: held ? 1 : 0, turns: tombstone.turns, unplaced: tombstone.unplaced }
  const gone = new Set<number>(erasedPlaces(journal, sources))
  const stub = stubOf(named)
  const rewritten = new Set<SourceId>()
  for (const event of journal) {
    Option.map(dataOf(sourceEvent, event), (data) => {
      const from = Option.fromNullishOr(data.from)
      const lineage = Option.match(from, { onNone: () => [], onSome: (at) => lineageOf(at.session) })
      if (!gone.has(event.seq) && data.context !== undefined && contextHeld(erasures, from, lineage)) rewritten.add(data.id)
    })
  }
  return journal.flatMap((event): ReadonlyArray<Redaction> => {
    if (gone.has(event.seq)) return [{ place: event.seq, draft: stub(event) }]
    const withoutContext = Option.flatMap(Option.filter(dataOf(sourceEvent, event), (data) => rewritten.has(data.id)), (data): Option.Option<Redaction> => {
      const { context: _context, ...rest } = data
      return Option.some({ place: event.seq, draft: stored(sourceEvent, rest) })
    })
    const withoutDropped = Option.flatMap(Option.filter(dataOf(curatedEvent, event), (data) => rewritten.has(data.source)), (data): Option.Option<Redaction> =>
      data.dropped.length === 0 ? Option.none() : Option.some({ place: event.seq, draft: stored(curatedEvent, { ...data, dropped: [] }) }))
    return Option.toArray(Option.orElse(withoutContext, () => withoutDropped))
  })
}

/** The reason a failed turn of an erased owner's knowledge session is left with: no words of what failed. */
const ERASED_REASON = "erased"

/**
 * What `eraseKnowledgeOf` changes in an owner's knowledge session to erase all of it (ADRs 0046 and 0048): every record
 * that is not core's own and not a stub or a tombstone, replaced by `plugin.knowledge.erased`, the stub at each
 * source's record naming that source; and every failed turn's end left with the reason `erased`, a failure's words
 * being what a curation held. The session stays, its records' places, turns and times too (no words of what it held):
 * its stubs are what tells a later curation that its source is gone, and no source's id is given again. Pure.
 *
 * @public
 */
export const erasureOfAll = (journal: ReadonlyArray<StoredEvent>): ReadonlyArray<Redaction> => {
  const stub = stubOf(new Set(knowledgeOf(journal).sources.map((one) => one.source.id)))
  return journal.flatMap((event): ReadonlyArray<Redaction> => {
    if (event.name === knowledgeErasedEvent.name || event.name === knowledgeTombstoneEvent.name) return []
    if (!event.name.startsWith("core.")) return [{ place: event.seq, draft: stub(event) }]
    return Option.toArray(Option.flatMap(dataOf(turnEndedEvent, event), (data) => (data.outcome._tag === "Failed" && data.outcome.reason !== ERASED_REASON
      ? Option.some({ place: event.seq, draft: turnEnded(data.turn, { _tag: "Failed", reason: ERASED_REASON }) })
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

/** The places of a knowledge session's journal that hold what `sources` said or what was made of it, in order. */
const erasedPlaces = (journal: ReadonlyArray<StoredEvent>, sources: ReadonlyArray<SourceId>): ReadonlyArray<Seq> => {
  // An entity an earlier erasure's source made is erased with the last memory about it too.
  const erased = new Set<SourceId>([...sources, ...knowledgeOf(journal).erased])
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
