import { Clock, Effect, Option, Predicate, Result, Schedule } from "effect"
import type { Context } from "effect"
import { isReservedOwner, JOURNAL_FORMAT, JournalStorage, Owner, Sessions, stored } from "@xandreed/core"
import type { Branch, Journal, JournalStorageError, OpenSession, Origin, SessionHeader, SessionId, StoredDraft, StoredEvent } from "@xandreed/core"
import type { OwnerId, Redaction } from "../erasure/erasure.entity.js"
import { ownerIdOf } from "../erasure/erasure.entity.functions.js"
import { JournalErasure } from "../erasure/erasure.port.js"
import { SpaceName } from "../vector-store/vector-store.entity.js"
import { VectorSpaces } from "../vector-store/vector-spaces.port.js"
import { Curator } from "./curator.port.js"
import {
  curatedEvent, curationFailedEvent, DROPPED_SHOWN, KNOWLEDGE_OWNER, KNOWLEDGE_SESSION, knowledgeTombstoneEvent, NOT_CURATED, OWNED_KNOWLEDGE_PREFIX, OwnerRefused, sourceEvent,
  SourceState,
} from "./knowledge.entity.js"
import type { CurateOptions, CurationOutcome, ErasedSources, Erasures, Knowledge, Lineage, NewSource, SourceData, SourceFrom, SourceId } from "./knowledge.entity.js"
import {
  contextHeld, conversationKeyOf, erasureOf, erasureOfAll, keptFrom, knowledgeOf, nextIds, ownedKnowledgeId, ownLineage, storedKnowledgeOf, tombstoned, tombstoneOf,
  unfinishedOf, wholeTombstoneOf,
} from "./knowledge.entity.functions.js"
import { curationOf, draftsOf, staged } from "./knowledge-curation.entity.functions.js"
import { curationPrompt, reviewPrompt } from "./knowledge-prompt.entity.functions.js"
import { shownFor } from "./knowledge-shown.entity.functions.js"

/** A source as it is stored without its context. */
const withoutContext = ({ context: _context, ...rest }: SourceData): SourceData => rest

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

/**
 * The sessions a branch was cut from, nearest first, with the place of each cut: as its header records them
 * (`Branch.of`, then `Branch.origins`, ADR 0048), never walked through those sessions, so a session between that the
 * store no longer holds changes nothing. A header written before `origins` names only the session it was cut from: the
 * sessions before it are read from that session's header, as far as the store holds them.
 */
const originsOf = (sessions: Context.Service.Shape<typeof Sessions>, branch: Branch): Effect.Effect<ReadonlyArray<Origin>, JournalStorageError> => Effect.gen(function* () {
  const recorded: Array<Origin> = [{ of: branch.of, through: branch.through }]
  if (branch.origins !== undefined) return [...recorded, ...branch.origins]
  let parent = yield* heldJournal(sessions, branch.of)
  while (Option.isSome(parent) && parent.value.header.branch !== undefined) {
    if (recorded.length > OWNER_CHAIN) return yield* Effect.die(new Error(`the branches before session ${branch.of} go round, or past ${OWNER_CHAIN} sessions`))
    const before = parent.value.header.branch
    recorded.push({ of: before.of, through: before.through })
    if (before.origins !== undefined) return [...recorded, ...before.origins]
    parent = yield* heldJournal(sessions, before.of)
  }
  return recorded
})

/**
 * Where a conversation's turns were first said (`Lineage`, ADR 0048), keyed for the knowledge session `knowledge`: the
 * conversation, then each session it was cut from (`originsOf`), nearest first. Each cut's turn is read from the
 * conversation's own journal, which holds the copied records at their places: a cut past what the conversation copied
 * (its record not in the conversation's journal) holds every turn it did copy. A conversation the store does not hold
 * is its own lineage.
 */
const lineageOf = (sessions: Context.Service.Shape<typeof Sessions>, knowledge: SessionId, conversation: SessionId) => Effect.gen(function* () {
  const own = ownLineage(conversationKeyOf(knowledge, conversation))
  const journal = yield* heldJournal(sessions, conversation)
  if (Option.isNone(journal) || journal.value.header.branch === undefined) return own
  const events = journal.value.events
  let through = Number.POSITIVE_INFINITY
  const origins = (yield* originsOf(sessions, journal.value.header.branch)).map((origin) => {
    const cut = events.find((event) => event.seq === origin.through)
    if (cut !== undefined) through = Math.min(through, cut.turn)
    return { conversation: conversationKeyOf(knowledge, origin.of), through }
  })
  const lineage: Lineage = [...own, ...origins]
  return lineage
})

