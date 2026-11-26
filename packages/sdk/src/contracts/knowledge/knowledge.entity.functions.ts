import { Option, Result, Schema } from "effect"
import { dataOf, SessionId, stored } from "@xandreed/core"
import type { Seq, StoredDraft, StoredEvent } from "@xandreed/core"
import type { Redaction } from "../erasure/erasure.entity.js"
import { mediaHashOf } from "../media/media.entity.functions.js"
import {
  aliasedEvent, curatedEvent, curationFailedEvent, EntityId, entityEvent, knowledgeErasedEvent, memoryEndedEvent, memoryEvent, MemoryId, memoryRestatedEvent,
  OWNED_KNOWLEDGE_PREFIX, OwnerId, SourceId, sourceEvent, SourceState, USER_ALIASES, USER_ENTITY, USER_NAME,
} from "./knowledge.entity.js"
import type { ErasedSource, ErasedTurn, KeptRecords, Knowledge, KnownEntity, KnownMemory, KnownSource, NextIds, SaidBy, SourceFrom, SourcePart } from "./knowledge.entity.js"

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
  const erased = new Map<SourceId, ErasedSource>()
  for (const event of journal) {
    Option.map(dataOf(knowledgeErasedEvent, event), (data) => {
      for (const source of data.sources) {
        const turn = data.turns?.find((one) => one.source === source)
        const from = Option.map(Option.fromNullishOr(turn), ({ session, turn: number }): SourceFrom => ({ session, turn: number }))
        const known = erased.get(source)
        if (known === undefined || (Option.isNone(known.from) && Option.isSome(from))) erased.set(source, { id: source, from })
      }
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
  return { entities: [...entities.values()], memories: [...memories.values()], sources: [...sources.values()], erased: [...erased.values()] }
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
  source: SourceId.make(`s${numberAfter([...knowledge.sources.map((one) => one.source.id), ...knowledge.erased.map((one) => one.id)])}`),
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
export const ownedKnowledgeId = (owner: OwnerId): SessionId => SessionId.make(`${OWNED_KNOWLEDGE_PREFIX}${mediaHashOf(new TextEncoder().encode(owner))}`)

/**
 * An owner as the owned knowledge takes it (`OwnerId`), or why it is none, in words.
 *
 * @public
 */
export const ownerIdOf = (owner: string): Result.Result<OwnerId, string> => Result.mapError(
  Schema.decodeUnknownResult(OwnerId)(owner),
  () => `an owner's knowledge is kept for an owner that is not blank, of at most 200 code units of well-formed Unicode, and not a plugin's (plugin.): ${JSON.stringify(owner.slice(0, 80))} is none`,
)

/**
 * Whether a source's context may hold what an erased source said: they are turns of one conversation and the erased
 * one is not after it, or either is no turn the erasure can place (no `from`), which is taken as the worst case.
 */
const contextHolds = (kept: Option.Option<SourceFrom>, erased: Option.Option<SourceFrom>): boolean =>
  Option.isNone(kept) || Option.isNone(erased) || (kept.value.session === erased.value.session && erased.value.turn <= kept.value.turn)

/**
 * Whether a source's context may hold what an erased source said (ADR 0046): by the sources' conversation and turn,
 * never by where they were stored. A source stored after an erasure is stored without its context when it does.
 *
 * @public
 */
export const contextErased = (knowledge: Knowledge, from: Option.Option<SourceFrom>): boolean =>
  knowledge.erased.some((one) => contextHolds(from, one.from))

/**
 * What `eraseSources` changes in a knowledge session's journal to erase `sources` (ADR 0046), in order. Pure.
 *
 * - Taken out, each replaced by `plugin.knowledge.erased`: every record of one of them (the
 *   source itself, and each entity, name, memory, restatement, end, `curated` with what its checks dropped and
 *   `failed` with its reason that names it); every restatement or end of a memory taken out, and every end whose
 *   replacement is one; every name of an entity taken out.
 * - Rewritten: every kept source whose context may hold what an erased source said, without its `context`: a turn of
 *   the same conversation after the erased one, or a source the erasure cannot place (with no `from`, or erased with
 *   none), told by the sources' conversation and turn and never by where they were stored; and the `curated` record
 *   of each, without what its checks dropped (the curator's words, made over that context). Nothing reads a context
 *   but a curation of its source; a kept source not yet curated is curated without it.
 *
 * An entity an erased source made, this erasure's or an earlier one's, stays while a memory of a kept source is about
 * it: that memory names it; once none is, it goes. A memory a kept source said again goes with the source that said
 * it first, and the restatement with it. The stub at a source's own record names it and, when it was a turn, its
 * conversation and turn (`ErasedTurn`), never what it said; every other stub names none, so an erasure of many
 * sources stores each once.
 *
 * @public
 */
export const erasureOf = (journal: ReadonlyArray<StoredEvent>, sources: ReadonlyArray<SourceId>): ReadonlyArray<Redaction> => {
  const named = new Set(sources)
  const held = knowledgeOf(journal).sources.filter((one) => named.has(one.source.id))
  const erasedFrom = held.map((one) => Option.fromNullishOr(one.source.from))
  const gone = new Set<number>(erasedPlaces(journal, sources))
  const stub = stubOf(named)
  const rewritten = new Set<SourceId>()
  for (const event of journal) {
    Option.map(dataOf(sourceEvent, event), (data) => {
      if (!gone.has(event.seq) && data.context !== undefined && erasedFrom.some((from) => contextHolds(Option.fromNullishOr(data.from), from))) rewritten.add(data.id)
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

/**
 * What `eraseKnowledgeOf` changes in an owner's knowledge session to erase all of it (ADR 0046): every record that is
 * not core's own and not already a stub, replaced by `plugin.knowledge.erased`, the stub at each source's record
 * naming that source (with its conversation and turn when it was one). The session stays, its records' places too: its stubs are
 * what tells a later curation that its source is gone, and no source's id is given again. Pure.
 *
 * @public
 */
export const erasureOfAll = (journal: ReadonlyArray<StoredEvent>): ReadonlyArray<Redaction> => {
  const stub = stubOf(new Set(knowledgeOf(journal).sources.map((one) => one.source.id)))
  return journal
    .filter((event) => !event.name.startsWith("core.") && event.name !== knowledgeErasedEvent.name)
    .map((event) => ({ place: event.seq, draft: stub(event) }))
}

/**
 * The stub that takes a record's place: at an erased source's own record it names that source and, when it was a turn,
 * its conversation and turn; every other stub names none. A source's record comes before every record made from it,
 * so the fold knows it erased before it meets them, and an erasure of many sources stores each once.
 */
const stubOf = (erased: ReadonlySet<SourceId>) => (event: StoredEvent): StoredDraft => {
  const source = Option.filter(dataOf(sourceEvent, event), (data) => erased.has(data.id))
  return Option.match(source, {
    onNone: () => stored(knowledgeErasedEvent, { sources: [] }),
    onSome: (data) => {
      const turns: ReadonlyArray<ErasedTurn> = data.from === undefined ? [] : [{ source: data.id, ...data.from }]
      return stored(knowledgeErasedEvent, turns.length === 0 ? { sources: [data.id] } : { sources: [data.id], turns })
    },
  })
}

/** The places of a knowledge session's journal that hold what `sources` said or what was made of it, in order. */
const erasedPlaces = (journal: ReadonlyArray<StoredEvent>, sources: ReadonlyArray<SourceId>): ReadonlyArray<Seq> => {
  // An entity an earlier erasure's source made is erased with the last memory about it too.
  const erased = new Set<SourceId>([...sources, ...knowledgeOf(journal).erased.map((one) => one.id)])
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
