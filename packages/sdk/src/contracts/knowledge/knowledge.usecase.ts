import { Clock, Duration, Effect, Exit, Option, Predicate, Result, Schedule, Schema } from "effect"
import type { Context } from "effect"
import { dataOf, isReservedOwner, JOURNAL_FORMAT, JournalStorage, Owner, Sessions, stored } from "@xandreed/core"
import type { Journal, JournalStorageError, OpenSession, SessionHeader, SessionId, StoredDraft, StoredEvent } from "@xandreed/core"
import type { Generation, OwnerId, Redaction } from "../erasure/erasure.entity.js"
import { ownerIdOf } from "../erasure/erasure.entity.functions.js"
import { JournalErasure } from "../erasure/erasure.port.js"
import { SpaceName } from "../vector-store/vector-store.entity.js"
import type { VectorsUnavailable } from "../vector-store/vector-store.entity.js"
import { VectorSpaces } from "../vector-store/vector-spaces.port.js"
import { Curator } from "./curator.port.js"
import {
  curatedEvent, CURATION_IN_FLIGHT, curationFailedEvent, curationRetriedEvent, DROPPED_SHOWN, KNOWLEDGE_OWNER, KNOWLEDGE_SESSION, knowledgeTombstoneEvent, NOT_CURATED, OWNED_KNOWLEDGE_PREFIX, OwnerRefused, SourceData, sourceEvent,
  SourceState,
} from "./knowledge.entity.js"
import type { CurateOptions, CurationOutcome, ErasedSources, FinishedErasures, Knowledge, KnowledgeTombstoneData, NewSource, SourceFrom, SourceId } from "./knowledge.entity.js"
import {
  contextHeld, conversationKeyOf, conversationTombstoneOf, erasureOf, keptFrom, curationsUnderWay, knowledgeOf, nextIds, ownedKnowledgeId, paidBy, tombstoned, tombstoneOf, wholeTombstoneOf,
} from "./knowledge.entity.functions.js"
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
    onSuccess: (owner) => Effect.succeed<OwnerId>(owner),
  })
})

/** How many times a redaction made over a journal another writer changed meanwhile is made again (ADR 0048). */
const REDACT_TRIES = 8

/** A refusal of a redaction because a record it was made from changed, or a place it names moved (`SeqConflict`). */
const isConflict = (error: unknown): boolean => Predicate.isTagged(error, "JournalStorageError") && Predicate.hasProperty(error, "reason") && error.reason === "SeqConflict"

/**
 * Redact what the tombstones of the session's journal decided and its records do not show yet (`erasureOf`), over the
 * journal as it stands, as a compare and set (ADR 0048): each change is made from the record it reads, and a store
 * refuses the whole once one changed; the journal is then read again and the changes made anew, `REDACT_TRIES` times
 * at most. A redaction made from a journal an erasure has finished since finds nothing left to change. Each read is
 * the turn's (`openJournal`), so a turn stopped meanwhile redacts nothing more. The number of records changed.
 */
const redactFresh = (open: OpenSession) =>
  Effect.gen(function* () {
    const erasure = yield* JournalErasure
    const once = Effect.gen(function* () {
      const changes: ReadonlyArray<Redaction> = erasureOf(yield* openJournal(open))
      if (changes.length > 0) yield* erasure.redact(open.id, changes)
      return changes.length
    })
    return yield* Effect.retry(once, { while: isConflict, times: REDACT_TRIES })
  })

/**
 * The journal, read while the turn holds it (ADR 0041): a turn another writer stopped (a cancel, an expiry, a
 * recovery) is refused here with its stop, as its next write would be, though a body that only reads and redacts writes
 * nothing to the turn.
 */
const openJournal = (open: OpenSession) =>
  Effect.map(open.transact((events) => Effect.succeed({ draft: Option.none<StoredDraft>(), result: events })), (noted) => noted.result)

/**
 * A turn of a knowledge session that erases, waited for as the curation step's are. Its end stores no words of how its
 * body failed (ADR 0048): a waiting listener of its tombstone that fails, or a store that fails, may say what was
 * erased, so the body's exit is taken inside the turn, which ends as it would on success, and given to the caller
 * after it.
 *
 * Its caller's interruption never cuts it short once begun; a stop of the turn does (ADR 0041: a cancel, an expiry,
 * the plugin closing), and the erasure then fails with the stop (`NoOpenTurn` with its `stop`, which `stopOf` reads),
 * never a defect or a success. A body stopped there leaves nothing erased readable: its tombstone, once stored,
 * decides for every reader, and each redaction is whole or nothing, so the next erasure, or `finishErasures`, carries
 * out what it did not. Another writer's stop reaches a body only at a write or a read of the turn (`openJournal`): its
 * redaction is a compare and set, made again over the journal as it stands (`redactFresh`), and the turn is read once
 * more after the body, so the erasure fails with that stop too.
 */
const erasureTurn = <A, E, R>(sessions: Context.Service.Shape<typeof Sessions>, session: SessionId, body: (open: OpenSession) => Effect.Effect<A, E, R>) =>
  whenFree(Effect.flatMap(
    Effect.uninterruptible(sessions.turn(session, (open) => Effect.interruptible(Effect.exit(Effect.tap(body(open), () => openJournal(open)))))),
    (exit) => Exit.match(exit, { onSuccess: (done) => Effect.succeed(done), onFailure: (cause) => Effect.failCause(cause) }),
  ))