/** The lineage of every conversation `journal`'s sources came from, read once each, for the pure rules. */
const lineagesOf = (sessions: Context.Service.Shape<typeof Sessions>, knowledge: SessionId, journal: ReadonlyArray<StoredEvent>) => Effect.gen(function* () {
  const named = [...new Set(storedKnowledgeOf(journal).sources.flatMap((one) => (one.source.from === undefined ? [] : [one.source.from.session])))]
  const read = yield* Effect.forEach(named, (one) => Effect.map(lineageOf(sessions, knowledge, one), (lineage) => [one, lineage] as const), { concurrency: 1 })
  const map = new Map(read)
  return (conversation: SessionId): Lineage => map.get(conversation) ?? ownLineage(conversationKeyOf(knowledge, conversation))
})

/** How many times a redaction made over a journal another writer changed meanwhile is made again (ADR 0048). */
const REDACT_TRIES = 8

/** A refusal of a redaction because a record it was made from changed, or a place it names moved (`SeqConflict`). */
const isConflict = (error: JournalStorageError): boolean => error.reason === "SeqConflict"

/**
 * Redact what `changesOf` makes of the session's journal as it stands, as a compare and set (ADR 0048): each change is
 * made from the record it reads, and a store refuses the whole once one changed; the journal is then read again and
 * the changes made anew, `REDACT_TRIES` times at most. A redaction made from a journal an erasure has finished since
 * finds nothing left to change.
 */
const redactFresh = (session: SessionId, read: Effect.Effect<ReadonlyArray<StoredEvent>, JournalStorageError>, changesOf: (events: ReadonlyArray<StoredEvent>) => Effect.Effect<ReadonlyArray<Redaction>, JournalStorageError>) =>
  Effect.gen(function* () {
    const erasure = yield* JournalErasure
    const once = Effect.gen(function* () {
      const changes = yield* changesOf(yield* read)
      if (changes.length > 0) yield* erasure.redact(session, changes)
      return changes.length
    })
    return yield* Effect.retry(once, { while: isConflict, times: REDACT_TRIES })
  })

/**
 * The redaction of what the tombstones of `journal` decided and its records do not show yet: the sources and contexts
 * a tombstone names, and everything before the last whole erasure's tombstone (`unfinishedOf`).
 */
const unfinishedChanges = (journal: ReadonlyArray<StoredEvent>): ReadonlyArray<Redaction> => {
  const left = unfinishedOf(journal)
  const whole = Option.match(left.whole, { onNone: () => [], onSome: (before) => erasureOfAll(journal, before) })
  return [...whole, ...erasureOf(journal, left)]
}

/**
 * Carry out what the erasures of a knowledge session decided and a redaction did not finish (ADR 0048): an erasure's
 * tombstone is stored before its redaction, and a redaction that failed, or was cut short, leaves records that every
 * fold already leaves out (`knowledgeOf`) but the store still holds. In a turn of the session, waited for as the
 * curation step's are, they are redacted as the tombstones decided (`unfinishedOf`, a compare and set); no record of
 * knowledge is appended, and with nothing left no turn is opened. Every erasure does this too. The number of records
 * changed; 0 when nothing was left, or there is no session.
 *
 * @public
 */
export const finishErasures = Effect.fn("knowledge.finish_erasures")(function* (session: SessionId) {
  const sessions = yield* Sessions
  // Read first: with nothing left to redact, no turn is opened, and nothing is stored.
  const journal = yield* heldJournal(sessions, session)
  if (Option.isNone(journal) || unfinishedChanges(journal.value.events).length === 0) return 0
  return yield* whenFree(Effect.uninterruptible(sessions.turn(session, (open) =>
    redactFresh(session, open.journal, (events) => Effect.succeed(unfinishedChanges(events))))))
})

/** A session's journal, or none when the store does not hold it. */
const heldJournal = (sessions: Context.Service.Shape<typeof Sessions>, session: SessionId) =>
  sessions.read(session).pipe(Effect.map(Option.some), Effect.catchIf(isMissing, () => Effect.succeed(Option.none<Journal>())))

