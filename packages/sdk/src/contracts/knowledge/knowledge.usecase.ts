import { Clock, Effect, Option, Predicate, Result, Schedule } from "effect"
import type { Context } from "effect"
import { isReservedOwner, JOURNAL_FORMAT, JournalStorage, Owner, Sessions, stored } from "@xandreed/core"
import type { Journal, JournalStorageError, OpenSession, SessionHeader, SessionId, StoredDraft, StoredEvent } from "@xandreed/core"
import { JournalErasure } from "../erasure/erasure.port.js"
import { SpaceName } from "../vector-store/vector-store.entity.js"
import { VectorSpaces } from "../vector-store/vector-spaces.port.js"
import { Curator } from "./curator.port.js"
import { curatedEvent, curationFailedEvent, DROPPED_SHOWN, KNOWLEDGE_OWNER, KNOWLEDGE_SESSION, NOT_CURATED, OwnerRefused, sourceEvent, SourceState } from "./knowledge.entity.js"
import type { CurateOptions, CurationOutcome, ErasedSources, Knowledge, NewSource, OwnerId, SourceData, SourceId } from "./knowledge.entity.js"
import { contextErased, erasureOf, erasureOfAll, keptFrom, knowledgeOf, nextIds, ownedKnowledgeId, ownerIdOf } from "./knowledge.entity.functions.js"
import { curationOf, draftsOf, staged } from "./knowledge-curation.entity.functions.js"
import { curationPrompt, reviewPrompt } from "./knowledge-prompt.entity.functions.js"
import { shownFor } from "./knowledge-shown.entity.functions.js"

/** A store's refusal of a call because the session is not there (`SessionMissing`). */
const isMissing = (error: JournalStorageError): boolean => error.reason === "SessionMissing"

/**
 * A knowledge session as read by its id, held to what it must be: the session asked for, kept by `KNOWLEDGE_OWNER`.
 * A store that gives another is a defect, never knowledge to recall from.
 */
const checkedKnowledge = (id: SessionId) => (journal: Journal): Effect.Effect<Journal> =>
  journal.header.id === id && journal.header.owner === KNOWLEDGE_OWNER
    ? Effect.succeed(journal)
    : Effect.die(new Error(`the store gave session ${journal.header.id} of ${journal.header.owner} for the knowledge session ${id}`))

/**
 * A knowledge session read by its id, or created under it through `JournalStorage.create` (its header's owner
 * `KNOWLEDGE_OWNER`): a second writer that created it first is the session found.
 */
const knowledgeAt = (id: SessionId) => Effect.gen(function* () {
  const storage = yield* JournalStorage
  const found = yield* storage.read(id).pipe(
    Effect.flatMap(checkedKnowledge(id)),
    Effect.as(true),
    Effect.catchIf(isMissing, () => Effect.succeed(false)),
  )
  if (found) return id
  const createdAt = yield* Clock.currentTimeMillis
  yield* storage.create({ id, owner: Owner.make(KNOWLEDGE_OWNER), createdAt, format: JOURNAL_FORMAT }).pipe(
    Effect.catchIf((error) => error.reason === "SessionExists", () => Effect.void),
  )
  return id
})

/** A knowledge session's journal read by its id, or none when the store holds none: nothing created. */
const knowledgeEventsAt = (id: SessionId) => Effect.flatMap(Sessions, (sessions) => sessions.read(id).pipe(
  Effect.flatMap(checkedKnowledge(id)),
  Effect.map((journal): ReadonlyArray<StoredEvent> => journal.events),
  Effect.catchIf(isMissing, () => Effect.succeed<ReadonlyArray<StoredEvent>>([])),
))

/**
 * The knowledge session (ADR 0022): the journal a curator's work is kept in, the session `KNOWLEDGE_SESSION` (ADR
 * 0046), read by that id and never looked for in a list, so a branch or another owner's session is never taken for
 * it. With none in the store, it is created under that id through `JournalStorage.create`; a second writer that
 * created it first is the session found. A host on a store that outlives its process recovers this session as it
 * recovers its conversation.
 *
 * @public
 */