/**
 * Carry out what the erasures of a knowledge session decided and a redaction did not finish (ADR 0048): an erasure's
 * tombstone is stored before its redaction, and a redaction that failed, or was cut short, leaves records that every
 * reader already leaves out (`visibleRecords`) but the store still holds. In a turn of the session, waited for as the
 * curation step's are, they are redacted as the tombstones decided (`erasureOf`, a compare and set), and every failed
 * turn's reason is left as `erased`; no record of knowledge is appended, and with nothing left no turn is opened.
 * Every erasure does this too. The number of records changed; 0 when nothing was left, or there is no session.
 *
 * @public
 */
export const finishErasures = Effect.fn("knowledge.finish_erasures")(function* (session: SessionId) {
  const sessions = yield* Sessions
  // Read first: with nothing left to redact, no turn is opened, and nothing is stored.
  const journal = yield* heldJournal(sessions, session)
  if (Option.isNone(journal) || erasureOf(journal.value.events).length === 0) return 0
  return yield* erasureTurn(sessions, session, redactFresh)
})

/** A session's journal, or none when the store does not hold it. */
const heldJournal = (sessions: Context.Service.Shape<typeof Sessions>, session: SessionId) =>
  sessions.read(session).pipe(Effect.map(Option.some), Effect.catchIf(isMissing, () => Effect.succeed(Option.none<Journal>())))

/**
 * Erase an owner's knowledge (ADRs 0046 and 0048): in a turn of their knowledge session, waited for as the curation
 * step's are, a `plugin.knowledge.tombstone` of every source and turn it held appended (`wholeTombstoneOf`), which
 * every reader takes at once as everything before it erased; then every record before it that is not core's own
 * replaced by `plugin.knowledge.erased`, each source it held named once, at its own record, and every failed turn's
 * reason left as `erased` (`erasureOf`, `JournalErasure.redact`, a compare and set, made again over the journal as it
 * stands when another writer changed a record meanwhile). The tombstone comes first: a redaction that fails after it
 * exposes nothing, and the next erasure or `finishErasures` carries it out. The session stays, with no words of what it
 * held, its places, turns and times kept: a curation asked before the erasure stores nothing, no source's id is given
 * again, and none of its turns is curated again. True when there was a session. Their vectors and passages are their
 * own contracts' (`VectorSpaces.drop` of `ownedKnowledgeId(owner)`, `PassageStore.erase(owner)`): `eraseOwnedKnowledge`
 * drops the vectors too.
 *
 * @public
 */
export const eraseKnowledgeOf = Effect.fn("knowledge.erase_owner")(function* (owner: OwnerId) {
  return yield* ownerErasure(owner, NO_DROP)
})

/**
 * What an erasure's tombstone records of the owner's space (ADR 0049): its generation, read in the erasure's turn just
 * before the tombstone, for an erasure that drops the space after; none for one that drops nothing.
 */
type DropAt<R> = Effect.Effect<Option.Option<Generation>, VectorsUnavailable, R>
const NO_DROP: DropAt<never> = Effect.succeed(Option.none())

/** The owner's space's generation, as an owned erasure's tombstone records it. */
const spaceAt = (owner: OwnerId): DropAt<VectorSpaces> =>
  Effect.flatMap(VectorSpaces, (spaces) => Effect.map(spaces.generation(SpaceName.make(ownedKnowledgeId(owner))), Option.some))

/** A tombstone with the generation of the space whose drop it owes, when it owes one. */
const owing = (tombstone: KnowledgeTombstoneData, at: Option.Option<Generation>): KnowledgeTombstoneData =>
  Option.match(at, { onNone: () => tombstone, onSome: (drop) => ({ ...tombstone, drop }) })