/**
 * Erase an owner's knowledge (ADRs 0046 and 0048): in a turn of their knowledge session, waited for as the curation
 * step's are, a `plugin.knowledge.tombstone` of every source and turn it held appended (`wholeTombstoneOf`), which
 * every fold reads at once as everything before it erased; then every record before it that is not core's own replaced
 * by `plugin.knowledge.erased`, each source it held named once, at its own record, and every failed turn's reason left
 * as `erased` (`erasureOfAll`, `JournalErasure.redact`, a compare and set, made again over the journal as it stands
 * when another writer changed a record meanwhile). The tombstone comes first: a redaction that fails after it exposes
 * nothing, and the next erasure or `finishErasures` carries it out. The session stays, with no words of what it held,
 * its places, turns and times kept: a curation asked before the erasure stores nothing, no source's id is given again,
 * and none of its turns is curated again. True when there was a session. Their vectors and passages are their own
 * contracts' (`VectorSpaces.drop` of `ownedKnowledgeId(owner)`, `PassageStore.erase(owner)`): `eraseOwnedKnowledge`
 * drops the vectors too.
 *
 * @public
 */
export const eraseKnowledgeOf = Effect.fn("knowledge.erase_owner")(function* (owner: OwnerId) {
  const sessions = yield* Sessions
  const session = ownedKnowledgeId(owner)
  if (Option.isNone(yield* heldJournal(sessions, session))) return false
  yield* whenFree(Effect.uninterruptible(sessions.turn(session, (open) => Effect.gen(function* () {
    const events = yield* open.journal
    yield* open.append(stored(knowledgeTombstoneEvent, wholeTombstoneOf(events, yield* lineagesOf(sessions, session, events))))
    yield* redactFresh(session, open.journal, (now) => Effect.succeed(unfinishedChanges(now)))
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
 * Whether a curation may still store: its source is held, is no turn an erasure took out, and no erasure came since it
 * read the knowledge (ADR 0048).
 */
type Standing = "current" | "erased" | "stale" | "tombstoned" | "otherOwner"

/** The reason a curation that may not store answers with. */
const NOT_STORED: Record<Exclude<Standing, "current">, string> = {
  erased: NOT_CURATED.erased,
  stale: NOT_CURATED.stale,
  tombstoned: NOT_CURATED.tombstoned,
  otherOwner: NOT_CURATED.otherOwner,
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

/**
 * One try at a stored source: the curator asked, the reply checked, and what passed stored with the record that the
 * source was curated; or, when a call fails or a reply holds no JSON object, the record that the try failed. The
 * model calls run outside any turn of the knowledge session, which takes one turn at a time. The source and the
 * knowledge's generation (`Erasures.generation`, ADR 0048) are read from the journal the prompt is made from, so an
 * erasure between the source's store and this read is in both: the source as an erasure left it (its context rewritten),
 * and a generation that holds it. Each store checks both again where it stores: a source no longer held stores nothing
 * (`NOT_CURATED.erased`), and a generation that moved stores nothing either (`NOT_CURATED.stale`: the source stays,
 * pending, for `curateAgain`), since what the curator was shown, and so what it answered, may hold what was erased.
 * A source whose turn an erasure took out is not curated (`NOT_CURATED.tombstoned`), and one whose conversation is not
 * the owned knowledge's owner's, read where each record is stored, stores nothing (`NOT_CURATED.otherOwner`). A
 * failure is stored in the kernel's fixed words (`NOT_CURATED.call`, `.reply`, `.review`), never the curator's.
 */
const curateStored = (session: SessionId, id: SourceId, attempt: number, options: CurateOptions) => Effect.gen(function* () {
  const sessions = yield* Sessions
  const curator = yield* Curator
  const prompts: Array<string> = []
  const replies: Array<string> = []
  const calls = () => ({ prompts: [...prompts], replies: [...replies] })
  const knowledge = knowledgeOf((yield* sessions.read(session)).events)
  const known = knowledge.sources.find((one) => one.source.id === id)
  if (known === undefined) return Option.none<CurationOutcome>()
  const from = known.source.from
  const lineage = from === undefined ? [] : yield* lineageOf(sessions, session, from.session)
  // A context that may hold a turn an erasure took out is never shown, whatever the redaction has done yet.
  const turnOf = Option.map(Option.fromNullishOr(from), (at) => at.turn)
  const source: SourceData = contextHeld(knowledge.erasures, turnOf, lineage) ? withoutContext(known.source) : known.source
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
  const standingIn = (now: Knowledge, owners: boolean): Standing =>
    !owners
      ? "otherOwner"
      : !now.sources.some((one) => one.source.id === source.id)
      ? "erased"
      : from !== undefined && tombstoned(now.erasures, from.turn, lineage)
      ? "tombstoned"
      : now.erasures.generation === generation
      ? "current"
      : "stale"
  const refused = (standing: Exclude<Standing, "current">): CurationOutcome => ({ _tag: "Failed", source, attempt, calls: calls(), reason: NOT_STORED[standing] })
  // A turn an erasure took out, or another person's, is never curated, whatever source id it came under (ADR 0048).
  const before = standingIn(knowledge, yield* ownersOwn(session, from))
  if (before !== "current") return Option.some(refused(before))
  /** The try's failure stored in the kernel's words (`stored`), answered with its own (`said`, the curator's for a call). */
  const failed = (code: string, said: string) => Effect.map(
    whenFree(Effect.uninterruptible(sessions.turn(session, (open) => Effect.flatMap(ownersOwn(session, from), (owners) => open.transact((events) => {
      const standing = standingIn(knowledgeOf(events), owners)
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
    const made = yield* storeMade(open, (now) => {
      if (standingIn(now, owners) !== "current") return []
      const drafts = draftsOf(stage, now, source)
      return [...drafts, stored(curatedEvent, { source: source.id, calls: prompts.length, kept: drafts.length, dropped: stage.dropped.slice(0, DROPPED_SHOWN) })]
    })
    const events = yield* open.journal
    return made.length === 0 ? Result.fail(standingIn(knowledgeOf(events), owners)) : Result.succeed(keptFrom(events, source.id))
  }))))
  if (Result.isFailure(kept)) return Option.some(refused(kept.failure === "current" ? "stale" : kept.failure))
  const outcome: CurationOutcome = { _tag: "Curated", source, attempt, calls: calls(), shown, malformed: read.malformed, dropped: stage.dropped, kept: kept.success }
  return Option.some(outcome)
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
 * left for `curateAgain`. A source that is a turn an erasure took out, by where it was first said (a branch's copy
 * of it too), is not stored (`NOT_CURATED.tombstoned`), and a context that may hold one is stored without it. Into
 * an owner's knowledge (`ownedKnowledgeId`), a source of a conversation whose owner (`conversationOwner`) is not that
 * owner, or cannot be told (a chain of two people, a conversation the store no longer holds), is not stored
 * (`NOT_CURATED.otherOwner`), whoever asks: a `plugin.` session is a trusted host's, run only for the person whose root
 * it is under; a source that names no conversation (no `from`) is the host's to vouch for. A source that is not stored
 * answers with the id it would have taken, which a later source takes. An interruption stores neither record, so the
 * source stays `Pending` and `curateAgain` can take it up; the turns that store the records are not cut short once
 * begun, so what a curation kept is never stored without its `plugin.knowledge.curated`.
 *
 * @public
 */
export const curate = Effect.fn("knowledge.curate")(function* (session: SessionId, source: NewSource, options: CurateOptions = {}) {
  const sessions = yield* Sessions
  const from = source.from
  const lineage = from === undefined ? [] : yield* lineageOf(sessions, session, from.session)
  const turnOf = Option.map(Option.fromNullishOr(from), (at) => at.turn)
  // The source's id is decided on the journal at the place it is stored (ADR 0040): another writer's source between
  // the read and the write has it decided again. An owner's knowledge keeps only its owner's turns (ADR 0048), told
  // in the turn that stores the source.
  const made = yield* whenFree(sessions.turn(session, (open) => Effect.flatMap(ownersOwn(session, from), (owners) => Effect.map(open.transact((events) => {
    const knowledge = knowledgeOf(events)
    const refusal = !owners
      ? Option.some(NOT_CURATED.otherOwner)
      : from !== undefined && tombstoned(knowledge.erasures, from.turn, lineage)
      ? Option.some(NOT_CURATED.tombstoned)
      : Option.none<string>()
    // A context that may hold an erased turn's words (ADR 0048: a turn of its lineage an erasure took out, read again
    // from the conversation by the host) is not stored: the erasure decides by where turns were first said.
    const context = source.context !== undefined && !contextHeld(knowledge.erasures, turnOf, lineage) ? source.context : undefined
    // The source's own fields, by name: a host's value may hold more (a `TurnSource`'s text), which is never stored.
    const data: SourceData = {
      id: nextIds(knowledge).source,
      said: source.said,
      at: source.at,
      ...(context === undefined ? {} : { context }),
      ...(from === undefined ? {} : { from }),
      ...(source.meta === undefined ? {} : { meta: source.meta }),
    }
    return Effect.succeed({ draft: Option.isNone(refusal) ? Option.some(stored(sourceEvent, data)) : Option.none(), result: { data, refusal } })
  }), (done) => done.result))))
  if (Option.isSome(made.refusal)) {
    const refused: CurationOutcome = { _tag: "Failed", source: made.data, attempt: 1, calls: { prompts: [], replies: [] }, reason: made.refusal.value }
    return refused
  }
  return yield* Effect.flatMap(curateStored(session, made.data.id, 1, options), Option.match({
    onSome: Effect.succeed,
    onNone: () => Effect.succeed<CurationOutcome>({ _tag: "Failed", source: made.data, attempt: 1, calls: { prompts: [], replies: [] }, reason: NOT_CURATED.erased }),
  }))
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
  return yield* curateStored(session, known.source.id, attempt.value, options)
})

/**
 * Erase sources from a knowledge session (ADRs 0046 and 0048): in a turn of the session, so no curation stores between
 * the read and the redaction, a `plugin.knowledge.tombstone` of the turns they were (each named where it was first
 * said) appended, then what `erasureOf` gives changed (`JournalErasure.redact`, whole or nothing): every record that
 * holds what the sources said or what was made of it replaced at its place by `plugin.knowledge.erased`, and every
 * kept source whose context may hold an erased turn's words (`contextHeld`: by where turns were first said, never by
 * place) rewritten without it. Every other source that is, or copies, one of those turns is erased with them, and
 * answered among `sources`. A source the session does not hold is passed over; with none held, or no session, nothing
 * is appended or redacted. The turn waits while
 * another holds the session, as the curation step's do. What a source ended stands again; an entity it named stays
 * while a memory of a kept source is about it. The vectors of the session's memories are an index of it: a host that
 * keeps them per owner drops the owner's space (`VectorSpaces.drop`), and the next request embeds what stands again.
 *
 * @public
 */
export const eraseSources = Effect.fn("knowledge.erase_sources")(function* (session: SessionId, sources: ReadonlyArray<SourceId>) {
  const sessions = yield* Sessions
  const none: ErasedSources = { sources: [], records: 0 }
  // A session the store does not hold holds none of the sources: there is nothing to erase.
  const present = yield* sessions.read(session).pipe(Effect.as(true), Effect.catchIf(isMissing, () => Effect.succeed(false)))
  if (!present) return none
  return yield* whenFree(Effect.uninterruptible(sessions.turn(session, (open) => Effect.gen(function* () {
    const events = yield* open.journal
    // The sources that stand: one a tombstone already erases is the earlier erasure's, which this one finishes.
    const knowledge = knowledgeOf(events)
    const known = new Set(knowledge.sources.map((one) => one.source.id))
    const asked = sources.filter((id, at) => known.has(id) && sources.indexOf(id) === at)
    const lineages = yield* lineagesOf(sessions, session, events)
    // A turn is erased whatever source it was kept under (ADR 0048): every source that is, or copies, an erased turn.
    const turns: Erasures = { generation: 1, turns: tombstoneOf(events, asked, lineages).turns, unplaced: false }
    const same = knowledge.sources
      .map((one) => one.source)
      .filter((one) => !asked.includes(one.id) && one.from !== undefined && tombstoned(turns, one.from.turn, lineages(one.from.session)))
      .map((one) => one.id)
    const held = [...asked, ...same]
    // The tombstone comes first, and decides: every fold leaves out what it erases from then on, and a redaction that
    // fails after it exposes nothing; the next erasure, or `finishErasures`, carries it out.
    if (held.length > 0) yield* open.append(stored(knowledgeTombstoneEvent, tombstoneOf(events, held, lineages)))
    const records = yield* redactFresh(session, open.journal, (now) => Effect.succeed(unfinishedChanges(now)))
    const done: ErasedSources = { sources: held, records }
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