export const knowledgeSession: Effect.Effect<SessionId, JournalStorageError, JournalStorage> = knowledgeAt(KNOWLEDGE_SESSION)

/**
 * The knowledge session's journal, or none when the store holds no knowledge session: reading stores nothing, and no
 * session is created. What recall folds (`knowledgeOf`).
 *
 * @public
 */
export const knowledgeJournal: Effect.Effect<ReadonlyArray<StoredEvent>, JournalStorageError, Sessions> = knowledgeEventsAt(KNOWLEDGE_SESSION)

/**
 * An owner's knowledge session (ADR 0046): the session `ownedKnowledgeId(owner)`, read by its id, never looked for in
 * a list. When the store has none, it is created under that id through `JournalStorage.create` (its header's owner
 * `KNOWLEDGE_OWNER`); a second writer that created it first is the session found. A host curates an owner's sources
 * into it (`curate`).
 *
 * @public
 */
export const ownedKnowledgeSession = Effect.fn("knowledge.owned_session")(function* (owner: OwnerId) {
  return yield* knowledgeAt(ownedKnowledgeId(owner))
})

/**
 * An owner's knowledge session's journal, or none when the store holds none: reading stores nothing, and no session
 * is created. What owned recall folds (`withOwnedKnowledge`). A store that gives another session for the id is a
 * defect.
 *
 * @public
 */
export const ownedKnowledgeJournal = Effect.fn("knowledge.owned_journal")(function* (owner: OwnerId) {
  return yield* knowledgeEventsAt(ownedKnowledgeId(owner))
})

/** The most sessions `conversationOwner` follows up a parent chain: a chain longer than this is the store's defect. */
const OWNER_CHAIN = 64

/**
 * Whose a conversation is (ADR 0046): its root's owner, after each `parent` to the first session that has none, so a
 * task's session and a helper's are their caller's person's. Every session of the chain is the root's owner's or a
 * plugin's (a reserved owner, `plugin.`, as a task's is): a session of another person under someone's root is
 * refused (`OwnerRefused`, `Mixed`), so that person is never given the root's knowledge; and a root whose owner is no
 * `OwnerId` (blank, too long, not well-formed, or a plugin's) is refused (`NotAnOwner`). A branch keeps its owner and
 * parent. A chain that goes round, or is longer than 64 sessions, is a defect.
 *
 * @public
 */
export const conversationOwner = Effect.fn("knowledge.conversation_owner")(function* (id: SessionId) {
  const sessions = yield* Sessions
  const seen = new Set<SessionId>()
  let header: SessionHeader = (yield* sessions.read(id)).header
  const chain: Array<SessionHeader> = [header]
  while (header.parent !== undefined) {
    if (seen.has(header.id) || seen.size >= OWNER_CHAIN) return yield* Effect.die(new Error(`the parents of session ${id} go round, or past ${OWNER_CHAIN} sessions`))
    seen.add(header.id)
    header = (yield* sessions.read(header.parent)).header
    chain.push(header)
  }
  const root = header.owner
  const other = chain.find((one) => one.owner !== root && !isReservedOwner(one.owner))
  if (other !== undefined) {
    return yield* Effect.fail(new OwnerRefused({ reason: "Mixed", message: `session ${other.id} is ${other.owner}'s, under a conversation of ${root}'s: neither one's knowledge is read for it` }))
  }
  return yield* Result.match(ownerIdOf(root), {
    onFailure: (problem) => Effect.fail(new OwnerRefused({ reason: "NotAnOwner", message: problem })),
    onSuccess: Effect.succeed,
  })
})

/** A session's journal, or none when the store does not hold it. */
const heldJournal = (sessions: Context.Service.Shape<typeof Sessions>, session: SessionId) =>
  sessions.read(session).pipe(Effect.map(Option.some), Effect.catchIf(isMissing, () => Effect.succeed(Option.none<Journal>())))