/** `eraseKnowledgeOf`, its tombstone recording the space's generation `dropAt` reads. */
const ownerErasure = <R>(owner: OwnerId, dropAt: DropAt<R>) => Effect.gen(function* () {
  const sessions = yield* Sessions
  const session = ownedKnowledgeId(owner)
  if (Option.isNone(yield* heldJournal(sessions, session))) return false
  yield* erasureTurn(sessions, session, (open) => Effect.gen(function* () {
    const journal = yield* open.journal
    yield* open.append(stored(knowledgeTombstoneEvent, owing(wholeTombstoneOf(session, journal), yield* dropAt)))
    yield* redactFresh(open)
  }))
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
const decodeSourceData = Schema.decodeUnknownResult(SourceData)
const checkedSourceData = (data: SourceData): Effect.Effect<SourceData> =>
  Result.match(decodeSourceData(data), {
    onFailure: () => Effect.die(new Error(`a curation source (${data.id}) does not satisfy SourceData: check said (1..24,000 chars per part), context (0..4,000 chars) and finite at`)),
    onSuccess: Effect.succeed,
  })

/** Whether any other writer appended a knowledge record strictly after `since` that is not in `ours`. */
const intervenedAfter = (events: ReadonlyArray<StoredEvent>, since: number, ours: ReadonlySet<number>): boolean => {
  for (let at = events.length - 1; at >= 0; at -= 1) {
    const event = events[at]
    if (event === undefined || event.seq <= since) break
    if (isKnowledge(event) && !ours.has(event.seq)) return true
  }
  return false
}

const storeMade = (open: OpenSession, make: (knowledge: Knowledge, events: ReadonlyArray<StoredEvent>) => ReadonlyArray<StoredDraft>) => Effect.gen(function* () {
  const first = yield* open.transact((events) => {
    const made = make(knowledgeOf(events), events)
    return Effect.succeed({ draft: Option.fromNullishOr(made[0]), result: made })
  })
  const kept: Array<StoredEvent> = [...Option.toArray(first.stored)]
  for (const draft of first.result.slice(1)) {
    const ours = new Set(kept.map((event) => event.seq))
    const since = Option.match(Option.fromNullishOr(kept[0]), { onNone: () => Number.POSITIVE_INFINITY, onSome: (event) => event.seq })
    const next = yield* open.transact((events) => intervenedAfter(events, since, ours)
      ? Effect.die(`another writer stored knowledge in session ${open.id} while a curation's records were being stored: the curation was made over the knowledge before it`)
      : Effect.succeed({ draft: Option.some(draft), result: undefined })).pipe(
      Effect.catchIf((error) => isBusy(error), (error) => Effect.die(error)),
    )
    kept.push(...Option.toArray(next.stored))
  }
  return kept
})

/**
 * A curation may still store while its source is held, its turn survived erasure, the knowledge's generation
 * has stayed the same (ADR 0048) and no later worker has taken over the source.
 */
type Standing = "current" | "erased" | "stale" | "tombstoned" | "otherOwner" | "superseded"

/** The reason a curation that may not store answers with. */
const NOT_STORED: Record<Exclude<Standing, "current">, string> = {
  erased: NOT_CURATED.erased,
  stale: NOT_CURATED.stale,
  superseded: NOT_CURATED.superseded,
  tombstoned: NOT_CURATED.tombstoned,
  otherOwner: NOT_CURATED.otherOwner,
}

/**
 * Two workers can retry the same failed attempt. Its number and timestamp can be identical for both. The place
 * of the source or retry is unique, so any later start or settlement of this source rules this worker out.
 */
const superseded = (events: ReadonlyArray<StoredEvent>, source: SourceId, after: number): boolean => {
  for (let at = events.length - 1; at >= 0; at--) {
    const event = events[at]
    if (event === undefined || event.seq <= after) break
    if (Option.exists(dataOf(curationRetriedEvent, event), (data) => data.source === source)
      || Option.exists(dataOf(curationFailedEvent, event), (data) => data.source === source)
      || Option.exists(dataOf(curatedEvent, event), (data) => data.source === source)) return true
  }
  return false
}

/**
 * Whether a source may be kept in the knowledge session `session` by whose conversation it is (ADR 0048): into an
 * owner's knowledge only a turn of a conversation whose owner (`conversationOwner`) is that owner; one whose owner
 * cannot be told (a chain of two people, a conversation the store no longer holds) is not. A source of no
 * conversation, and any source of the shared knowledge, is the host's to vouch for. Read where the source is written,
 * in the knowledge session's turn, so a conversation erased while the curation waited is seen.
 */
const ownersOwn = (session: SessionId, from: SourceFrom | undefined) =>
  !session.startsWith(OWNED_KNOWLEDGE_PREFIX) || from === undefined
    ? Effect.succeed(true)
    : conversationOwner(from.session).pipe(
      Effect.map((owner) => ownedKnowledgeId(owner) === session),
      Effect.catchTag("OwnerRefused", () => Effect.succeed(false)),
      Effect.catchIf((error) => Predicate.isTagged(error, "JournalStorageError") && isMissing(error), () => Effect.succeed(false)),
    )

/** Whether a source of `from` is a turn an erasure of the knowledge session `session` took out, or of a conversation one took out. */
const tombstonedIn = (session: SessionId, knowledge: Knowledge, from: SourceFrom | undefined): boolean =>
  from !== undefined && tombstoned(knowledge.erasures, conversationKeyOf(session, from.session), from.turn)

/**
 * Wait while the curation of a source stored before `id` in the knowledge session is under way (ADR 0049,
 * `curationsUnderWay`): its latest start, the source's record or a try again of it (`plugin.knowledge.retried`), has
 * no `curated` or `failed` after it, was stored less than `inFlight` ago, by the store's clock, and after the session's
 * last tombstone. What it keeps must be in view of this one's curator, in this process or another, so a correction
 * said after it ends it rather than standing beside it. The journal is read again after a pause that doubles from 25
 * milliseconds to a second, and never past the moment the earliest such start stops counting as under way: a curation
 * that died, or a source an erasure left waiting for `curateAgain`, holds a later one back `inFlight` at most from its
 * start. The wait is interruptible. A source that is no longer held (erased meanwhile) waits for nothing.
 */
const behind = (session: SessionId, id: SourceId, inFlight: Duration.Input) => Effect.gen(function* () {
  const sessions = yield* Sessions
  const storage = yield* JournalStorage
  const lease = Duration.toMillis(inFlight)
  let pause = 25
  for (;;) {
    const events = (yield* sessions.read(session)).events
    const sources = knowledgeOf(events).sources
    const at = sources.findIndex((one) => one.source.id === id)
    if (at < 0) return
    const earlier = new Set(sources.slice(0, at).map((one) => one.source.id))
    const now = yield* storage.now
    // A source just stored, or taken up again by `curateAgain` (its `retried` mark), is a curation under way;
    // `curationsUnderWay` drops any source a tombstone erased or reset.
    const until = curationsUnderWay(events)
      .filter((one) => earlier.has(one.source) && one.since + lease > now)
      .map((one) => one.since + lease - now)
    if (until.length === 0) return
    yield* Effect.sleep(Duration.millis(Math.max(1, Math.min(pause, ...until))))
    pause = Math.min(pause * 2, 1000)
  }
})

/**
 * One try at a stored source: the curator asked, the reply checked, and what passed stored with the record that the
 * source was curated; or, when a call fails or a reply holds no JSON object, the record that the try failed. The
 * model calls run outside any turn of the knowledge session, which takes one turn at a time. The source and the
 * knowledge's generation (`Erasures.generation`, ADR 0048) are read from the journal the prompt is made from, as a
 * reader sees it (`knowledgeOf`), so an erasure between the source's store and this read is in both: the source as an
 * erasure left it (a reset source without its context), and a generation that holds it. Each store checks both again
 * where it stores: a source no longer held stores nothing (`NOT_CURATED.erased`), and a generation that moved stores
 * nothing either (`NOT_CURATED.stale`: the source stays, pending, for `curateAgain`), since what the curator was
 * shown, and so what it answered, may hold what was erased. A source whose turn or conversation an erasure took out is
 * not curated (`NOT_CURATED.tombstoned`), and one whose conversation is not the owned knowledge's owner's, read where
 * each record is stored, stores nothing (`NOT_CURATED.otherOwner`). A failure is stored in the kernel's fixed words
 * (`NOT_CURATED.call`, `.reply`, `.review`), never the curator's.
 */
const curateStored = (session: SessionId, id: SourceId, options: CurateOptions, start: { readonly attempt: number; readonly after: number; readonly retry: boolean }) => Effect.gen(function* () {
  const sessions = yield* Sessions
  const curator = yield* Curator
  const { attempt } = start
  let after = start.after
  // A curation under way of a source stored before this one is waited for: what it keeps is in view of this one, and a
  // correction ends it (ADR 0049).
  yield* behind(session, id, options.inFlight ?? CURATION_IN_FLIGHT)
  const prompts: Array<string> = []
  const replies: Array<string> = []
  const calls = () => ({ prompts: [...prompts], replies: [...replies] })
  const snapshot = (yield* sessions.read(session)).events
  const knowledge = knowledgeOf(snapshot)
  const known = knowledge.sources.find((one) => one.source.id === id)
  if (known === undefined) return Option.none<CurationOutcome>()
  // A source taken up again is screened as `curate` screens a new one (ADR 0049): what the screen keeps of what was
  // said is what the curator is shown and the quotes are checked against, and one it keeps nothing of is not asked for.
  // Its id, its conversation and its time stay the stored source's, and a context it no longer holds is never put
  // back. The journal keeps the source as it was stored; a host erases it to take it out.
  const screened = options.screen === undefined
    ? Option.some(known.source)
    : Option.map(yield* options.screen(sourceFieldsOf(known.source, known.source.context)), (kept): SourceData => {
      const { context: _stored, ...rest } = known.source
      const context = known.source.context === undefined ? undefined : kept.context
      return { ...rest, said: kept.said, ...(context === undefined ? {} : { context }) }
    })
  if (Option.isNone(screened)) {
    return Option.some<CurationOutcome>({ _tag: "Failed", source: known.source, attempt, calls: { prompts: [], replies: [] }, reason: NOT_CURATED.screened })
  }
  const source: SourceData = yield* checkedSourceData(screened.value)
  const from = source.from
  const generation = knowledge.erasures.generation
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
  /** Whether the curation may store over the knowledge as it stands now, its conversation's owner read as it is now. */
  const standingIn = (now: Knowledge, events: ReadonlyArray<StoredEvent>, owners: boolean): Standing =>
    !owners
      ? "otherOwner"
      : !now.sources.some((one) => one.source.id === source.id)
      ? "erased"
      : tombstonedIn(session, now, from)
      ? "tombstoned"
      : now.erasures.generation !== generation
      ? "stale"
      : superseded(events, source.id, after)
      ? "superseded"
      : "current"
  const refused = (standing: Exclude<Standing, "current">): CurationOutcome => ({ _tag: "Failed", source, attempt, calls: calls(), reason: NOT_STORED[standing] })
  // A turn an erasure took out, or another person's, is never curated, whatever source id it came under (ADR 0048).
  const before = standingIn(knowledge, snapshot, yield* ownersOwn(session, from))
  if (before !== "current") return Option.some(refused(before))
  // A try again says it is under way before its curator is asked (ADR 0049): a later curation of the knowledge, in any
  // process, waits for it as for a source just stored. Its `curated` or `failed` settles it.
  if (start.retry) {
    // Recheck the selection where its mark is stored. Screening or waiting for the turn may have let another
    // worker retry, settle or erase this source. A crashed worker's mark can be taken over immediately.
    const claim = yield* whenFree(Effect.uninterruptible(sessions.turn(session, (open) => Effect.flatMap(ownersOwn(session, from), (owners) =>
      open.transact((events) => {
        const standing = standingIn(knowledgeOf(events), events, owners)
        const draft = standing === "current" ? Option.some(stored(curationRetriedEvent, { source: source.id, attempt })) : Option.none()
        return Effect.succeed({ draft, result: standing })
      })))))
    if (claim.result !== "current") return Option.some(refused(claim.result))
    if (Option.isNone(claim.stored)) return yield* Effect.die(new Error("a curation retry was accepted without its start record"))
    after = claim.stored.value.seq
  }
  /** The try's failure stored in the kernel's words (`stored`), answered with its own (`said`, the curator's for a call). */
  const failed = (code: string, said: string) => Effect.map(
    whenFree(Effect.uninterruptible(sessions.turn(session, (open) => Effect.flatMap(ownersOwn(session, from), (owners) => open.transact((events) => {
      const standing = standingIn(knowledgeOf(events), events, owners)
      return Effect.succeed({ draft: standing === "current" ? Option.some(stored(curationFailedEvent, { source: source.id, attempt, reason: code })) : Option.none(), result: standing })
    }))))),
    (noted): CurationOutcome => (noted.result === "current" ? { _tag: "Failed", source, attempt, calls: calls(), reason: said } : refused(noted.result)),
  )
  // What the curator is shown is read from the knowledge as it stood when the source was read.
  const shown = shownFor(knowledge, source)
  const prompt = curationPrompt(source, shown, options.prompt ?? {})
  const first = yield* ask(prompt, "extract")
  if (Result.isFailure(first)) return Option.some(yield* failed(NOT_CURATED.call, first.failure))
  const proposal = curationOf(first.success)
  if (Option.isNone(proposal)) return Option.some(yield* failed(NOT_CURATED.reply, NOT_CURATED.reply))
  let read = proposal.value
  if (options.review !== false) {
    const second = yield* ask(reviewPrompt(prompt, first.success), "review")
    if (Result.isFailure(second)) return Option.some(yield* failed(NOT_CURATED.call, second.failure))
    const reviewed = curationOf(second.success)
    if (Option.isNone(reviewed)) return Option.some(yield* failed(NOT_CURATED.review, NOT_CURATED.review))
    read = reviewed.value
  }
  const stage = staged(read.curation, source, shown)
  // What passed is stored in one turn, over the knowledge as it stands now: it may have moved while the model answered.
  // The turn is not cut short, so its records are never stored without the one that says the source was curated.
  // A source erased, or any erasure, while the curator was asked (ADRs 0046 and 0048) stores nothing: the records are
  // made over the knowledge as it stands when they are stored, which no longer holds the source or is a generation on.
  const kept = yield* whenFree(Effect.uninterruptible(sessions.turn(session, (open) => Effect.gen(function* () {
    const owners = yield* ownersOwn(session, from)
    const made = yield* storeMade(open, (now, events) => {
      if (standingIn(now, events, owners) !== "current") return []
      const drafts = draftsOf(stage, now, source)
      return [...drafts, stored(curatedEvent, { source: source.id, calls: prompts.length, kept: drafts.length, dropped: stage.dropped.slice(0, DROPPED_SHOWN) })]
    })
    const events = yield* open.journal
    return made.length === 0 ? Result.fail(standingIn(knowledgeOf(events), events, owners)) : Result.succeed(keptFrom(events, source.id))
  }))))
  if (Result.isFailure(kept)) return Option.some(refused(kept.failure === "current" ? "stale" : kept.failure))
  const outcome: CurationOutcome = { _tag: "Curated", source, attempt, calls: calls(), shown, malformed: read.malformed, dropped: stage.dropped, kept: kept.success }
  return Option.some(outcome)
})

/** A source's own fields, by name, with `context`: a host's value may hold more (a `TurnSource`'s text), never stored. */
const sourceFieldsOf = (source: NewSource, context: NewSource["context"]): NewSource => ({
  said: source.said,
  at: source.at,
  ...(context === undefined ? {} : { context }),
  ...(source.from === undefined ? {} : { from: source.from }),
  ...(source.meta === undefined ? {} : { meta: source.meta }),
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
 * while the curator was asked (`eraseSources`, ADR 0046) stores nothing more, and answers `Failed` with the reason
 * `NOT_CURATED.erased`; any other erasure meanwhile stores nothing either (`NOT_CURATED.stale`, ADR 0048), the source
 * left for `curateAgain`. A source that is a turn an erasure took out, or a turn of a conversation one took out, is
 * not stored (`NOT_CURATED.tombstoned`), whatever source id it comes under; a branch is a conversation of its own,
 * which an erasure in the conversation it was cut from does not reach. A new source of a conversation an earlier turn
 * of which was erased is stored without its context, which the host read again from the conversation. Into an owner's
 * knowledge (`ownedKnowledgeId`), a source of a conversation whose owner (`conversationOwner`) is not that owner, or
 * cannot be told (a chain of two people, a conversation the store no longer holds), is not stored
 * (`NOT_CURATED.otherOwner`), whoever asks: a `plugin.` session is a trusted host's, run only for the person whose root
 * it is under; a source that names no conversation (no `from`) is the host's to vouch for. A source that is not stored
 * answers with the id it would have taken, which a later source takes. An interruption stores neither record, so the
 * source stays `Pending` and `curateAgain` can take it up; the turns that store the records are not cut short once
 * begun, so what a curation kept is never stored without its `plugin.knowledge.curated` by its caller. A stop of one
 * of its turns (ADR 0041: a cancel, an expiry, the plugin closing) fails it with the stop (`NoOpenTurn` with its
 * `stop`, which `stopOf` reads), never a defect: a stop between two of the records refuses the rest, and the source
 * stays without `plugin.knowledge.curated`, for `curateAgain`.
 *
 * A host's screen (`options.screen`, ADR 0049) runs first, before anything is journaled: the source it gives is the one
 * curated and stored, and a source it keeps nothing of answers `Failed` with `NOT_CURATED.screened`, no turn opened and
 * no curator asked. A source the screen let through is stored before its curator is asked, whatever the curator keeps
 * of it: it is what `curateAgain` takes up after a crash or a failed call; a host that wants nothing kept of a source
 * the curator kept nothing of erases it (`eraseSources`).
 *
 * @public
 */
export const curate =Effect.fn("knowledge.curate")(function* (session: SessionId, given: NewSource, options: CurateOptions = {}) {
  const sessions = yield* Sessions
  // The host's screen, before anything is journaled, not even a turn (ADR 0049): a source it keeps nothing of is
  // answered with the id it would have taken, read and not stored.
  const screened = options.screen === undefined ? Option.some(given) : yield* options.screen(given)
  if (Option.isNone(screened)) {
    const held = yield* heldJournal(sessions, session)
    const id = nextIds(knowledgeOf(Option.match(held, { onNone: () => [], onSome: (journal) => journal.events }))).source
    const refused: CurationOutcome = { _tag: "Failed", source: { ...sourceFieldsOf(given, given.context), id }, attempt: 1, calls: { prompts: [], replies: [] }, reason: NOT_CURATED.screened }
    return refused
  }
  // What the screen gives back is what is said and kept; whose it is stays the host's source's (ADR 0049): a screen
  // that leaves `from` out decides nothing of the owner, the tombstones or the context, and the stored source keeps it.
  const from = given.from
  const { from: _screenedFrom, ...kept } = screened.value
  const source: NewSource = { ...kept, ...(from === undefined ? {} : { from }) }
  // The source's id is decided on the journal at the place it is stored (ADR 0040): another writer's source between
  // the read and the write has it decided again. An owner's knowledge keeps only its owner's turns (ADR 0048), told
  // in the turn that stores the source.
  const made = yield* whenFree(sessions.turn(session, (open) => Effect.flatMap(ownersOwn(session, from), (owners) => Effect.map(open.transact((events) => {
    const knowledge = knowledgeOf(events)
    const refusal = !owners
      ? Option.some(NOT_CURATED.otherOwner)
      : tombstonedIn(session, knowledge, from)
      ? Option.some(NOT_CURATED.tombstoned)
      : Option.none<string>()
    // A context a host read again from a conversation an earlier turn of which was erased may hold that turn (ADR 0048).
    const held = from !== undefined && contextHeld(knowledge.erasures, conversationKeyOf(session, from.session), from.turn)
    const context = held ? undefined : source.context
    return Effect.map(checkedSourceData({ ...sourceFieldsOf(source, context), id: nextIds(knowledge).source }), (data) => ({
      draft: Option.isNone(refusal) ? Option.some(stored(sourceEvent, data)) : Option.none(),
      result: { data, refusal },
    }))
  }), (done) => ({ ...done.result, stored: done.stored })))))
  if (Option.isSome(made.refusal)) {
    const refused: CurationOutcome = { _tag: "Failed", source: made.data, attempt: 1, calls: { prompts: [], replies: [] }, reason: made.refusal.value }
    return refused
  }
  // Screened already: the source stored is the screen's.
  const { screen: _screened, ...unscreened } = options
  if (Option.isNone(made.stored)) return yield* Effect.die(new Error("a curation source was accepted without its record"))
  return yield* Effect.flatMap(curateStored(session, made.data.id, unscreened, { attempt: 1, after: made.stored.value.seq, retry: false }), Option.match({
    onSome: Effect.succeed,
    onNone: () => Effect.succeed<CurationOutcome>({ _tag: "Failed", source: made.data, attempt: 1, calls: { prompts: [], replies: [] }, reason: NOT_CURATED.erased }),
  }))
})

/**
 * The curation step for a source already stored that no curation kept (`Pending`, or `Failed`): a source whose
 * curation was cut short, or failed, or was never asked for after a restart, or one an erasure reset (ADR 0048). Its
 * try is one more than those that failed. None when the session holds no such source, or the source was curated.
 * It waits, as `curate` does, for the curation under way of a source stored before it; runs the host's screen over the
 * stored source (`options.screen`: what it keeps is what the curator is shown, none asks no curator and answers
 * `NOT_CURATED.screened`); and, once the source is still to be curated, stores `plugin.knowledge.retried` in a turn of
 * the session before it asks its curator (ADR 0049), so a later curation in any process waits for it.
 * The latest such mark takes over the source immediately. An older worker can finish its call, but stores neither
 * a result nor a failure and answers `Failed` with `NOT_CURATED.superseded`.
 *
 * @public
 */
export const curateAgain = Effect.fn("knowledge.curate_again")(function* (session: SessionId, source: SourceId, options: CurateOptions = {}) {
  const sessions = yield* Sessions
  const events = (yield* sessions.read(session)).events
  const known = knowledgeOf(events).sources.find((one) => one.source.id === source)
  const attempt = Option.flatMap(Option.fromNullishOr(known), (one) => SourceState.match(one.state, {
    Pending: () => Option.some(1),
    Curated: () => Option.none<number>(),
    Failed: ({ attempts }) => Option.some(attempts + 1),
  }))
  if (known === undefined || Option.isNone(attempt)) return Option.none<CurationOutcome>()
  return yield* curateStored(session, known.source.id, options, { attempt: attempt.value, after: events.at(-1)?.seq ?? 0, retry: true })
})

/**
 * Append a tombstone, when it decides anything, and carry out what every tombstone decided, in a turn of the session
 * (ADR 0048): `decide` reads the journal as a reader sees it and gives the tombstone, or none.
 */
const eraseWith = <R>(session: SessionId, decide: (events: ReadonlyArray<StoredEvent>) => Option.Option<KnowledgeTombstoneData>, dropAt: DropAt<R>) => Effect.gen(function* () {
  const sessions = yield* Sessions
  const none: ErasedSources = { sources: [], reset: [], records: 0 }
  // A session the store does not hold holds none of the sources: there is nothing to erase.
  if (Option.isNone(yield* heldJournal(sessions, session))) return none
  return yield* erasureTurn(sessions, session, (open) => Effect.gen(function* () {
    const tombstone = decide(yield* open.journal)
    // The tombstone comes first, and decides: every reader leaves out what it erases from then on, and a redaction that
    // fails after it exposes nothing; the next erasure, or `finishErasures`, carries it out. One that owes the space a
    // drop records the generation it read just before (ADR 0049).
    if (Option.isSome(tombstone)) yield* open.append(stored(knowledgeTombstoneEvent, owing(tombstone.value, yield* dropAt)))
    const records = yield* redactFresh(open)
    const done: ErasedSources = Option.match(tombstone, {
      onNone: () => ({ ...none, records }),
      onSome: (data) => ({ sources: data.sources, reset: data.reset, records }),
    })
    return done
  }))
})

/**
 * Erase sources from a knowledge session (ADRs 0046 and 0048): in a turn of the session, so no curation stores between
 * the read and the redaction, a `plugin.knowledge.tombstone` appended (`tombstoneOf`): the sources held among them,
 * with every other source of one of their turns (the turn kept twice, under two ids), their turns, and every later
 * source of the same conversations, reset (`reset`: a later turn's curation may have been made with an erased turn in
 * view, as its context or as what was known, so what it made goes, and the source waits, without its context, for
 * `curateAgain`). Then what `erasureOf` gives is changed (`JournalErasure.redact`, a compare and set): every record
 * that holds what the sources said or what was made of it, or what a reset source's curation made, replaced at its
 * place by `plugin.knowledge.erased`. A branch is a conversation of its own: its sources are not reached, and a host
 * erases each conversation it wants gone (`eraseConversation`). A source the session does not hold is passed over;
 * with none held, or no session, no tombstone is appended. The turn waits while another holds the session, as the
 * curation step's do. What a source ended stands again; an entity it named stays while a memory of a kept source is
 * about it. The vectors of the session's memories are an index of it: a host that keeps them per owner drops the
 * owner's space (`VectorSpaces.drop`), and the next request embeds what stands again.
 *
 * @public
 */
export const eraseSources = Effect.fn("knowledge.erase_sources")(function* (session: SessionId, sources: ReadonlyArray<SourceId>) {
  return yield* sourcesErasure(session, sources, NO_DROP)
})

/** `eraseSources`, its tombstone recording the space's generation `dropAt` reads. */
const sourcesErasure = <R>(session: SessionId, sources: ReadonlyArray<SourceId>, dropAt: DropAt<R>) =>
  eraseWith(session, (events) => Option.filter(Option.some(tombstoneOf(session, events, sources)), (data) => data.sources.length > 0), dropAt)

/** `eraseConversation`, its tombstone recording the space's generation `dropAt` reads. */
const conversationErasure = <R>(session: SessionId, conversation: SessionId, dropAt: DropAt<R>) =>
  eraseWith(session, (events) => {
    const tombstone = conversationTombstoneOf(session, events, conversation)
    const done = knowledgeOf(events).erasures.conversations.includes(conversationKeyOf(session, conversation))
    return done && tombstone.sources.length === 0 ? Option.none() : Option.some(tombstone)
  }, dropAt)

/**
 * Erase a conversation from a knowledge session (ADR 0048): in a turn of the session, a `plugin.knowledge.tombstone`
 * of the conversation's key appended (`conversationTombstoneOf`), so no turn of it is curated again, whatever source id
 * it comes under or whenever a queued curation of it arrives, even when the session holds none of its sources yet;
 * then every source of it erased as `eraseSources` erases one. A branch of it, or the conversation it was cut from, is
 * a conversation of its own, which a host erases on its own. A session the store does not hold is left as it is:
 * `eraseOwnedConversation` makes the owner's.
 *
 * @public
 */
export const eraseConversation = Effect.fn("knowledge.erase_conversation")(function* (session: SessionId, conversation: SessionId) {
  return yield* conversationErasure(session, conversation, NO_DROP)
})

/**
 * Erase an owner's knowledge and its vectors (ADRs 0046 and 0047), for a host that recalls by meaning
 * (`withOwnedKnowledgeByMeaning`): `eraseKnowledgeOf(owner)`, then the owner's space of `VectorSpaces` dropped, its
 * generation one more, so no vector of its sentences is kept, and a request that read the knowledge before the
 * erasure puts none back. The journal is redacted before the space is dropped: a request reads the generation before
 * the journal. The space is dropped whatever came of the erasure (a stop of its turn, a redaction the store refused),
 * and the erasure's failure given after. True when there was a session.
 *
 * @public
 */
export const eraseOwnedKnowledge = Effect.fn("knowledge.erase_owned")(function* (owner: OwnerId) {
  return yield* droppingSpace(owner, ownerErasure(owner, spaceAt(owner)), true)
})

/**
 * An erasure of an owner's knowledge, then the owner's space of `VectorSpaces` dropped when `always` holds (whole-owner
 * erasure redacts tombstones into stubs) or when a tombstone owes a drop (`dropOwed`, ADR 0048 & ADR 0049):
 * an erasure stopped or failed after its tombstone (a cancel of its turn, a redaction the store refused) still decides
 * for every reader, while a vector is kept under its sentence's digest (`meaningKey`), which only the drop takes out; a
 * retry that added no tombstone and owes no drop leaves existing vectors in place. The
 * erasure's own failure is given after the drop; a drop that fails is the failure.
 */
const droppingSpace = <A, E, R>(owner: OwnerId, erase: Effect.Effect<A, E, R>, always: boolean) => Effect.gen(function* () {
  const exit = yield* Effect.exit(erase)
  yield* dropOwed(owner, always || Exit.isFailure(exit))
  return yield* Exit.match(exit, { onSuccess: (done) => Effect.succeed(done), onFailure: (cause) => Effect.failCause(cause) })
})

/**
 * Drop the owner's space when a tombstone of their knowledge owes it a drop, or `always` (ADR 0049), then mark paid the
 * tombstones that owed one before the drop began (`paidBy`, read before it): a tombstone stored after the drop began
 * stays owed, since a request may have put what it erases after the drop. The marks are a redaction in a turn of the
 * owner's session, a compare and set; one that fails leaves the drop owed, which costs a later drop and nothing more,
 * so it is logged and never fails the step. Whether the space was dropped.
 */
const dropOwed = (owner: OwnerId, always: boolean) => Effect.gen(function* () {
  const sessions = yield* Sessions
  const spaces = yield* VectorSpaces
  const session = ownedKnowledgeId(owner)
  const owing = Option.match(yield* heldJournal(sessions, session), { onNone: () => [], onSome: (journal) => paidBy(journal.events) })
  if (!always && owing.length === 0) return false
  const maxPlace = owing.reduce<number>((max, one) => Math.max(max, one.place), 0)
  yield* spaces.drop(SpaceName.make(session))
  if (owing.length > 0) {
    yield* erasureTurn(sessions, session, (open) => Effect.gen(function* () {
      const erasure = yield* JournalErasure
      const once = Effect.gen(function* () {
        const due = paidBy(yield* openJournal(open)).filter((one) => one.place <= maxPlace)
        if (due.length > 0) yield* erasure.redact(session, due)
      })
      yield* Effect.retry(once, { while: isConflict, times: REDACT_TRIES })
    })).pipe(
      Effect.ignoreCause({ log: "Warn", message: `the drops paid in ${session} could not be marked; they stay owed` }),
    )
  }
  return true
})

/**
 * Erase sources from an owner's knowledge and its vectors (ADRs 0046 and 0047), for a host that recalls by meaning:
 * `eraseSources` over the owner's knowledge session, then the owner's space dropped, its generation one more, since a
 * vector is keyed by its sentence's digest and an erased one would stay. Vectors are an index of the journal: the next request
 * embeds what stands again (a call for each 32 of the owner's memories).
 *
 * @public
 */
export const eraseOwnedSources = Effect.fn("knowledge.erase_owned_sources")(function* (owner: OwnerId, sources: ReadonlyArray<SourceId>) {
  return yield* droppingSpace(owner, sourcesErasure(ownedKnowledgeId(owner), sources, spaceAt(owner)), false)
})

/**
 * Erase a conversation from an owner's knowledge and its vectors (ADR 0048): the owner's knowledge session read or
 * made (`ownedKnowledgeSession`), so the conversation's tombstone is held even before anything of it was curated;
 * `eraseConversation` over it; then the owner's space dropped when a tombstone owes one, as `eraseOwnedSources` drops it.
 *
 * @public
 */
export const eraseOwnedConversation = Effect.fn("knowledge.erase_owned_conversation")(function* (owner: OwnerId, conversation: SessionId) {
  return yield* droppingSpace(owner, Effect.flatMap(ownedKnowledgeSession(owner), (session) => conversationErasure(session, conversation, spaceAt(owner))), false)
})

/**
 * Carry out what the erasures of an owner's knowledge decided and did not finish, with their vectors (ADR 0049): what
 * a redaction left (`finishErasures` of the owner's session), then the drop of the owner's space a tombstone still
 * owes. An owned erasure records in its tombstone that it owes a drop (`drop`), and drops the space after its turn,
 * then marks the tombstone paid (`dropped`); one that failed or died before the mark leaves the drop owed, which
 * `owedDrop` reads from the journal alone. Only a drop that began after a tombstone was stored pays it: a drop that
 * came between an erasure's read of the generation and its tombstone (another erasure's) pays nothing it owes. The
 * space is dropped whatever came of the redaction, the tombstones that owed it before it began marked paid (`paidBy`),
 * and the redaction's failure given after, as an owned erasure gives it. With nothing owed it drops nothing: a second
 * call finds every tombstone marked. No session: nothing to do.
 *
 * @public
 */
export const finishOwnedErasures = Effect.fn("knowledge.finish_owned_erasures")(function* (owner: OwnerId) {
  const redacted = yield* Effect.exit(finishErasures(ownedKnowledgeId(owner)))
  const dropped = yield* dropOwed(owner, false)
  const records = yield* Exit.match(redacted, { onSuccess: (done) => Effect.succeed(done), onFailure: (cause) => Effect.failCause(cause) })
  const finished: FinishedErasures = { records, dropped }
  return finished
})