/**
 * Erase an owner's knowledge (ADR 0046): in a turn of their knowledge session, waited for as the curation step's are,
 * every record that is not core's own replaced by `plugin.knowledge.erased`, each source it held named once, at its
 * own record (`erasureOfAll`, `JournalErasure.redact`, whole or nothing). The session stays, with no words of what it held: its
 * stubs tell a curation asked before the erasure that its source is gone, so it stores nothing, and no source's id is
 * given again, so nothing curated before is taken for something said after. True when there was a session. Their
 * vectors and passages are their own contracts' (`VectorSpaces.drop` of `ownedKnowledgeId(owner)`,
 * `PassageStore.erase(owner)`): `eraseOwnedKnowledge` drops the vectors too.
 *
 * @public
 */
export const eraseKnowledgeOf = Effect.fn("knowledge.erase_owner")(function* (owner: OwnerId) {
  const sessions = yield* Sessions
  const erasure = yield* JournalErasure
  const session = ownedKnowledgeId(owner)
  if (Option.isNone(yield* heldJournal(sessions, session))) return false
  yield* whenFree(Effect.uninterruptible(sessions.turn(session, (open) => Effect.gen(function* () {
    const changes = erasureOfAll(yield* open.journal)
    if (changes.length > 0) yield* erasure.redact(session, changes)
  }))))
  return true
})

/**
 * A refusal of a turn because another turn holds the session (`SessionBusy`), or because other writers kept taking the
 * place its claim or a write was to take (`Contended`, ADR 0040): both pass, and the turn is asked for again.
 */
const isBusy = (error: unknown): boolean =>
  Predicate.isTagged(error, "SessionRefused") && Predicate.hasProperty(error, "reason") && (error.reason === "SessionBusy" || error.reason === "Contended")

/**
 * A turn of the knowledge session, waited for while another turn holds the session: every writer of it (a curation's
 * turns, a host's load, a tool's) holds it for a few appends, and a turn's end can still be being announced after its
 * body returned, so the step waits for it, every 25 ms for up to 10 seconds, rather than failing the curation. A session
 * still held then (a writer that died inside a turn, until the host recovers it) fails the step as it is. The wait is
 * interruptible; the turn, once begun, is as the caller made it.
 */
const whenFree = <A, E, R>(turn: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.retry(turn, { while: isBusy, times: 400, schedule: Schedule.spaced("25 millis") })

/** Whether a record is the knowledge contract's: named under its owner's prefix, whoever stored it. */
const isKnowledge = (event: StoredEvent): boolean => event.name.startsWith(`${KNOWLEDGE_OWNER}.`)

/**
 * Store records made over the knowledge, in the open turn of the knowledge session (ADR 0040). They are made over the
 * knowledge at the place the first is stored (`transact`): another writer's record there has them made again. Each
 * after it is stored only while no other writer has stored a record of knowledge since the first, of whatever name:
 * one could take an id the records were made with, end a memory they restate, or name the source they curate, so the
 * curation would no longer be the one made. A record of another writer's that is not knowledge (a note of a host's) is
 * passed over. Knowledge stored by another writer, and a place taken every time once some are stored, are defects,
 * never stored past, since the records stored so far are not taken back.
 */
const storeMade = (open: OpenSession, make: (knowledge: Knowledge) => ReadonlyArray<StoredDraft>) => Effect.gen(function* () {
  const first = yield* open.transact((events) => {
    const made = make(knowledgeOf(events))
    return Effect.succeed({ draft: Option.fromNullishOr(made[0]), result: { made, read: events } })
  })
  const kept: Array<StoredEvent> = [...Option.toArray(first.stored)]
  for (const draft of first.result.made.slice(1)) {
    const ours = new Set(kept.map((event) => event.seq))
    const since = Option.match(Option.fromNullishOr(kept[0]), { onNone: () => Number.POSITIVE_INFINITY, onSome: (event) => event.seq })
    const next = yield* open.transact((events) => events.some((event) => event.seq > since && isKnowledge(event) && !ours.has(event.seq))
      ? Effect.die(`another writer stored knowledge in session ${open.id} while a curation's records were being stored: the curation was made over the knowledge before it`)
      : Effect.succeed({ draft: Option.some(draft), result: undefined })).pipe(
      Effect.catchIf((error) => isBusy(error), (error) => Effect.die(error)),
    )
    kept.push(...Option.toArray(next.stored))
  }
  return kept
})

/**
 * One try at a stored source: the curator asked, the reply checked, and what passed stored with the record that the
 * source was curated; or, when a call fails or a reply holds no JSON object, the record that the try failed. The
 * model calls run outside any turn of the knowledge session, which takes one turn at a time.
 */
const curateStored = (session: SessionId, source: SourceData, attempt: number, options: CurateOptions) => Effect.gen(function* () {
  const sessions = yield* Sessions
  const curator = yield* Curator
  const prompts: Array<string> = []
  const replies: Array<string> = []
  const calls = () => ({ prompts: [...prompts], replies: [...replies] })
  /** A call to the curator, its prompt and its reply kept; a failed call is its reason. */
  const ask = (prompt: string, purpose: "extract" | "review") => {
    prompts.push(prompt)
    return curator.curate({ prompt, job: { source: source.id, attempt, purpose } }).pipe(
      Effect.map((reply): Result.Result<string, string> => {
        replies.push(reply)
        return Result.succeed(reply)
      }),
      Effect.catchTag("CurationFailed", (failed) => Effect.succeed<Result.Result<string, string>>(Result.fail(failed.message))),
    )
  }
  /** Whether the journal still holds the source: an erasure (ADR 0046) may have taken it out while the curator was asked. */
  const held = (events: ReadonlyArray<StoredEvent>) => knowledgeOf(events).sources.some((one) => one.source.id === source.id)
  const erased = (): CurationOutcome => ({ _tag: "Failed", source, attempt, calls: calls(), reason: NOT_CURATED.erased })
  const failed = (reason: string) => Effect.map(
    whenFree(Effect.uninterruptible(sessions.turn(session, (open) => open.transact((events) => Effect.succeed({
      draft: held(events) ? Option.some(stored(curationFailedEvent, { source: source.id, attempt, reason })) : Option.none(),
      result: undefined,
    }))))),
    (noted): CurationOutcome => (Option.isSome(noted.stored) ? { _tag: "Failed", source, attempt, calls: calls(), reason } : erased()),
  )
  // What the curator is shown is read from the knowledge as it stands now, the source stored.
  const shown = shownFor(knowledgeOf((yield* sessions.read(session)).events), source)
  const prompt = curationPrompt(source, shown, options.prompt ?? {})
  const first = yield* ask(prompt, "extract")
  if (Result.isFailure(first)) return yield* failed(first.failure)
  const proposal = curationOf(first.success)
  if (Option.isNone(proposal)) return yield* failed(NOT_CURATED.reply)
  let read = proposal.value
  if (options.review !== false) {
    const second = yield* ask(reviewPrompt(prompt, first.success), "review")
    if (Result.isFailure(second)) return yield* failed(second.failure)
    const reviewed = curationOf(second.success)
    if (Option.isNone(reviewed)) return yield* failed(NOT_CURATED.review)
    read = reviewed.value
  }
  const stage = staged(read.curation, source, shown)
  // What passed is stored in one turn, over the knowledge as it stands now: it may have moved while the model answered.
  // The turn is not cut short, so its records are never stored without the one that says the source was curated.
  // A source erased while the curator was asked (ADR 0046) stores nothing: the records are made over the knowledge as
  // it stands when they are stored, and it no longer holds the source.
  const kept = yield* whenFree(Effect.uninterruptible(sessions.turn(session, (open) => Effect.gen(function* () {
    const made = yield* storeMade(open, (knowledge) => {
      if (!knowledge.sources.some((one) => one.source.id === source.id)) return []
      const drafts = draftsOf(stage, knowledge, source)
      return [...drafts, stored(curatedEvent, { source: source.id, calls: prompts.length, kept: drafts.length, dropped: stage.dropped.slice(0, DROPPED_SHOWN) })]
    })
    return made.length === 0 ? Option.none() : Option.some(keptFrom(yield* open.journal, source.id))
  }))))
  if (Option.isNone(kept)) return erased()
  const outcome: CurationOutcome = { _tag: "Curated", source, attempt, calls: calls(), shown, malformed: read.malformed, dropped: stage.dropped, kept: kept.value }
  return outcome
})

/**
 * The curation step a host's program calls after a turn (ADR 0022, ADR 0023): `source` is stored first, in a turn of
 * `session` (the knowledge session, `knowledgeSession`), where it takes its id; the host's `Curator` is asked with the
 * kernel's prompt over what is stored about the entities the source names (`shownFor`, `curationPrompt`), and, unless
 * `options.review` is `false`, asked again to review its reply (`reviewPrompt`); the reply is read (`curationOf`) and
 * checked (`staged`), and what passed is stored in one turn (`draftsOf`) with `plugin.knowledge.curated`. When a call
 * fails (`CurationFailed`) or a reply holds no JSON object, `plugin.knowledge.failed` is stored with the try and the
 * reason, and nothing else: an unreadable review fails the try, since the reply it was asked to correct is what a
 * review exists to catch. The model calls run outside any turn of the knowledge session. Each of its turns waits while
 * another turn holds the session (`SessionBusy`), every 25 ms for up to 10 seconds, and fails as it is after that.
 *
 * It answers what came of it (`CurationOutcome`); a store or a session that fails is its failure. A source erased
 * while the curator was asked (`eraseSources`, ADR 0046) stores nothing more, and answers `Failed` with the reason `NOT_CURATED.erased`. An interruption
 * stores neither record, so the source stays `Pending` and `curateAgain` can take it up; the turns that store the
 * records are not cut short once begun, so what a curation kept is never stored without its `plugin.knowledge.curated`.
 *
 * @public
 */
export const curate = Effect.fn("knowledge.curate")(function* (session: SessionId, source: NewSource, options: CurateOptions = {}) {
  const sessions = yield* Sessions
  // The source's id is decided on the journal at the place it is stored (ADR 0040): another writer's source between
  // the read and the write has it decided again.
  const made = yield* whenFree(sessions.turn(session, (open) => Effect.map(open.transact((events) => {
    const knowledge = knowledgeOf(events)
    // A context that may hold an erased turn's words (ADR 0046: a turn of the conversation an erasure took out, read
    // again from the conversation by the host) is not stored: the erasure decides by conversation and turn.
    const context = source.context !== undefined && !contextErased(knowledge, Option.fromNullishOr(source.from)) ? source.context : undefined
    // The source's own fields, by name: a host's value may hold more (a `TurnSource`'s text), which is never stored.
    const data: SourceData = {
      id: nextIds(knowledge).source,
      said: source.said,
      at: source.at,
      ...(context === undefined ? {} : { context }),
      ...(source.from === undefined ? {} : { from: source.from }),
      ...(source.meta === undefined ? {} : { meta: source.meta }),
    }
    return Effect.succeed({ draft: Option.some(stored(sourceEvent, data)), result: data })
  }), (done) => done.result)))
  return yield* curateStored(session, made, 1, options)
})

/**
 * The curation step for a source already stored that no curation kept (`Pending`, or `Failed`): a source whose
 * curation was cut short, or failed, or was never asked for after a restart. Its try is one more than those that
 * failed. None when the session holds no such source, or the source was curated.
 *
 * @public
 */
export const curateAgain = Effect.fn("knowledge.curate_again")(function* (session: SessionId, source: SourceId, options: CurateOptions = {}) {
  const sessions = yield* Sessions
  const known = knowledgeOf((yield* sessions.read(session)).events).sources.find((one) => one.source.id === source)
  const attempt = Option.flatMap(Option.fromNullishOr(known), (one) => SourceState.match(one.state, {
    Pending: () => Option.some(1),
    Curated: () => Option.none<number>(),
    Failed: ({ attempts }) => Option.some(attempts + 1),
  }))
  if (known === undefined || Option.isNone(attempt)) return Option.none<CurationOutcome>()
  return Option.some(yield* curateStored(session, known.source, attempt.value, options))
})

/**
 * Erase sources from a knowledge session (ADR 0046): in a turn of the session, so no curation stores between the read
 * and the redaction, what `erasureOf` gives is changed (`JournalErasure.redact`, whole or nothing): every record that
 * holds what the sources said or what was made of it replaced at its place by `plugin.knowledge.erased`, and every
 * kept source whose context may hold an erased turn's words (of the same conversation and not before it, or of no
 * known turn: by conversation and turn, never by place, ADR 0048) rewritten without it. A
 * source the session does not hold is passed over; with none held, or no session, nothing is redacted. The turn waits while
 * another holds the session, as the curation step's do. What a source ended stands again; an entity it named stays
 * while a memory of a kept source is about it. The vectors of the session's memories are an index of it: a host that
 * keeps them per owner drops the owner's space (`VectorSpaces.drop`), and the next request embeds what stands again.
 *
 * @public
 */
export const eraseSources = Effect.fn("knowledge.erase_sources")(function* (session: SessionId, sources: ReadonlyArray<SourceId>) {
  const sessions = yield* Sessions
  const erasure = yield* JournalErasure
  const none: ErasedSources = { sources: [], records: 0 }
  // A session the store does not hold holds none of the sources: there is nothing to erase.
  const present = yield* sessions.read(session).pipe(Effect.as(true), Effect.catchIf(isMissing, () => Effect.succeed(false)))
  if (!present) return none
  return yield* whenFree(Effect.uninterruptible(sessions.turn(session, (open) => Effect.gen(function* () {
    const events = yield* open.journal
    const known = new Set(knowledgeOf(events).sources.map((one) => one.source.id))
    const held = sources.filter((id, at) => known.has(id) && sources.indexOf(id) === at)
    const changes = held.length === 0 ? [] : erasureOf(events, held)
    if (changes.length > 0) yield* erasure.redact(session, changes)
    const done: ErasedSources = { sources: held, records: changes.length }
    return done
  }))))
})

/**
 * Erase an owner's knowledge and its vectors (ADRs 0046 and 0047), for a host that recalls by meaning
 * (`withOwnedKnowledgeByMeaning`): `eraseKnowledgeOf(owner)`, then the owner's space of `VectorSpaces` dropped, its
 * generation one more, so no vector of its sentences is kept, and a request that read the knowledge before the
 * erasure puts none back. The journal is redacted before the space is dropped: a request reads the generation before
 * the journal. True when there was a session.
 *
 * @public
 */
export const eraseOwnedKnowledge = Effect.fn("knowledge.erase_owned")(function* (owner: OwnerId) {
  const spaces = yield* VectorSpaces
  const erased = yield* eraseKnowledgeOf(owner)
  yield* spaces.drop(SpaceName.make(ownedKnowledgeId(owner)))
  return erased
})

/**
 * Erase sources from an owner's knowledge and its vectors (ADRs 0046 and 0047), for a host that recalls by meaning:
 * `eraseSources` over the owner's knowledge session, then the owner's space dropped, its generation one more, since a
 * vector is keyed by its sentence and an erased one would stay. Vectors are an index of the journal: the next request
 * embeds what stands again (a call for each 32 of the owner's memories).
 *
 * @public
 */
export const eraseOwnedSources = Effect.fn("knowledge.erase_owned_sources")(function* (owner: OwnerId, sources: ReadonlyArray<SourceId>) {
  const spaces = yield* VectorSpaces
  const erased = yield* eraseSources(ownedKnowledgeId(owner), sources)
  yield* spaces.drop(SpaceName.make(ownedKnowledgeId(owner)))
  return erased
})
