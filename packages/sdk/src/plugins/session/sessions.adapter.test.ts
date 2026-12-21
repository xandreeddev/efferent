import { describe, expect, test } from "bun:test"
import { Array as Arr, Cause, Clock, Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Order, Ref, Result, Schedule, Scheduler, Schema, Scope, Stream, Tracer } from "effect"
import { TestClock } from "effect/testing"
import { Core, dataOf, JOURNAL_FORMAT, kernel, listenerFailedEvent, liveEvent, NotAdmitted, Owner, Seq, SessionId, SessionRefused, Sessions, JournalStorage, JournalStorageError, stopOf, stored, storedEvent, turnEnded, turnEndedEvent, turnStarted, turnStartedEvent, TurnNumber } from "@xandreed/core"
import type { Admit, OpenSession, StoredDraft, TurnOutcome } from "@xandreed/core"
import { inProcessJournal } from "../journal-in-process/journal.adapter.js"
import { sessions } from "./sessions.adapter.js"
import { turnsOf } from "../../contracts/turn/turns.entity.functions.js"
import type { SessionsOptions } from "./sessions.adapter.js"

const owner = Owner.make("learner")
const STARTED = "core.session.turn.started"
const ENDED = "core.session.turn.ended"
const noted = storedEvent("notes", "noted", { tags: ["trace"], data: Schema.Struct({}), skippable: true })

/** What a storage double does with one append: let it through, refuse it, or die. */
type Fault = (event: StoredDraft) => Option.Option<Effect.Effect<never, JournalStorageError>>
const through: Fault = () => Option.none()
/** Fail the appends of `name` with a storage error of `reason`. */
const failing = (name: string, reason: JournalStorageError["reason"]): Fault => (event) =>
  event.name === name ? Option.some(Effect.fail(new JournalStorageError({ reason, message: `the store was told to refuse ${name}` }))) : Option.none()
const dying = (name: string): Fault => (event) => event.name === name ? Option.some(Effect.die("the store broke")) : Option.none()

/** What a storage double does before an append goes through: nothing, or suspend for a while. */
type Pause = (event: StoredDraft) => Effect.Effect<void>
const atOnce: Pause = () => Effect.void

/**
 * What a storage double does once an append went through, as a remote store
 * may: nothing, or keep the caller waiting, or report a failure, the event
 * stored all the same.
 */
type After = (event: StoredDraft) => Effect.Effect<void, JournalStorageError>
const acknowledged: After = () => Effect.void

/** What another writer stores just before an append, at the place it was to take: nothing, or a record of its own. */
type Before = (id: SessionId, place: Seq, turn: TurnNumber, event: StoredDraft) => Effect.Effect<void, JournalStorageError>
const alone: Before = () => Effect.void

/**
 * The stock storage behind a double whose appends can be told to fail or
 * to suspend before they go through, and as many session plugins over that
 * one store as asked for, each with `options`, or with its own of `each`.
 */
const over = (count: number, options: SessionsOptions = {}, each: ReadonlyArray<SessionsOptions> = []) => Effect.gen(function* () {
  const below = yield* Layer.build(Layer.provideMerge(inProcessJournal(), kernel()))
  const real = Context.get(below, JournalStorage)
  const fault = yield* Ref.make<Fault>(through)
  const pause = yield* Ref.make<Pause>(atOnce)
  const after = yield* Ref.make<After>(acknowledged)
  const before = yield* Ref.make<Before>(alone)
  /** What a storage double does once a read has the journal, before it hands it back: nothing, or keep its reader waiting. */
  const reading = yield* Ref.make<Effect.Effect<void>>(Effect.void)
  const storage = JournalStorage.of({
    ...real,
    read: (id, from, readOptions) => Effect.flatMap(real.read(id, from, readOptions), (journal) => Effect.as(Effect.flatten(Ref.get(reading)), journal)),
    append: (id, expectedSeq, turn, event, options) => Effect.flatMap(Ref.get(fault), (decide) => Option.getOrElse(decide(event), () =>
      Effect.andThen(Effect.flatMap(Ref.get(pause), (wait) => wait(event)), Effect.andThen(Effect.flatMap(Ref.get(before), (other) => other(id, expectedSeq, turn, event)), real.append(id, expectedSeq, turn, event, options))).pipe(
        Effect.tap(() => Effect.flatMap(Ref.get(after), (then) => then(event)))))),
  })
  /** Another writer takes the place of the next `times` appends of `name` with a record of its own, of the turn the append names. */
  const taken = (name: string, times: number, record: (turn: TurnNumber) => StoredDraft) => Effect.flatMap(Ref.make(times), (left) => Ref.set(before, (id, place, turn, event) =>
    event.name !== name ? Effect.void : Effect.flatMap(Ref.getAndUpdate(left, (count) => count - 1), (count) => count > 0 ? Effect.asVoid(real.append(id, place, turn, record(turn))) : Effect.void)))
  const parts = Layer.merge(Layer.succeed(Core, Context.get(below, Core)), Layer.succeed(JournalStorage, storage))
  const plugins = yield* Effect.forEach(Array.from({ length: count }), (_, index) =>
    Effect.map(Layer.build(Layer.provide(sessions(each[index] ?? options), parts)), (built) => Context.get(built, Sessions)), { concurrency: 1 })
  const names = (id: Parameters<typeof real.read>[0]) => Effect.map(real.read(id), (journal) => journal.events.map((event): string => event.name))
  return { plugins, core: Context.get(below, Core), storage: real, fault: (next: Fault) => Ref.set(fault, next), pause: (next: Pause) => Ref.set(pause, next), after: (next: After) => Ref.set(after, next), before: (next: Before) => Ref.set(before, next), reading: (next: Effect.Effect<void>) => Ref.set(reading, next), taken, names }
})

/** Every test gives itself five seconds: code that waits on what never comes fails here and does not hang the run. */
const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect).pipe(Effect.timeout("5 seconds")))

/** The message of the defect an exit died with, or how it ended otherwise. */
const defectOf = (exit: Exit.Exit<unknown, unknown>): string => Exit.isSuccess(exit) ? "Success" : Result.match(Cause.findDefect(exit.cause), {
  onSuccess: (defect) => defect instanceof Error ? defect.message : String(defect),
  onFailure: () => Cause.hasInterruptsOnly(exit.cause) ? "Interrupted" : "Failed",
})

/**
 * A session's stored events as the stream hands them over, read from now. `settled` runs a probe turn and waits for
 * its end on the stream, so whatever was stored before was handed over by then (or never will be), and gives what was
 * heard and what the journal holds past `from`, each as its place and name: the two are equal when every stored event
 * was handed over once, in the journal's order, and nothing else was.
 */
const streamOf = (core: Context.Service.Shape<typeof Core>, turns: Context.Service.Shape<typeof Sessions>, id: SessionId, from = 0) => Effect.gen(function* () {
  const heard = yield* Ref.make<ReadonlyArray<string>>([])
  const awaited = yield* Ref.make(0)
  const probed = yield* Deferred.make<void>()
  yield* Effect.forkScoped(Stream.runForEach(Stream.filter(core.events, (event) => event._tag === "Stored" && event.session === id), (event) => Effect.andThen(
    Ref.update(heard, (all) => [...all, `${event._tag === "Stored" ? event.seq : "?"} ${event.name}`]),
    Effect.flatMap(Ref.get(awaited), (turn) => event._tag === "Stored" && event.name === ENDED && event.turn === turn ? Deferred.succeed(probed, undefined) : Effect.void),
  )), { startImmediately: true })
  return Effect.gen(function* () {
    yield* Ref.set(awaited, (yield* turns.read(id)).events.filter((event) => event.name === STARTED).length + 1)
    const probe = yield* Effect.exit(turns.turn(id, () => Effect.void))
    if (probe._tag === "Success") yield* Effect.timeoutOption(Deferred.await(probed), "2 seconds")
    const journal = (yield* turns.read(id)).events.filter((event) => event.seq > from).map((event): string => `${event.seq} ${event.name}`)
    return { heard: yield* Ref.get(heard), journal, probe: probe._tag }
  })
})

/**
 * A recovery, asked again while the session is busy, every 5 milliseconds for half a second at most: an end a caller
 * cut short left in line frees the session once it is handed over, not when its caller was cut.
 */
const recoverOnceFree = (turns: Context.Service.Shape<typeof Sessions>, id: SessionId) =>
  Effect.retry(turns.recover(id), { while: (error) => error._tag === "SessionRefused" && error.reason === "SessionBusy", times: 100, schedule: Schedule.spaced("5 millis") })

/** How turn `turn` of the session ended, as its journal says: "cancelled", "ended" (any other outcome), or "open". */
const endOf = (turns: Context.Service.Shape<typeof Sessions>, id: SessionId, turn: number) => Effect.map(turns.read(id), (journal) => Option.match(
  Arr.findFirst(journal.events, (event) => event.name === ENDED && event.turn === turn),
  {
    onNone: () => "open",
    onSome: (event) => Option.match(dataOf(turnEndedEvent, event), {
      onNone: () => "unreadable",
      onSome: (data) => data.outcome._tag === "Interrupted" && data.outcome.cancelled === true ? "cancelled" : "ended",
    }),
  },
))

describe("the writes of one open turn", () => {
  test("are stored one after another: two appends made at once both succeed, in the order they were made", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], pause, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      // Every append suspends before it goes through, so the second is made while the first is under way.
      yield* pause(() => Effect.sleep("1 millis"))
      const seqs = yield* turns.turn(id, (session) => Effect.all([session.append(stored(noted, {})), session.append(stored(noted, {}))], { concurrency: "unbounded" }).pipe(
        Effect.map((all) => all.map((event): number => event.seq))))
      const next = yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn)))
      return { seqs, next, names: yield* names(id) }
    }))
    expect(result.seqs).toEqual([2, 3])
    expect(result.names).toEqual([STARTED, noted.name, noted.name, ENDED, STARTED, ENDED])
    expect(result.next).toBe(2)
  })

  test("an append the body forked and left under way is stored before the turn's end, and the next turn opens", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], pause, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const entered = yield* Deferred.make<void>()
      // The noted append says it is under way, then suspends; so does the end's.
      yield* pause((event) => Effect.andThen(event.name === noted.name ? Deferred.succeed(entered, undefined) : Effect.void, Effect.sleep("1 millis")))
      // The body forks the append and returns as soon as it is under way, without waiting for it.
      yield* turns.turn(id, (session) => Effect.andThen(Effect.forkDetach(session.append(stored(noted, {}))), Deferred.await(entered)))
      yield* pause(atOnce)
      const next = yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn)))
      return { next, names: yield* names(id) }
    }))
    expect(result.names).toEqual([STARTED, noted.name, ENDED, STARTED, ENDED])
    expect(result.next).toBe(2)
  })
})

describe("the end of a turn", () => {
  /*
   * A background listener hears of the end on its own fiber, once the end was
   * handed over. Under the default scheduler the publisher frees the session
   * before that fiber runs, whatever the order of its steps; a scheduler that
   * makes every fiber yield after a few operations lets the listener run at
   * any point after the hand-over, so the session must be free by then.
   */
  const budgets = Array.from({ length: 61 }, (_, index) => index + 4)

  test("finds the session free for a background listener of core.session.turn.ended that opens the next turn in its handler, wherever the publisher is preempted", async () => {
    const results = await run(Effect.forEach(budgets, (budget) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const next = yield* Deferred.make<number, unknown>()
      // A background listener: it hears of the end after the end was handed over, and opens the next turn at once.
      yield* core.on(turnEndedEvent, (ended) => ended.data.turn === 1
        ? Effect.exit(turns.turn(id, (session) => Effect.succeed(Number(session.turn)))).pipe(Effect.flatMap((exit) => Deferred.done(next, exit)))
        : Effect.void, { name: "follower" })
      yield* turns.turn(id, () => Effect.void)
      return yield* Effect.match(Deferred.await(next), { onSuccess: (turn) => ({ budget, turn }), onFailure: (failure) => ({ budget, failure }) })
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }))
    expect(results).toEqual(budgets.map((budget) => ({ budget, turn: 2 })))
  })

  test("stored by recover finds the session free for such a listener too, wherever the publisher is preempted", async () => {
    const results = await run(Effect.forEach(budgets, (budget) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], core, storage } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      // A writer that is gone left turn 1 open.
      yield* storage.append(id, Seq.make(0), TurnNumber.make(1), turnStarted(TurnNumber.make(1)))
      const next = yield* Deferred.make<number, unknown>()
      yield* core.on(turnEndedEvent, (ended) => ended.data.turn === 1
        ? Effect.exit(turns.turn(id, (session) => Effect.succeed(Number(session.turn)))).pipe(Effect.flatMap((exit) => Deferred.done(next, exit)))
        : Effect.void, { name: "follower" })
      yield* turns.recover(id)
      return yield* Effect.match(Deferred.await(next), { onSuccess: (turn) => ({ budget, turn }), onFailure: (failure) => ({ budget, failure }) })
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }))
    expect(results).toEqual(budgets.map((budget) => ({ budget, turn: 2 })))
  })

  test("leaves the next turn, opened by such a listener, the plugin's own to cancel, wherever the publisher is preempted: the end's late release frees no later claim", async () => {
    const results = await run(Effect.forEach(budgets, (budget) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const opened = yield* Deferred.make<void>()
      const closed = yield* Deferred.make<Option.Option<unknown>, unknown>()
      const ends = yield* Ref.make(0)
      yield* core.on(turnEndedEvent, (ended) => ended.data.turn === 2 ? Ref.update(ends, (count) => count + 1) : Effect.void, { name: "ends", wait: true })
      // A background listener opens turn 2 on hearing turn 1's end, and waits in it for a cancel (under `open`, whose
      // caller a cancel does not interrupt).
      yield* core.on(turnEndedEvent, (ended) => ended.data.turn === 1
        ? Effect.exit(Effect.scoped(Effect.flatMap(turns.open(id), (session) => Effect.andThen(Deferred.succeed(opened, undefined), Effect.timeoutOption(session.closed, "1 second"))))).pipe(Effect.flatMap((exit) => Deferred.done(closed, exit)))
        : Effect.void, { name: "follower" })
      yield* turns.turn(id, () => Effect.void)
      yield* Deferred.await(opened)
      const cancelled = yield* turns.cancel(id, TurnNumber.make(2))
      const outcome = yield* Deferred.await(closed)
      return { budget, cancelled, outcome, ends: yield* Ref.get(ends) }
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }))
    expect(results).toEqual(budgets.map((budget) => ({ budget, cancelled: true, outcome: Option.some("cancelled"), ends: 1 })))
  })
})

describe("a turn whose end cannot be stored", () => {
  test("stays open, as the journal says it is: the caller gets the failure, no second start is written, and the session still reads", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], fault, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      yield* fault(failing(ENDED, "Unavailable"))
      const failed = yield* Effect.flip(turns.turn(id, () => Effect.succeed("done")))
      yield* fault(through)
      const next = yield* Effect.flip(turns.turn(id, () => Effect.succeed("again")))
      return { failed, next, names: yield* names(id), read: (yield* turns.read(id)).events.length }
    }))
    expect(result.failed).toMatchObject({ _tag: "JournalStorageError", reason: "Unavailable" })
    // The journal holds a turn that started and never ended: the session is busy, and nothing was written over it.
    expect(result.next).toMatchObject({ _tag: "SessionRefused", reason: "SessionBusy" })
    expect(result.names).toEqual([STARTED])
    expect(result.read).toBe(1)
  })
})

describe("an append whose store did not report success", () => {
  test("interrupted while its store, which has committed, still keeps it waiting: the interrupt waits for the store's answer, the record is announced, the turn's end stored after it, and the next turn opens", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core, after, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const committed = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<void>()
      // The noted record is stored, and then the store keeps its caller waiting, as a remote store may before it answers.
      yield* after((event) => event.name === noted.name ? Effect.andThen(Deferred.succeed(committed, undefined), Deferred.await(answer)) : Effect.void)
      const settled = yield* streamOf(core, turns, id)
      const running = yield* Effect.forkChild(turns.turn(id, (session) => session.append(stored(noted, {}))))
      yield* Deferred.await(committed)
      const stopping = yield* Effect.forkChild(Fiber.interrupt(running), { startImmediately: true })
      // The store answers: the interrupt, which waited for it, takes effect once the record is in line to be announced.
      yield* Deferred.succeed(answer, undefined)
      yield* Fiber.join(stopping)
      return yield* settled
    }))
    expect(result.journal).toEqual([`1 ${STARTED}`, `2 ${noted.name}`, `3 ${ENDED}`, `4 ${STARTED}`, `5 ${ENDED}`])
    expect(result.heard).toEqual(result.journal)
    expect(result.probe).toBe("Success")
  })

  test("refused by a store that committed it and then reported a failure: the turn's end is stored after it, and the next turn opens", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], after, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      // The noted record is stored, and then the store says it could not store it: an uncertain acknowledgement.
      yield* after((event) => event.name === noted.name ? Effect.fail(new JournalStorageError({ reason: "Unavailable", message: "the answer was lost" })) : Effect.void)
      const refused = yield* turns.turn(id, (session) => Effect.flip(session.append(stored(noted, {}))))
      yield* after(acknowledged)
      const next = yield* Effect.exit(turns.turn(id, (session) => Effect.succeed(Number(session.turn))))
      return { refused, next, names: yield* names(id) }
    }))
    expect(result.refused).toMatchObject({ _tag: "JournalStorageError", reason: "Unavailable" })
    expect(result.next).toMatchObject({ _tag: "Success", value: 2 })
    expect(result.names).toEqual([STARTED, noted.name, ENDED, STARTED, ENDED])
  })
})

describe("an append of a record named under core.", () => {
  test("is refused with ReservedName, whatever the record, and nothing is stored or announced", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const heard = yield* Ref.make<ReadonlyArray<string>>([])
      yield* Effect.forEach([turnStartedEvent, turnEndedEvent], (definition) => core.on(definition, (event) => Ref.update(heard, (all) => [...all, event.name]), { name: "watch", wait: true }), { concurrency: 1, discard: true })
      const drafts = [
        turnEnded(TurnNumber.make(1), { _tag: "Completed" }),
        turnStarted(TurnNumber.make(2)),
      ]
      const refusals = yield* turns.turn(id, (session) => Effect.forEach(drafts, (draft) => Effect.flip(session.append(draft)), { concurrency: 1 }))
      const next = yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn)))
      return { refusals: refusals.map((refusal) => refusal._tag === "SessionRefused" ? refusal.reason : refusal._tag), next, names: yield* names(id), heard: yield* Ref.get(heard) }
    }))
    expect(result.refusals).toEqual(["ReservedName", "ReservedName"])
    expect(result.names).toEqual([STARTED, ENDED, STARTED, ENDED])
    expect(result.heard).toEqual([STARTED, ENDED, STARTED, ENDED])
    expect(result.next).toBe(2)
  })
})

describe("a turn interrupted while it opens", () => {
  test("has its start announced before its end, though its body never ran", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core, pause, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const heard = yield* Ref.make<ReadonlyArray<string>>([])
      const ended = yield* Deferred.make<void>()
      yield* core.on(turnStartedEvent, (event) => Ref.update(heard, (all) => [...all, event.name]), { name: "watch", wait: true })
      yield* core.on(turnEndedEvent, (event) => Effect.andThen(Ref.update(heard, (all) => [...all, event.name]), Deferred.succeed(ended, undefined)), { name: "watch", wait: true })
      const entered = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      // The start's store holds the turn in its opening, which no interrupt cuts: the interrupt is delivered as the body would begin.
      yield* pause((event) => event.name === STARTED ? Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(go)) : Effect.void)
      const ran = yield* Ref.make(false)
      const running = yield* Effect.forkChild(turns.turn(id, () => Ref.set(ran, true)))
      yield* Deferred.await(entered)
      const stopping = yield* Effect.forkChild(Fiber.interrupt(running), { startImmediately: true })
      yield* Deferred.succeed(go, undefined)
      yield* Fiber.join(stopping)
      yield* Effect.timeoutOption(Deferred.await(ended), "1 second")
      return { ran: yield* Ref.get(ran), heard: yield* Ref.get(heard), names: yield* names(id) }
    }))
    expect(result.ran).toBe(false)
    expect(result.names).toEqual([STARTED, ENDED])
    expect(result.heard).toEqual([STARTED, ENDED])
  })
})

describe("a turn interrupted while it opens, whose start a waiting listener never lets go", () => {
  test("still has its end handed to the stream: the start's wait is cut after closeWait, and the end's publish runs", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core, pause, names } = yield* over(1, { closeWait: "50 millis" })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      // The listener holds the start for as long as it is let: only the late announcement reaches it, the body never running.
      yield* core.on(turnStartedEvent, () => Effect.never, { name: "stuck", wait: true })
      const handed = yield* Effect.forkScoped(Stream.runHead(Stream.filter(core.events, (event) => event.name === ENDED)), { startImmediately: true })
      const entered = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      yield* pause((event) => event.name === STARTED ? Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(go)) : Effect.void)
      const running = yield* Effect.forkChild(turns.turn(id, () => Effect.void))
      yield* Deferred.await(entered)
      const stopping = yield* Effect.forkChild(Fiber.interrupt(running), { startImmediately: true })
      yield* Deferred.succeed(go, undefined)
      yield* Fiber.join(stopping)
      const ended = yield* Effect.timeoutOption(Fiber.join(handed), "1 second")
      return { names: yield* names(id), ended: Option.isSome(Option.flatten(ended)) }
    }))
    expect(result).toEqual({ names: [STARTED, ENDED], ended: true })
  })
})

describe("the listeners the end of a turn waits for", () => {
  test("all hear it: one that fails holds back none after it, and is reported", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const heard = yield* Deferred.make<number>()
      const reported = yield* Deferred.make<unknown>()
      yield* core.on(listenerFailedEvent, (event) => Deferred.succeed(reported, event.data), { name: "reports" })
      yield* core.on(turnEndedEvent, () => Effect.fail(new JournalStorageError({ reason: "Unavailable", message: "the first listener failed" })), { name: "first", wait: true })
      yield* core.on(turnEndedEvent, (event) => Deferred.succeed(heard, Number(event.data.turn)), { name: "second", wait: true })
      const value = yield* turns.turn(id, () => Effect.succeed("done"))
      return {
        value,
        heard: yield* Effect.timeoutOption(Deferred.await(heard), "1 second"),
        reported: yield* Effect.timeoutOption(Deferred.await(reported), "1 second"),
      }
    }))
    expect(result.value).toBe("done")
    expect(result.heard).toEqual(Option.some(1))
    expect(result.reported).toEqual(Option.some({ listener: "first", event: ENDED, reason: "JournalStorageError: the first listener failed" }))
  })
})

describe("a turn that cannot open", () => {
  test("because another writer opened a turn at the place of its start is refused as busy, not as a storage failure, and holds nothing", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], taken, storage, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      yield* taken(STARTED, 1, (turn) => turnStarted(turn))
      const refused = yield* Effect.flip(turns.turn(id, () => Effect.void))
      // The other writer's turn closes; the next turn opens after it.
      yield* storage.append(id, Seq.make(1), TurnNumber.make(1), turnEnded(TurnNumber.make(1), { _tag: "Completed" }))
      return { refused, turn: yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn))), names: yield* names(id) }
    }))
    expect(result.refused).toMatchObject({ _tag: "SessionRefused", reason: "SessionBusy" })
    expect(result.turn).toBe(2)
    expect(result.names).toEqual([STARTED, ENDED, STARTED, ENDED])
  })

  test("because the store broke under it, with a failure or a defect, leaves the session free for the next turn", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], fault, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      yield* fault(failing(STARTED, "Unavailable"))
      const failed = yield* Effect.flip(turns.turn(id, () => Effect.void))
      yield* fault(dying(STARTED))
      const died = yield* Effect.exit(turns.turn(id, () => Effect.void))
      yield* fault(through)
      return { failed, died: died._tag, turn: yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn))), names: yield* names(id) }
    }))
    expect(result.failed).toMatchObject({ _tag: "JournalStorageError", reason: "Unavailable" })
    expect(result.died).toBe("Failure")
    // Neither left the session held: the next turn is the first the journal holds.
    expect(result.turn).toBe(1)
    expect(result.names).toEqual([STARTED, ENDED])
  })
})

describe("a place another writer's note took (ADR 0040)", () => {
  /** Another writer's note. */
  const note = () => stored(noted, {})
  /** A note of the test's own, which another writer's keeps taking the place of. */
  const mine = storedEvent("notes", "mine", { tags: ["trace"], data: Schema.Struct({}), skippable: true })

  test("has a write of the turn stored after it, eight tries at most; the place taken every time is Contended and fails the turn", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], taken, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const kept = yield* turns.turn(id, (session) => Effect.andThen(taken(noted.name, 7, note), session.append(note())))
      const after = yield* names(id)
      const refused = yield* Effect.flip(turns.turn(id, (session) => Effect.andThen(taken(noted.name, 8, note), session.append(note()))))
      return { kept: Number(kept.seq), after, refused, journal: yield* turns.read(id) }
    }))
    expect(result.kept).toBe(9)
    expect(result.after).toEqual([STARTED, ...Array.from({ length: 8 }, () => noted.name), ENDED])
    expect(result.refused).toMatchObject({ _tag: "SessionRefused", reason: "Contended" })
    // Its eight tries each followed another writer's note; the turn closed as failed, after them.
    const second = result.journal.events.filter((event) => event.turn === 2)
    expect(second.map((event): string => event.name)).toEqual([STARTED, ...Array.from({ length: 8 }, () => noted.name), ENDED])
    expect(JSON.stringify(second.at(-1)?.data)).toContain("found its place taken by another writer 8 times")
  })

  test("has the claim of a turn on a free session made after it, under the number the session opens with", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], taken, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      yield* taken(STARTED, 2, note)
      const turn = yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn)))
      return { turn, names: yield* names(id), turns: (yield* turns.read(id)).events.map((event): number => event.turn) }
    }))
    expect(result.turn).toBe(1)
    expect(result.names).toEqual([noted.name, noted.name, STARTED, ENDED])
    expect(result.turns).toEqual([1, 1, 1, 1])
  })

  test("has the end of a turn stored after it, the turn completed", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], taken, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      yield* turns.turn(id, () => taken(ENDED, 2, note))
      return { names: yield* names(id), last: (yield* turns.read(id)).events.at(-1)?.data }
    }))
    expect(result.names).toEqual([STARTED, noted.name, noted.name, ENDED])
    expect(result.last).toEqual({ turn: 1, outcome: { _tag: "Completed" } })
  })

  test("taken however many times the end tries, has the end stored after them all: the body is stored, so the end never gives up, and the turn closes", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], taken, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const value = yield* turns.turn(id, (session) => Effect.andThen(session.append(stored(noted, {})), Effect.as(taken(ENDED, 40, note), "done")))
      return { value, names: yield* names(id), last: (yield* turns.read(id)).events.at(-1)?.data, next: yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn))) }
    }))
    expect(result.value).toBe("done")
    expect(result.names.slice(0, 43)).toEqual([STARTED, noted.name, ...Array.from({ length: 40 }, () => noted.name), ENDED])
    expect(result.last).toEqual({ turn: 1, outcome: { _tag: "Completed" } })
    expect(result.next).toBe(2)
  })

  test("refused as taken by a store whose journal holds nothing past the place, is the store's failure: the end does not try again, and the turn stays open", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], fault, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      // A conflict no writer made: the store refuses every end as taken and stores nothing.
      yield* fault(failing(ENDED, "SeqConflict"))
      const refused = yield* Effect.flip(turns.turn(id, (session) => session.append(stored(noted, {}))))
      const open = yield* names(id)
      yield* fault(through)
      const closed = yield* turns.recover(id)
      return { refused, open, closed }
    }))
    expect(result.refused).toMatchObject({ _tag: "JournalStorageError", reason: "SeqConflict" })
    expect(result.open).toEqual([STARTED, noted.name])
    expect(result.closed).toEqual(Option.some(TurnNumber.make(1)))
  })

  test("has a recovery's end stored after it, the turn closed as abandoned", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], taken, storage, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      yield* storage.append(id, Seq.make(0), TurnNumber.make(1), turnStarted(TurnNumber.make(1)))
      yield* taken(ENDED, 1, note)
      const closed = yield* turns.recover(id)
      return { closed, names: yield* names(id), last: (yield* turns.read(id)).events.at(-1)?.data }
    }))
    expect(result.closed).toEqual(Option.some(TurnNumber.make(1)))
    expect(result.names).toEqual([STARTED, noted.name, ENDED])
    expect(result.last).toEqual({ turn: 1, outcome: { _tag: "Abandoned" } })
  })

  test("has a note decided again each time, and refused as Contended after eight decisions, storing nothing of its own", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], storage } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const decisions = yield* Ref.make(0)
      const refused = yield* Effect.flip(turns.note(id, (events) => Effect.andThen(
        Effect.andThen(Ref.update(decisions, (count) => count + 1), storage.append(id, Seq.make(events.length), TurnNumber.make(1), note())),
        Effect.succeed({ draft: Option.some(stored(mine, {})), result: events.length }),
      )))
      return { refused, decisions: yield* Ref.get(decisions), names: (yield* turns.read(id)).events.map((event): string => event.name) }
    }))
    expect(result.refused).toMatchObject({ _tag: "SessionRefused", reason: "Contended" })
    expect(result.decisions).toBe(8)
    expect(result.names).toEqual(Array.from({ length: 8 }, () => noted.name))
  })
})

describe("two session plugins over one store", () => {
  test("take turns on one session: each begins from what the journal holds, however often the other ran", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [first, second] } = yield* over(2)
      if (first === undefined || second === undefined) return yield* Effect.die("no session plugins")
      const id = yield* first.create({ owner })
      const turn = (turns: typeof first) => turns.turn(id, (session) => Effect.as(session.append(stored(noted, {})), Number(session.turn)))
      const numbers = [yield* turn(first), yield* turn(second), yield* turn(first), yield* turn(first), yield* turn(second)]
      return { numbers, seqs: (yield* second.read(id)).events.map((event): number => event.seq) }
    }))
    expect(result.numbers).toEqual([1, 2, 3, 4, 5])
    expect(result.seqs).toEqual(Array.from({ length: 15 }, (_, index) => index + 1))
  })

  test("one refuses a turn while the other's is open, and takes the next when it has closed", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [first, second] } = yield* over(2)
      if (first === undefined || second === undefined) return yield* Effect.die("no session plugins")
      const id = yield* first.create({ owner })
      const open = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      const running = yield* Effect.forkScoped(first.turn(id, () => Effect.andThen(Deferred.succeed(open, undefined), Deferred.await(go))))
      yield* Deferred.await(open)
      const refused = yield* Effect.flip(second.turn(id, () => Effect.void))
      yield* Deferred.succeed(go, undefined)
      yield* Fiber.join(running)
      return { refused, next: yield* second.turn(id, (session) => Effect.succeed(Number(session.turn))) }
    }))
    expect(result.refused).toMatchObject({ _tag: "SessionRefused", reason: "SessionBusy" })
    expect(result.next).toBe(2)
  })
})

describe("a turn whose writer is taken for gone", () => {
  /** The outcomes of the turns a journal holds, in order. */
  const outcomes = (events: ReadonlyArray<{ readonly name: string; readonly data: unknown }>) =>
    events.flatMap((event) => event.name === ENDED ? [(event.data as { readonly outcome: { readonly _tag: string } }).outcome._tag] : [])

  test("is closed by another plugin's recover: the writer's next append is refused, its close stores no second end, and the next turn opens", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [writer, host], names, storage } = yield* over(2)
      if (writer === undefined || host === undefined) return yield* Effect.die("no session plugins")
      const id = yield* writer.create({ owner })
      const recovered = yield* writer.turn(id, (session) => Effect.gen(function* () {
        yield* session.append(stored(noted, {}))
        const closed = yield* host.recover(id)
        const late = yield* Effect.flip(session.append(stored(noted, {})))
        return { closed, late }
      }))
      const after = yield* names(id)
      return { ...recovered, after, outcomes: outcomes((yield* storage.read(id)).events), next: yield* host.turn(id, (session) => Effect.succeed(Number(session.turn))) }
    }))
    expect(result.closed).toEqual(Option.some(TurnNumber.make(1)))
    expect(result.late).toMatchObject({ _tag: "SessionRefused", reason: "NoOpenTurn", stop: "recovered" })
    expect(result.late.message).toMatch(/^turn 1 of session .+ was closed as abandoned by a recovery while it was held$/)
    expect(result.after).toEqual([STARTED, "plugin.notes.noted", ENDED])
    expect(result.outcomes).toEqual(["Abandoned"])
    expect(result.next).toBe(2)
  })

  test("and writes nothing more before it closes: its close finds the other's end in the journal, and stores none of its own", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [writer, host], names, storage } = yield* over(2)
      if (writer === undefined || host === undefined) return yield* Effect.die("no session plugins")
      const id = yield* writer.create({ owner })
      const value = yield* writer.turn(id, () => Effect.as(host.recover(id), "the body's value"))
      return { value, after: yield* names(id), outcomes: outcomes((yield* storage.read(id)).events), next: yield* writer.turn(id, (session) => Effect.succeed(Number(session.turn))) }
    }))
    expect(result).toEqual({ value: "the body's value", after: [STARTED, ENDED], outcomes: ["Abandoned"], next: 2 })
  })

  test("is not recovered by the plugin that holds it, nor a free session by anyone: nothing is stored", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const held = yield* turns.turn(id, () => Effect.flip(turns.recover(id)))
      const free = yield* turns.recover(id)
      return { held: [held._tag, held.message], free, after: yield* names(id) }
    }))
    expect(result.held[0]).toBe("SessionRefused")
    expect(result.held[1]).toMatch(/^session .+ is busy: a turn is open, or its end is being announced$/)
    expect(result.free).toEqual(Option.none())
    expect(result.after).toEqual([STARTED, ENDED])
  })
})

/**
 * A clock the test moves: its time, wall and monotonic alike, goes on only by `advance`, and a sleep ends once the
 * time passes its end. `asleep` waits for the first sleep, so a test advances once the plugin is waiting.
 */
const steppedClock = Effect.gen(function* () {
  let now = 0
  const sleepers = new Set<{ readonly until: number; readonly wake: Deferred.Deferred<void> }>()
  const slept = yield* Deferred.make<void>()
  const sleep = (duration: Duration.Duration): Effect.Effect<void> => Effect.suspend(() => {
    const millis = Duration.toMillis(duration)
    if (millis <= 0) return Effect.yieldNow
    return Effect.flatMap(Deferred.make<void>(), (wake) => {
      const entry = { until: now + millis, wake }
      return Effect.andThen(Effect.andThen(Effect.sync(() => sleepers.add(entry)), Deferred.succeed(slept, undefined)), Deferred.await(wake)).pipe(
        Effect.ensuring(Effect.sync(() => sleepers.delete(entry))),
      )
    })
  })
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
    sleep,
  }
  const advance = (millis: number) => Effect.flatMap(Effect.sync(() => {
    now += millis
    return Array.from(sleepers).filter((entry) => entry.until <= now)
  }), (due) => Effect.forEach(due, (entry) => Deferred.succeed(entry.wake, undefined), { concurrency: 1, discard: true }))
  return { clock, advance, asleep: Deferred.await(slept) }
})

/** A clock whose wall time jumps an hour on every read, while its monotonic time and its sleeps are the real ones. */
const jumpingWallClock = Effect.map(Clock.clockWith(Effect.succeed), (real): Clock.Clock => {
  let jumps = 0
  const wall = () => real.currentTimeMillisUnsafe() + 3_600_000 * ++jumps
  return {
    ...real,
    currentTimeMillisUnsafe: wall,
    currentTimeMillis: Effect.sync(wall),
    currentTimeNanosUnsafe: () => BigInt(wall()) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(wall()) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: real.monotonicTimeNanos,
    sleep: (duration) => real.sleep(duration),
  }
})

describe("the close of a turn whose listeners hold a record and its end", () => {
  test("waits for a record its listener still hears before the end is heard, whatever the wall clock does: the listener lets go once the end is stored", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core, after } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const scope = yield* Effect.scope
      const order = yield* Ref.make<ReadonlyArray<string>>([])
      const holding = yield* Deferred.make<void>()
      const endStored = yield* Deferred.make<void>()
      const endHeard = yield* Deferred.make<void>()
      yield* after((event) => event.name === ENDED ? Deferred.succeed(endStored, undefined) : Effect.void)
      // The record's listener holds it once the turn's end is stored, for as long as the end could take to be heard if
      // it did not wait, and says whether it was: the end must wait for it.
      yield* core.on(noted, () => Effect.gen(function* () {
        yield* Deferred.succeed(holding, undefined)
        yield* Deferred.await(endStored)
        const overtaken = yield* Effect.timeoutOption(Deferred.await(endHeard), "200 millis")
        yield* Ref.update(order, (all) => [...all, Option.isSome(overtaken) ? "end heard while the record was held" : "record let go"])
      }), { name: "record holder", wait: true })
      yield* core.on(turnEndedEvent, () => Effect.andThen(Ref.update(order, (all) => [...all, "end heard"]), Deferred.succeed(endHeard, undefined)), { name: "end listener", wait: true })
      yield* Effect.scoped(Effect.gen(function* () {
        const session = yield* turns.open(id)
        yield* Effect.forkIn(session.append(stored(noted, {})), scope, { startImmediately: true })
        yield* Deferred.await(holding)
      }))
      return yield* Ref.get(order)
    }).pipe(Effect.provideServiceEffect(Clock.Clock, jumpingWallClock)))
    expect(result).toEqual(["record let go", "end heard"])
  })

  test("is bounded by one closeWait for the whole close, not one for each wait: once it ran out, the end is handed over and the session freed", async () => {
    const result = await run(Effect.gen(function* () {
      const { clock, advance, asleep } = yield* steppedClock
      return yield* Effect.gen(function* () {
        const { plugins: [turns], core } = yield* over(1, { closeWait: "1 second" })
        if (turns === undefined) return yield* Effect.die("no session plugin")
        const id = yield* turns.create({ owner })
        const scope = yield* Effect.scope
        const holding = yield* Deferred.make<void>()
        // Waiting listeners that never let go: one of a record of the body, still being announced when the turn closes, and one of the end.
        yield* core.on(noted, () => Effect.andThen(Deferred.succeed(holding, undefined), Effect.never), { name: "record holder", wait: true })
        yield* core.on(turnEndedEvent, () => Effect.never, { name: "end holder", wait: true })
        const handed = yield* Effect.forkScoped(Stream.runHead(Stream.filter(core.events, (event) => event.name === ENDED)), { startImmediately: true })
        yield* Effect.forkScoped(Effect.scoped(Effect.gen(function* () {
          const session = yield* turns.open(id)
          yield* Effect.forkIn(session.append(stored(noted, {})), scope, { startImmediately: true })
          yield* Deferred.await(holding)
        })), { startImmediately: true })
        yield* asleep                                               // the close waits for the record, within closeWait
        yield* advance(1_000)                                       // closeWait, once: a later wait of its own would hold the end
        const ended = yield* Fiber.join(handed)
        const free = yield* Effect.exit(turns.recover(id))
        return { ended: Option.isSome(ended), free: free._tag }
      }).pipe(Effect.provideService(Clock.Clock, clock))
    }))
    expect(result).toEqual({ ended: true, free: "Success" })
  })

  test("hands the end over however soon closeWait runs out, wherever the publisher is preempted: the end reaches the stream and the session is freed", async () => {
    const budgets = [3, 4, 5, 6, 8, 13, 21, 34]
    const results = await run(Effect.forEach(budgets, (budget) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1, { closeWait: "0 millis" })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      yield* core.on(turnEndedEvent, () => Effect.never, { name: "end holder", wait: true })
      const handed = yield* Effect.forkScoped(Stream.runHead(Stream.filter(core.events, (event) => event.name === ENDED)), { startImmediately: true })
      yield* turns.turn(id, () => Effect.void)
      const ended = yield* Effect.timeoutOption(Fiber.join(handed), "1 second")
      const free = yield* Effect.exit(turns.recover(id))
      return Option.isSome(Option.flatten(ended)) && free._tag === "Success" ? "handed over" : `lost under budget ${budget}`
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }).pipe(Effect.timeout("20 seconds")))
    expect(results.filter((one) => one !== "handed over")).toEqual([])
  })
})

describe("a cancelled turn (ADR 0041)", () => {
  const CANCELLED: TurnOutcome = { _tag: "Interrupted", cancelled: true }
  const ends = (core: Context.Service.Shape<typeof Core>) => Effect.flatMap(Ref.make<ReadonlyArray<unknown>>([]), (heard) => Effect.as(
    core.on(turnEndedEvent, (ended) => Ref.update(heard, (all) => [...all, ended.data]), { name: "ends", wait: true }),
    Ref.get(heard),
  ))

  test("held by another plugin over the store learns of it at its next write: closed completes then, the write is refused, and its close adopts the cancel's end", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [writer, host], names, storage } = yield* over(2)
      if (writer === undefined || host === undefined) return yield* Effect.die("no session plugins")
      const id = yield* writer.create({ owner })
      const inBody = yield* writer.turn(id, (session) => Effect.gen(function* () {
        yield* session.append(stored(noted, {}))
        const cancelled = yield* host.cancel(id, session.turn)
        const late = yield* Effect.flip(session.append(stored(noted, {})))
        const closed = yield* Effect.timeoutOption(session.closed, "1 second")
        return { cancelled, late, closed }
      }))
      const last = (yield* storage.read(id)).events.at(-1)?.data
      return { ...inBody, after: yield* names(id), last, next: yield* writer.turn(id, (session) => Effect.succeed(Number(session.turn))) }
    }))
    expect(result.cancelled).toBe(true)
    expect(result.late).toMatchObject({ _tag: "SessionRefused", reason: "NoOpenTurn" })
    expect(result.closed).toEqual(Option.some("cancelled"))
    expect(result.after).toEqual([STARTED, noted.name, ENDED])
    expect(result.last).toEqual({ turn: 1, outcome: CANCELLED })
    expect(result.next).toBe(2)
  })

  test("cancelled by the plugin that holds it, frees its session for the next turn, and its own close, later, stores, announces and frees nothing", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const heard = yield* ends(core)
      const id = yield* turns.create({ owner })
      const go = yield* Deferred.make<void>()
      const inside = yield* Deferred.make<void>()
      const first = yield* Effect.forkScoped(turns.turn(id, () => Effect.andThen(Deferred.succeed(inside, undefined), Deferred.await(go))), { startImmediately: true })
      yield* Deferred.await(inside)
      const cancelled = yield* turns.cancel(id, TurnNumber.make(1))
      // The next turn opens and stays open while the first one's body, interrupted by the cancel, ends and its scope closes.
      const second = yield* turns.open(id)
      yield* Deferred.succeed(go, undefined)
      const firstEnded = yield* Effect.flip(Fiber.join(first))
      const third = yield* Effect.flip(turns.turn(id, () => Effect.void))
      return { cancelled, first: firstEnded._tag === "SessionRefused" ? firstEnded.reason : firstEnded._tag, second: Number(second.turn), third: third._tag === "SessionRefused" ? third.reason : third._tag, heard: yield* heard, after: yield* names(id) }
    }))
    expect(result.cancelled).toBe(true)
    expect(result.first).toBe("NoOpenTurn")
    expect(result.second).toBe(2)
    expect(result.third).toBe("SessionBusy")
    expect(result.heard).toEqual([{ turn: 1, outcome: CANCELLED }])
    expect(result.after).toEqual([STARTED, ENDED, STARTED])
  })

  test("publishes nothing more once its own plugin cancelled it", async () => {
    const progress = liveEvent("notes", "progress", { data: Schema.Struct({}), tags: ["trace"] })
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns] } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      // Under `open`, whose caller a cancel does not interrupt (a body under `turn` is interrupted by it).
      return yield* Effect.scoped(Effect.flatMap(turns.open(id), (session) => Effect.andThen(turns.cancel(id, session.turn), Effect.flip(session.publish(progress, {})))))
    }))
    expect(result).toMatchObject({ _tag: "SessionRefused", reason: "NoOpenTurn" })
  })

  test("cancelled by a waiting listener of its start, saying so, never runs its body: the opener gets NoOpenTurn, the start and the end each heard once, in order", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const settled = yield* streamOf(core, turns, id)
      const asked = yield* Deferred.make<boolean>()
      const ran = yield* Ref.make(false)
      yield* core.on(turnStartedEvent, (started) => started.data.turn !== 1 ? Effect.void : Effect.flatMap(turns.cancel(id, started.data.turn, { fromListener: true }), (given) => Deferred.succeed(asked, given)), { name: "canceller", wait: true })
      const opened = yield* Effect.match(turns.turn(id, () => Ref.set(ran, true)), { onSuccess: () => "ran", onFailure: (error) => error._tag === "SessionRefused" ? error.reason : error._tag })
      return { opened, ran: yield* Ref.get(ran), cancelled: yield* Deferred.await(asked), ...(yield* settled) }
    }))
    expect(result).toMatchObject({ opened: "NoOpenTurn", ran: false, cancelled: true, probe: "Success" })
    expect(result.journal).toEqual([`1 ${STARTED}`, `2 ${ENDED}`, `3 ${STARTED}`, `4 ${ENDED}`])
    expect(result.heard).toEqual(result.journal)
  })

  test("cancelled by a caller cut short while a listener holds the end, leaves no session held: the next turn opens once the end is handed over", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1, { closeWait: "100 millis" })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const hearing = yield* Deferred.make<void>()
      // A waiting listener of the end that never lets it go: the end is handed over after `closeWait`.
      yield* core.on(turnEndedEvent, () => Effect.andThen(Deferred.succeed(hearing, undefined), Effect.never), { name: "holder", wait: true })
      const inside = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      const first = yield* Effect.forkScoped(turns.turn(id, () => Effect.andThen(Deferred.succeed(inside, undefined), Deferred.await(go))), { startImmediately: true })
      yield* Deferred.await(inside)
      const handedOver = yield* Effect.forkScoped(Stream.runHead(Stream.filter(core.events, (event) => event.name === ENDED)), { startImmediately: true })
      const cancelling = yield* Effect.forkScoped(turns.cancel(id, TurnNumber.make(1)), { startImmediately: true })
      yield* Deferred.await(hearing)
      yield* Fiber.interrupt(cancelling)
      yield* Fiber.join(handedOver)
      const next = yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn)))
      yield* Deferred.succeed(go, undefined)
      yield* Effect.exit(Fiber.join(first))                        // its body interrupted by the cancel: NoOpenTurn
      return { next, last: (yield* turns.read(id)).events.map((event): string => event.name) }
    }))
    expect(result).toEqual({ next: 2, last: [STARTED, ENDED, STARTED, ENDED] })
  })

  test("cancelled by a waiting listener of a record of its body, has its end handed over after that record, and frees its session only then", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const order = yield* Ref.make<ReadonlyArray<string>>([])
      const handed = yield* Effect.forkScoped(Stream.runCollect(Stream.take(Stream.filter(core.events, (event) => event.session === id), 3)), { startImmediately: true })
      yield* core.on(noted, (record) => Effect.asVoid(turns.cancel(id, record.turn, { fromListener: true })), { name: "canceller", wait: true })
      const body = yield* Effect.match(turns.turn(id, (session) => session.append(stored(noted, {}))), { onFailure: (error) => "reason" in error ? error.reason : error._tag, onSuccess: () => "ran" })
      yield* Ref.set(order, Array.from(yield* Fiber.join(handed), (event): string => event.name))
      return { order: yield* Ref.get(order), body, next: yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn))) }
    }))
    // The body, waiting for its record's announcement as the cancel stored the end, is interrupted there.
    expect(result).toEqual({ order: [STARTED, noted.name, ENDED], body: "NoOpenTurn", next: 2 })
  })

  test("cancelled by the host while a waiting listener holds a record of its body, returns only once the end is handed over: the next turn opens at once", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1, { closeWait: "100 millis" })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const holding = yield* Deferred.make<void>()
      // A waiting listener of the record that never lets it go: the end waits for it, at most `closeWait`.
      yield* core.on(noted, () => Effect.andThen(Deferred.succeed(holding, undefined), Effect.never), { name: "holder", wait: true })
      yield* Effect.forkScoped(turns.turn(id, (session) => session.append(stored(noted, {}))), { startImmediately: true })
      yield* Deferred.await(holding)
      const cancelled = yield* turns.cancel(id, TurnNumber.make(1))
      const next = yield* Effect.match(turns.turn(id, (session) => Effect.succeed(Number(session.turn))), {
        onSuccess: (turn): unknown => turn,
        onFailure: (error) => error._tag === "SessionRefused" ? error.reason : error._tag,
      })
      return { cancelled, next }
    }))
    expect(result).toEqual({ cancelled: true, next: 2 })
  })

  test("cancelled by a fiber a waiting listener of its record started and left, which does not say it is a listener, returns only once the session is free: the next turn opens at once", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const asked = yield* Deferred.make<boolean>()
      // A worker of the host's, started by the listener while it hears the record and left to run: its cancel is its own.
      yield* core.on(noted, () => Effect.asVoid(Effect.forkDetach(Effect.flatMap(turns.cancel(id, TurnNumber.make(1)), (given) => Deferred.succeed(asked, given)), { startImmediately: true })), { name: "starter", wait: true })
      yield* Effect.forkScoped(Effect.exit(turns.turn(id, (session) => session.append(stored(noted, {})))), { startImmediately: true })
      const cancelled = yield* Deferred.await(asked)
      const next = yield* Effect.match(turns.turn(id, (session) => Effect.succeed(Number(session.turn))), {
        onSuccess: (turn): unknown => turn,
        onFailure: (error) => error._tag === "SessionRefused" ? error.reason : error._tag,
      })
      return { cancelled, next }
    }))
    expect(result).toEqual({ cancelled: true, next: 2 })
  })

  test("whose scope another fiber closes while a waiting listener holds its start, has its start heard once and before its end: the end waits for that announcement, then cuts it", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1, { closeWait: "100 millis" })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const starts = yield* Ref.make(0)
      const holding = yield* Deferred.make<void>()
      yield* core.on(turnStartedEvent, () => Ref.update(starts, (count) => count + 1), { name: "counter", wait: true })
      yield* core.on(turnStartedEvent, () => Effect.andThen(Deferred.succeed(holding, undefined), Effect.never), { name: "holder", wait: true })
      const handed = yield* Effect.forkScoped(Stream.runCollect(Stream.take(Stream.filter(core.events, (event) => event._tag === "Stored" && event.session === id), 2)), { startImmediately: true })
      const shared = yield* Scope.make()
      const opening = yield* Effect.forkScoped(Effect.exit(Effect.provideService(turns.open(id), Scope.Scope, shared)), { startImmediately: true })
      yield* Deferred.await(holding)
      yield* Scope.close(shared, Exit.void)
      const stream = yield* Effect.timeoutOption(Fiber.join(handed), "1 second")
      const opened = yield* Effect.timeoutOption(Fiber.join(opening), "1 second")
      return {
        starts: yield* Ref.get(starts),
        stream: Option.match(stream, { onNone: () => [], onSome: (events) => Array.from(events, (event): string => event.name) }),
        opened: Option.match(opened, { onNone: () => "still opening", onSome: (exit) => exit._tag }),
        free: (yield* Effect.exit(turns.recover(id)))._tag,
      }
    }))
    expect(result).toEqual({ starts: 1, stream: [STARTED, ENDED], opened: "Failure", free: "Success" })
  })

  test("cancelled while it opens, at any point, is cancelled when the cancel says so and not when it does not, its start and end handed to the stream once each, in order, wherever the plugin is preempted", async () => {
    const budgets = [3, 5, 8, 13, 21, 34]
    const points = Array.from({ length: 12 }, (_, index) => index)
    const results = await run(Effect.forEach(budgets.flatMap((budget) => points.map((point) => [budget, point] as const)), ([budget, point]) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], core, after } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const settled = yield* streamOf(core, turns, id)
      const go = yield* Deferred.make<void>()
      const ran = yield* Ref.make(false)
      // What happened, in order: the first end in the journal (the store's own word, as it commits), and the body.
      const log = yield* Ref.make<ReadonlyArray<string>>([])
      yield* after((event) => event.name === ENDED ? Ref.update(log, (all) => all.includes("end stored") ? all : [...all, "end stored"]) : Effect.void)
      const turn = yield* Effect.forkScoped(turns.turn(id, () => Effect.andThen(Effect.andThen(Ref.set(ran, true), Ref.update(log, (all) => [...all, "body"])), Deferred.await(go))))
      for (let step = 0; step < point; step++) yield* Effect.yieldNow
      const cancelled = yield* Effect.match(turns.cancel(id, TurnNumber.make(1)), { onFailure: (error): string => error._tag === "SessionRefused" ? error.reason : error._tag, onSuccess: String })
      yield* Deferred.succeed(go, undefined)
      // A turn that found the session claimed by the cancel did not open, and stored nothing.
      const refused = Exit.isFailure(yield* Fiber.await(turn)) && !(yield* Ref.get(ran)) && (yield* turns.read(id)).events.length === 0
      const ended = refused ? "refused" : yield* endOf(turns, id, 1)
      const { heard, journal, probe } = yield* settled
      // A cancel that says it cancelled the turn stored its end. One that says the turn was not open came before it
      // opened, which then ran and ended, or found the session claimed. One that says busy came while the turn opened,
      // which then ran and ended.
      const said = cancelled === "true" ? ended === "cancelled" : cancelled === "false" ? ended === "refused" || (ended === "ended" && (yield* Ref.get(ran))) : cancelled === "SessionBusy" && ended === "ended"
      const whole = probe === "Success" && journal.length === (refused ? 2 : 4) && heard.join(", ") === journal.join(", ")
      // A body that began after the end was in the journal ran in a turn already closed.
      const order = yield* Ref.get(log)
      const late = order.includes("body") && order.includes("end stored") && order.indexOf("body") > order.indexOf("end stored")
      return said && whole && !late ? `cancel ${cancelled}` : `cancel ${cancelled}, turn ${ended}, ${order.join(" then ")}, heard ${heard.join(", ")} of ${journal.join(", ")} after point ${point} under budget ${budget}`
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }).pipe(Effect.timeout("30 seconds")))
    expect(results.filter((one) => one !== "cancel true" && one !== "cancel false" && one !== "cancel SessionBusy")).toEqual([])
    // Some case had the cancel find the turn open and cancel it.
    expect(results.filter((one) => one === "cancel true").length).toBeGreaterThan(0)
  }, 60_000)

  test("cancelled while it opens by a cancel whose end the store refuses, goes on: its start heard before the body's record, once, at any point, wherever the plugin is preempted", async () => {
    const budgets = [3, 5, 8, 13, 21, 34]
    const points = Array.from({ length: 12 }, (_, index) => index)
    const results = await run(Effect.forEach(budgets.flatMap((budget) => points.map((point) => [budget, point] as const)), ([budget, point]) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], core, fault } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const heard = yield* Ref.make<ReadonlyArray<string>>([])
      yield* Effect.forEach([turnStartedEvent, noted, turnEndedEvent], (definition) => core.on(definition, (event) => Ref.update(heard, (all) => [...all, event.name]), { name: "heard", wait: true }), { concurrency: 1, discard: true })
      const go = yield* Deferred.make<void>()
      const turn = yield* Effect.forkScoped(turns.turn(id, (session) => Effect.andThen(Deferred.await(go), session.append(stored(noted, {})))))
      for (let step = 0; step < point; step++) yield* Effect.yieldNow
      yield* fault(failing(ENDED, "Unavailable"))
      const cancelled = yield* Effect.match(turns.cancel(id, TurnNumber.make(1)), { onFailure: (error): string => error._tag, onSuccess: () => "done" })
      yield* fault(through)
      yield* Deferred.succeed(go, undefined)
      // A turn that found the session claimed by the cancel did not open, and nothing of it is heard.
      const opened = (yield* Fiber.await(turn))._tag === "Success"
      const all = yield* Ref.get(heard)
      const kept = all.join(", ") === (opened ? [STARTED, noted.name, ENDED] : []).join(", ")
      return kept ? (cancelled === "JournalStorageError" ? "refused, kept" : "kept") : `${all.join(", ")} after point ${point} under budget ${budget}`
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }).pipe(Effect.timeout("20 seconds")))
    expect(results.filter((one) => one !== "kept" && one !== "refused, kept")).toEqual([])
    // Some case had the store refuse the cancel's end of the opened turn: the turn went on whole.
    expect(results.filter((one) => one === "refused, kept").length).toBeGreaterThan(0)
  })

  test("cancelled by a caller cut short at any point, never leaves the session held: an end the cancel stored is handed over once, and the session is free, wherever the plugin is preempted", async () => {
    const budgets = [3, 5, 8, 13, 21, 34]
    const points = Array.from({ length: 12 }, (_, index) => index)
    const results = await run(Effect.forEach(budgets.flatMap((budget) => points.map((point) => [budget, point] as const)), ([budget, point]) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], core, storage } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      // Another writer's turn, open in the store: a cancel of it claims the session here while it runs.
      yield* storage.append(id, Seq.make(0), TurnNumber.make(1), turnStarted(TurnNumber.make(1)))
      const settled = yield* streamOf(core, turns, id, 1)
      const cancelling = yield* Effect.forkScoped(turns.cancel(id, TurnNumber.make(1)))
      for (let step = 0; step < point; step++) yield* Effect.yieldNow
      yield* Fiber.interrupt(cancelling)
      const cancelled = (yield* endOf(turns, id, 1)) === "cancelled"
      // The session is free once an end the cancel stored was handed over: a recovery is not refused for long, and
      // closes the turn when the cancel did not.
      const recovered = yield* Effect.exit(recoverOnceFree(turns, id))
      const { heard, journal, probe } = yield* settled
      const whole = recovered._tag === "Success" && probe === "Success" && journal[0] === `2 ${ENDED}` && heard.join(", ") === journal.join(", ")
      return whole ? (cancelled ? "cancelled" : "recovered") : `recovery ${recovered._tag}, heard ${heard.join(", ")} of ${journal.join(", ")} after point ${point} under budget ${budget}`
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }).pipe(Effect.timeout("30 seconds")))
    expect(results.filter((one) => one !== "cancelled" && one !== "recovered")).toEqual([])
    // Some case had the cancel store its end before it was cut: that end, not a recovery's, closed the turn.
    expect(results.filter((one) => one === "cancelled").length).toBeGreaterThan(0)
  }, 60_000)

  test("cancelled while it opens, at any point, has its waiting listeners hear its start and its end once each, in order, and the cancel's word holds, wherever the plugin is preempted", async () => {
    const budgets = [3, 5, 8, 13, 21, 34]
    const points = Array.from({ length: 12 }, (_, index) => index)
    const results = await run(Effect.forEach(budgets.flatMap((budget) => points.map((point) => [budget, point] as const)), ([budget, point]) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const heard = yield* Ref.make<ReadonlyArray<string>>([])
      yield* Effect.forEach([turnStartedEvent, turnEndedEvent], (definition) => core.on(definition, (event) => Ref.update(heard, (all) => [...all, `${event.seq} ${event.name}`]), { name: "heard", wait: true }), { concurrency: 1, discard: true })
      const go = yield* Deferred.make<void>()
      const turn = yield* Effect.forkScoped(turns.turn(id, () => Deferred.await(go)))
      for (let step = 0; step < point; step++) yield* Effect.yieldNow
      const cancelled = yield* Effect.match(turns.cancel(id, TurnNumber.make(1)), { onFailure: (error): string => error._tag === "SessionRefused" ? error.reason : error._tag, onSuccess: String })
      yield* Deferred.succeed(go, undefined)
      yield* Fiber.await(turn)
      const journal = (yield* turns.read(id)).events.map((event): string => `${event.seq} ${event.name}`)
      // A turn that found the session claimed by the cancel did not open, and stored nothing.
      const ended = journal.length === 0 ? "refused" : yield* endOf(turns, id, 1)
      const all = yield* Ref.get(heard)
      const said = cancelled === "true" ? ended === "cancelled" : cancelled === "false" ? ended === "ended" || ended === "refused" : cancelled === "SessionBusy" && ended === "ended"
      const whole = journal.length === (ended === "refused" ? 0 : 2) && all.join(", ") === journal.join(", ")
      return said && whole ? `cancel ${cancelled}` : `cancel ${cancelled}, turn ${ended}, heard ${all.join(", ")} of ${journal.join(", ")} after point ${point} under budget ${budget}`
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }).pipe(Effect.timeout("30 seconds")))
    expect(results.filter((one) => one !== "cancel true" && one !== "cancel false" && one !== "cancel SessionBusy")).toEqual([])
    expect(results.filter((one) => one === "cancel true").length).toBeGreaterThan(0)
  }, 60_000)

  test("cancelled while its body waits on closed, returns from its turn with the session free: the host's next turn on the same fiber opens, wherever the plugin is preempted", async () => {
    const budgets = [3, 5, 8, 13, 21, 34, 55]
    const results = await run(Effect.forEach(budgets, (budget) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns] } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const inside = yield* Deferred.make<void>()
      const host = yield* Effect.forkScoped(Effect.gen(function* () {
        const outcome = yield* turns.turn(id, (session) => Effect.andThen(Deferred.succeed(inside, undefined), session.closed))
        const next = yield* Effect.exit(turns.turn(id, (session) => Effect.succeed(Number(session.turn))))
        return { outcome, next: next._tag === "Success" ? next.value : "refused" }
      }), { startImmediately: true })
      yield* Deferred.await(inside)
      yield* Effect.forkScoped(turns.cancel(id, TurnNumber.make(1)), { startImmediately: true })
      return { budget, ...(yield* Fiber.join(host)) }
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }))
    expect(results).toEqual(budgets.map((budget) => ({ budget, outcome: "cancelled", next: 2 })))
  })

  test("recovered by a caller cut short at any point, never leaves the session held, and the end it stored is handed over once, wherever the plugin is preempted", async () => {
    const budgets = [3, 5, 8, 13, 21, 34]
    const points = Array.from({ length: 12 }, (_, index) => index)
    const results = await run(Effect.forEach(budgets.flatMap((budget) => points.map((point) => [budget, point] as const)), ([budget, point]) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], core, storage } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      yield* storage.append(id, Seq.make(0), TurnNumber.make(1), turnStarted(TurnNumber.make(1)))
      const settled = yield* streamOf(core, turns, id, 1)
      const recovering = yield* Effect.forkScoped(turns.recover(id))
      for (let step = 0; step < point; step++) yield* Effect.yieldNow
      yield* Fiber.interrupt(recovering)
      // A recovery gives its claim back on every way out, once the end it stored was handed over: one asked again is
      // not refused for long, and finds the turn closed when the first stored its end.
      const again = yield* Effect.exit(recoverOnceFree(turns, id))
      const { heard, journal, probe } = yield* settled
      const whole = again._tag === "Success" && probe === "Success" && journal[0] === `2 ${ENDED}` && heard.join(", ") === journal.join(", ")
      if (!whole) return `again ${again._tag}, heard ${heard.join(", ")} of ${journal.join(", ")} after point ${point} under budget ${budget}`
      return again._tag === "Success" && Option.isNone(again.value) ? "closed by the first" : "closed by the second"
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }).pipe(Effect.timeout("30 seconds")))
    expect(results.filter((one) => one !== "closed by the first" && one !== "closed by the second")).toEqual([])
    // Some case had the first recovery store the end before it was cut: that end was handed over all the same.
    expect(results.filter((one) => one === "closed by the first").length).toBeGreaterThan(0)
  }, 60_000)

  test("cancelled by its own plugin after another plugin over the store closed it, completes its closed with that end at once, with no write, and frees the session here (ADR 0044)", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [writer, other] } = yield* over(2)
      if (writer === undefined || other === undefined) return yield* Effect.die("no session plugins")
      const id = yield* writer.create({ owner })
      // Held under `open`, whose holder a cancel never interrupts.
      const held = yield* Effect.scoped(Effect.gen(function* () {
        const session = yield* writer.open(id)
        const theirs = yield* other.cancel(id, session.turn)
        const mine = yield* writer.cancel(id, session.turn)
        return { theirs, mine, closed: yield* Effect.timeoutOption(session.closed, "1 second") }
      }))
      return { ...held, next: yield* writer.turn(id, (session) => Effect.succeed(Number(session.turn))) }
    }))
    expect(result).toEqual({ theirs: true, mine: false, closed: Option.some("cancelled"), next: 2 })
  })

  test("cancelled by a check-then-append's decision of its own, is refused as busy rather than waiting for itself", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns] } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      return yield* turns.turn(id, (session) => session.transact(() => Effect.map(
        Effect.flip(turns.cancel(id, session.turn)),
        (refused) => ({ draft: Option.none(), result: refused._tag === "SessionRefused" ? refused.reason : refused._tag }),
      )))
    }).pipe(Effect.timeout("2 seconds")))
    expect(result.result).toBe("SessionBusy")
  })

  test("is read back by turnsOf as closed by a cancel", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], storage } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      yield* Effect.exit(turns.turn(id, (session) => Effect.andThen(turns.cancel(id, session.turn), session.closed)))   // the body is interrupted by its own cancel
      return turnsOf((yield* storage.read(id)).events).map((turn) => Option.map(turn.closed, (closed) => closed.outcome))
    }))
    expect(result).toEqual([Option.some(CANCELLED)])
  })
})

describe("a host's admission of a turn (ADR 0045)", () => {
  const note = () => stored(noted, {})

  test("runs around each try of the start: a try whose place a note took fails inside it, and the next try is admitted again", async () => {
    const result = await run(Effect.gen(function* () {
      const tries = yield* Ref.make<ReadonlyArray<string>>([])
      const admit: Admit = (start, admission) => Effect.onExit(start, (exit) => Ref.update(tries, (all) => [...all, `turn ${admission.turn} of ${admission.owner}: ${Exit.isSuccess(exit) ? "stored" : "failed"}`]))
      const { plugins: [turns], taken, names } = yield* over(1, { admit })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      yield* taken(STARTED, 1, note)
      const turn = yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn)))
      return { turn, tries: yield* Ref.get(tries), names: yield* names(id) }
    }))
    expect(result).toEqual({ turn: 1, tries: ["turn 1 of learner: failed", "turn 1 of learner: stored"], names: [noted.name, STARTED, ENDED] })
  })

  test("is given the session's owner, so a host decides per owner: one owner's turns refused, another's let through", async () => {
    const result = await run(Effect.gen(function* () {
      const admit: Admit = (start, admission) => admission.owner === "over-quota"
        ? Effect.fail(new NotAdmitted({ message: `${admission.owner} has no turn left` }))
        : start
      const { plugins: [turns] } = yield* over(1, { admit })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const theirs = yield* turns.create({ owner: "over-quota" })
      const ours = yield* turns.create({ owner })
      const refused = yield* Effect.flip(turns.turn(theirs, () => Effect.void))
      return { refused, opened: yield* turns.turn(ours, (session) => Effect.succeed(Number(session.turn))) }
    }))
    expect(result.refused).toMatchObject({ _tag: "SessionRefused", reason: "NotAdmitted", message: "over-quota has no turn left" })
    expect(result.opened).toBe(1)
  })

  test("refused, refuses the turn as NotAdmitted in the host's words: its body never runs, nothing is stored, and the session is free", async () => {
    const result = await run(Effect.gen(function* () {
      const open = yield* Ref.make(false)
      const admit: Admit = (start) => Effect.andThen(
        Effect.flatMap(Ref.get(open), (yes) => yes ? Effect.void : Effect.fail(new NotAdmitted({ message: "no turn is left this month" }))),
        start,
      )
      const { plugins: [turns], names } = yield* over(1, { admit })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const ran = yield* Ref.make(false)
      const refused = yield* Effect.flip(turns.turn(id, () => Ref.set(ran, true)))
      const after = yield* names(id)
      yield* Ref.set(open, true)
      return { refused, ran: yield* Ref.get(ran), after, next: yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn))) }
    }))
    expect(result.refused).toMatchObject({ _tag: "SessionRefused", reason: "NotAdmitted", message: "no turn is left this month" })
    expect(result.ran).toBe(false)
    expect(result.after).toEqual([])
    expect(result.next).toBe(1)
  })

  test("refusing or breaking after a store outside its transaction kept the start, closes that start as abandoned, both heard, so the session is free", async () => {
    const result = await run(Effect.gen(function* () {
      const late = yield* Ref.make<"refuse" | "die" | "admit">("refuse")
      const admit: Admit = (start) => Effect.tap(start, () => Effect.flatMap(Ref.get(late), (how) => how === "refuse"
        ? Effect.fail(new NotAdmitted({ message: "the count went over as the start was stored" }))
        : how === "die" ? Effect.die("the host's count broke") : Effect.void))
      const { plugins: [turns], core, storage } = yield* over(1, { admit })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const heard = yield* Ref.make<ReadonlyArray<string>>([])
      yield* core.on(turnStartedEvent, (event) => Ref.update(heard, (all) => [...all, `${STARTED} ${event.turn}`]), { name: "starts", wait: true })
      yield* core.on(turnEndedEvent, (event) => Ref.update(heard, (all) => [...all, `${ENDED} ${event.turn}`]), { name: "ends", wait: true })
      const id = yield* turns.create({ owner })
      const refused = yield* Effect.flip(turns.turn(id, () => Effect.void))
      yield* Ref.set(late, "die")
      const died = yield* Effect.exit(turns.turn(id, () => Effect.void))
      yield* Ref.set(late, "admit")
      const next = yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn)))
      const ends = (yield* storage.read(id)).events.filter((event) => event.name === ENDED).map((event) => event.data)
      return { refused, died: Exit.isFailure(died) && Exit.hasDies(died), next, ends, heard: yield* Ref.get(heard) }
    }))
    expect(result.refused).toMatchObject({ _tag: "SessionRefused", reason: "NotAdmitted" })
    expect(result.died).toBe(true)
    expect(result.next).toBe(3)
    expect(result.ends).toEqual([{ turn: 1, outcome: { _tag: "Abandoned" } }, { turn: 2, outcome: { _tag: "Abandoned" } }, { turn: 3, outcome: { _tag: "Completed" } }])
    expect(result.heard).toEqual([`${STARTED} 1`, `${ENDED} 1`, `${STARTED} 2`, `${ENDED} 2`, `${STARTED} 3`, `${ENDED} 3`])
  })
})

describe("a turn's claim (ADR 0044), on a test clock", () => {
  const claim = { holdFor: "1 minute" } as const
  /** A turn of `sessions` held under `open` for as long as `body` runs. */
  const opened = <A, E>(sessions: Context.Service.Shape<typeof Sessions>, id: SessionId, body: (session: OpenSession) => Effect.Effect<A, E>) =>
    Effect.scoped(Effect.flatMap(sessions.open(id), body))
  /** How a turn's caller ended: what it returned, or the reason it was refused with. */
  const endedAs = (exit: Exit.Exit<unknown, unknown>) => Exit.isSuccess(exit) ? "returned" : Option.match(Cause.findErrorOption(exit.cause), {
    onNone: () => "interrupted",
    onSome: (error) => typeof error === "object" && error !== null && "reason" in error ? String(error.reason) : "failed",
  })
  /**
   * A turn of `holder` that appends, waits for `go`, then tries to append again: what came of it and, for a write that
   * was refused, what its closed gave, which must have completed by then (the test's bound cuts a wait that never ends).
   */
  const holding =(holder: Context.Service.Shape<typeof Sessions>, id: SessionId) => Effect.gen(function* () {
    const inside = yield* Deferred.make<void>()
    const go = yield* Deferred.make<void>()
    // Held under `open`, whose holder an expiry, as a cancel, never interrupts: it learns of it from its writes and `closed`.
    const fiber = yield* Effect.forkScoped(opened(holder, id, (session) => Effect.gen(function* () {
      yield* session.append(stored(noted, {}))
      yield* Deferred.succeed(inside, undefined)
      yield* Deferred.await(go)
      const late = yield* session.append(stored(noted, {})).pipe(Effect.as("stored"), Effect.catchTag("SessionRefused", (refused) => Effect.succeed(refused.reason)))
      const closed = late === "stored" ? "not asked" : yield* session.closed
      return { late, closed }
    })), { startImmediately: true })
    yield* Deferred.await(inside)
    return Effect.andThen(Deferred.succeed(go, undefined), Fiber.join(fiber))
  })

  test("past it, held by another plugin over the store, is closed as abandoned by the other's next turn: the holder's next write is refused, its closed completes, and its close adopts the end", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [holder, next], names, storage } = yield* over(2, { claim })
      if (holder === undefined || next === undefined) return yield* Effect.die("no session plugins")
      const id = yield* holder.create({ owner })
      const release = yield* holding(holder, id)
      yield* TestClock.adjust("1 minute")
      const turn = yield* next.turn(id, (session) => Effect.succeed(Number(session.turn)))
      const held = yield* release
      const ends = (yield* storage.read(id)).events.filter((event) => event.name === ENDED).map((event) => event.data)
      return { turn, held, names: yield* names(id), ends }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.turn).toBe(2)
    expect(result.held).toEqual({ late: "NoOpenTurn", closed: "expired" })
    expect(result.names).toEqual([STARTED, noted.name, ENDED, STARTED, ENDED])
    expect(result.ends).toEqual([{ turn: 1, outcome: { _tag: "Abandoned", expired: true } }, { turn: 2, outcome: { _tag: "Completed" } }])
  })

  test("found past it by its holder's own write under open, frees its session for the same plugin's next turn while the holder still holds it: its end heard once, and the holder's close doing nothing", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core, names } = yield* over(1, { claim })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const heard = yield* Ref.make<ReadonlyArray<unknown>>([])
      yield* core.on(turnEndedEvent, (ended) => Ref.update(heard, (all) => [...all, ended.data]), { name: "ends", wait: true })
      const id = yield* turns.create({ owner })
      const refused = yield* Deferred.make<string>()
      const go = yield* Deferred.make<void>()
      const holder = yield* Effect.forkScoped(opened(turns, id, (session) => Effect.gen(function* () {
        yield* session.append(stored(noted, {}))
        yield* TestClock.adjust("1 minute")
        const late = yield* session.append(stored(noted, {})).pipe(Effect.as("stored"), Effect.catchTag("SessionRefused", (refusal) => Effect.succeed(refusal.reason)))
        yield* Deferred.succeed(refused, late)
        yield* Deferred.await(go)
        return yield* session.closed
      })), { startImmediately: true })
      const late = yield* Deferred.await(refused)
      // The holder's body still waits: the next turn opens all the same.
      const next = yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn)))
      yield* Deferred.succeed(go, undefined)
      const closed = yield* Fiber.join(holder)
      return { late, next, closed, names: yield* names(id), heard: yield* Ref.get(heard) }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.late).toBe("NoOpenTurn")
    expect(result.next).toBe(2)
    expect(result.closed).toEqual("expired")
    expect(result.names).toEqual([STARTED, noted.name, ENDED, STARTED, ENDED])
    expect(result.heard).toEqual([{ turn: 1, outcome: { _tag: "Abandoned", expired: true } }, { turn: 2, outcome: { _tag: "Completed" } }])
  })

  test("a millisecond short of it, still holds the session: the other's turn is busy, and the holder's write is stored", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [holder, next], names } = yield* over(2, { claim })
      if (holder === undefined || next === undefined) return yield* Effect.die("no session plugins")
      const id = yield* holder.create({ owner })
      const release = yield* holding(holder, id)
      yield* TestClock.adjust("59999 millis")
      const refused = yield* Effect.flip(next.turn(id, () => Effect.void))
      const held = yield* release
      return { refused, held, names: yield* names(id) }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.refused).toMatchObject({ _tag: "SessionRefused", reason: "SessionBusy" })
    expect(result.held).toEqual({ late: "stored", closed: "not asked" })
    expect(result.names).toEqual([STARTED, noted.name, noted.name, ENDED])
  })

  test("is not renewed by the holder's writes: a body under turn that writes every half minute is stopped by its write a minute after its start, as a cancel stops it, and turn fails NoOpenTurn", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], storage } = yield* over(1, { claim })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const writes = yield* Ref.make<ReadonlyArray<string>>([])
      const write = (session: OpenSession) => Effect.andThen(session.append(stored(noted, {})), Ref.update(writes, (all) => [...all, "stored"]))
      const ended = yield* Effect.exit(turns.turn(id, (session) => Effect.gen(function* () {
        yield* write(session)
        yield* TestClock.adjust("30 seconds")
        yield* write(session)
        yield* TestClock.adjust("30 seconds")
        yield* write(session)
        return "returned"
      })))
      const stop = Exit.match(ended, { onSuccess: () => Option.none(), onFailure: (cause) => Option.flatMap(Cause.findErrorOption(cause), stopOf) })
      return { ended: endedAs(ended), stop, writes: yield* Ref.get(writes), last: (yield* storage.read(id)).events.at(-1)?.data }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.ended).toBe("NoOpenTurn")
    // The refusal says why, and that the body began.
    expect(result.stop).toEqual(Option.some({ stop: "expired", began: Option.some(true) }))
    expect(result.writes).toEqual(["stored", "stored"])
    expect(result.last).toEqual({ turn: 1, outcome: { _tag: "Abandoned", expired: true } })
  })

  /** What is stored of turn `turn` at or past its deadline, its end aside: nothing, when the store held the claim. */
  const pastItsClaim = (events: ReadonlyArray<{ readonly name: string; readonly turn: number; readonly at: number }>, turn: number) => {
    const start = events.find((event) => event.name === STARTED && event.turn === turn)
    return start === undefined ? ["no start"] : events.filter((event) => event.turn === turn && event.name !== ENDED && event.at >= start.at + 60_000).map((event) => event.name)
  }

  test("an append its turn asked for within it, that reaches the store past it, is refused there: the turn is ended as abandoned and nothing past the claim is stored", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], storage, pause } = yield* over(1, { claim })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const held = yield* opened(turns, id, (session) => Effect.gen(function* () {
        yield* session.append(stored(noted, {}))
        // The store takes its time with the next append: a minute passes before it stores it.
        yield* pause((event) => event.name === noted.name ? Effect.andThen(TestClock.adjust("1 minute"), pause(atOnce)) : Effect.void)
        const late = yield* session.append(stored(noted, {})).pipe(Effect.as("stored"), Effect.catchTag("SessionRefused", (refused) => Effect.succeed(refused.reason)))
        return { late, closed: yield* session.closed }
      }))
      const events = (yield* storage.read(id)).events
      return { held, names: events.map((event): string => event.name), past: pastItsClaim(events, 1), last: events.at(-1)?.data }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.held).toEqual({ late: "NoOpenTurn", closed: "expired" })
    expect(result.names).toEqual([STARTED, noted.name, ENDED])
    expect(result.past).toEqual([])
    expect(result.last).toEqual({ turn: 1, outcome: { _tag: "Abandoned", expired: true } })
  })

  test("a check-then-append whose decision takes it past it stores nothing of the decision: the turn is ended as abandoned", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], storage } = yield* over(1, { claim })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const held = yield* opened(turns, id, (session) => Effect.gen(function* () {
        const late = yield* session.transact(() => Effect.as(TestClock.adjust("2 minutes"), { draft: Option.some(stored(noted, {})), result: "decided" })).pipe(
          Effect.as("stored"),
          Effect.catchTag("SessionRefused", (refused) => Effect.succeed(refused.reason)),
        )
        return { late, closed: yield* session.closed }
      }))
      const events = (yield* storage.read(id)).events
      return { held, names: events.map((event): string => event.name), past: pastItsClaim(events, 1) }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.held).toEqual({ late: "NoOpenTurn", closed: "expired" })
    expect(result.names).toEqual([STARTED, ENDED])
    expect(result.past).toEqual([])
  })

  test("is the hold its start records, which every plugin over the store judges the turn by: one with a shorter claim, or one with a claim beside a turn opened with none, leaves it held", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [long, unclaimed, short], storage } = yield* over(3, {}, [{ claim: { holdFor: "10 minutes" } }, {}, { claim }])
      if (long === undefined || unclaimed === undefined || short === undefined) return yield* Effect.die("no session plugins")
      const tenMinutes = yield* long.create({ owner })
      const untimed = yield* unclaimed.create({ owner })
      const tenHeld = yield* holding(long, tenMinutes)
      const untimedHeld = yield* holding(unclaimed, untimed)
      yield* TestClock.adjust("2 minutes")
      const refused = yield* Effect.all([short.turn(tenMinutes, () => Effect.void), short.turn(untimed, () => Effect.void)].map((turn) =>
        turn.pipe(Effect.as("opened"), Effect.catchTag("SessionRefused", (refusal) => Effect.succeed(refusal.reason)))), { concurrency: 1 })
      const starts = yield* Effect.forEach([tenMinutes, untimed], (id) => Effect.map(storage.read(id), (journal) => journal.events[0]?.data), { concurrency: 1 })
      return { refused, starts, held: yield* Effect.all([tenHeld, untimedHeld], { concurrency: 1 }) }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.refused).toEqual(["SessionBusy", "SessionBusy"])
    expect(result.starts).toEqual([{ turn: 1, holdFor: 600_000 }, { turn: 1 }])
    expect(result.held).toEqual([{ late: "stored", closed: "not asked" }, { late: "stored", closed: "not asked" }])
  })

  test("past it, taken by another plugin that ran the next turn to its end, frees the session for the holder's own next turn while its body still waits: the body is stopped as a cancel stops it, and its turn fails NoOpenTurn", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [holder, next], names } = yield* over(2, { claim })
      if (holder === undefined || next === undefined) return yield* Effect.die("no session plugins")
      const id = yield* holder.create({ owner })
      const inside = yield* Deferred.make<void>()
      const never = yield* Deferred.make<void>()
      const body = yield* Effect.forkScoped(holder.turn(id, () => Effect.andThen(Deferred.succeed(inside, undefined), Deferred.await(never))), { startImmediately: true })
      yield* Deferred.await(inside)
      yield* TestClock.adjust("1 minute")
      const second = yield* next.turn(id, (session) => Effect.succeed(Number(session.turn)))
      const third = yield* holder.turn(id, (session) => Effect.succeed(Number(session.turn)))
      return { second, third, held: endedAs(yield* Fiber.await(body)), names: yield* names(id) }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.second).toBe(2)
    expect(result.third).toBe(3)
    expect(result.held).toBe("NoOpenTurn")
    expect(result.names).toEqual([STARTED, ENDED, STARTED, ENDED, STARTED, ENDED])
  })

  test("past it, closed by another writer as its holder's next turn closes it too, frees the session for that turn: the holder takes the other's end as its own", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], taken, names } = yield* over(1, { claim })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const inside = yield* Deferred.make<void>()
      const never = yield* Deferred.make<void>()
      const body = yield* Effect.forkScoped(turns.turn(id, () => Effect.andThen(Deferred.succeed(inside, undefined), Deferred.await(never))), { startImmediately: true })
      yield* Deferred.await(inside)
      yield* TestClock.adjust("1 minute")
      // Another writer stores the turn's end as abandoned at the place the holder's own end of it was to take.
      yield* taken(ENDED, 1, (turn) => turnEnded(turn, { _tag: "Abandoned" }))
      const next = yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn)))
      return { next, held: endedAs(yield* Fiber.await(body)), names: yield* names(id) }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.next).toBe(2)
    expect(result.held).toBe("NoOpenTurn")
    expect(result.names).toEqual([STARTED, ENDED, STARTED, ENDED])
  })

  test("is never taken from a turn of the plugin that opened while a note of it read the journal free: the turn's writes are stored and it ends as its body did", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], reading, names, storage } = yield* over(1, { claim })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      // The note's read of the free journal is held until the turn has opened.
      const read = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      yield* reading(Effect.andThen(Effect.andThen(Deferred.succeed(read, undefined), reading(Effect.void)), Deferred.await(go)))
      const noting = yield* Effect.forkScoped(turns.note(id, () => Effect.succeed({ draft: Option.some(stored(noted, {})), result: "noted" })), { startImmediately: true })
      yield* Deferred.await(read)
      const inside = yield* Deferred.make<void>()
      const carryOn = yield* Deferred.make<void>()
      const turn = yield* Effect.forkScoped(turns.turn(id, (session) => Effect.gen(function* () {
        yield* Deferred.succeed(inside, undefined)
        yield* Deferred.await(carryOn)
        return yield* session.append(stored(noted, {})).pipe(Effect.as("stored"), Effect.catchTag("SessionRefused", (refused) => Effect.succeed(refused.reason)))
      })), { startImmediately: true })
      yield* Deferred.await(inside)
      yield* Deferred.succeed(go, undefined)
      yield* Fiber.join(noting)
      yield* Deferred.succeed(carryOn, undefined)
      const late = yield* Fiber.join(turn)
      const ends = (yield* storage.read(id)).events.filter((event) => event.name === ENDED).map((event) => event.data)
      return { late, ends, names: yield* names(id) }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.late).toBe("stored")
    expect(result.ends).toEqual([{ turn: 1, outcome: { _tag: "Completed" } }])
    expect(result.names).toEqual([STARTED, noted.name, noted.name, ENDED])
  })

  test("found past it by its holder's write, has its end heard by a waiting listener that takes a note: the note is stored, never waiting for the end it hears", async () => {
    const result = await run(Effect.gen(function* () {
      // The close's bound runs on the test clock, which never reaches it: a note that waited for the end would wait for good.
      const { plugins: [turns], core, names } = yield* over(1, { claim, closeWait: "1 hour" })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const heardNote = yield* Deferred.make<number>()
      // It suspends before it notes, as a listener that does any work first does.
      yield* core.on(turnEndedEvent, (ended) => ended.turn !== 1 ? Effect.void : Effect.flatMap(
        Effect.andThen(Effect.yieldNow, turns.note(id, () => Effect.succeed({ draft: Option.some(stored(noted, {})), result: "noted" }))),
        (note) => Deferred.succeed(heardNote, Option.match(note.stored, { onNone: () => 0, onSome: (event) => Number(event.turn) })),
      ), { name: "notes on the end", wait: true })
      const late = endedAs(yield* Effect.exit(turns.turn(id, (session) => Effect.gen(function* () {
        yield* TestClock.adjust("1 minute")
        return yield* session.append(stored(noted, {}))
      }))))
      const noteTurn = yield* Deferred.await(heardNote)
      return { late, noteTurn, names: yield* names(id) }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.late).toBe("NoOpenTurn")
    expect(result.noteTurn).toBe(2)
    expect(result.names).toEqual([STARTED, ENDED, noted.name])
  })

  test("run out under a body of the plugin, closed by a note cut short at any point, is closed once, in the cancel's one step: its end handed over once, its body stopped as expired, and the next turn opens, wherever the plugin is preempted", async () => {
    const budgets = [3, 5, 8, 13, 21, 34]
    const points = Array.from({ length: 12 }, (_, index) => index)
    const results = await run(Effect.forEach(budgets.flatMap((budget) => points.map((point) => [budget, point] as const)), ([budget, point]) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1, { claim })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const settled = yield* streamOf(core, turns, id)
      const inside = yield* Deferred.make<void>()
      const never = yield* Deferred.make<void>()
      const body = yield* Effect.forkScoped(Effect.exit(turns.turn(id, () => Effect.andThen(Deferred.succeed(inside, undefined), Deferred.await(never)))), { startImmediately: true })
      yield* Deferred.await(inside)
      yield* TestClock.adjust("1 minute")
      const noting = yield* Effect.forkScoped(turns.note(id, () => Effect.succeed({ draft: Option.none(), result: "looked" })))
      for (let step = 0; step < point; step++) yield* Effect.yieldNow
      yield* Fiber.interrupt(noting)
      // The probe turn closes the turn past its claim when the note was cut before it did, then runs.
      const { heard, journal, probe } = yield* settled
      const ended = yield* Fiber.join(body)
      const stop = Exit.match(ended, { onSuccess: () => "returned", onFailure: (cause) => Option.match(Option.flatMap(Cause.findErrorOption(cause), stopOf), { onNone: () => "no stop", onSome: (stopped) => `${stopped.stop}${Option.contains(stopped.began, true) ? ", began" : ""}` }) })
      const ends = (yield* turns.read(id)).events.flatMap((event) => event.name === ENDED ? [event.data] : [])
      const whole = probe === "Success" && heard.join(", ") === journal.join(", ") && stop === "expired, began"
        && JSON.stringify(ends) === JSON.stringify([{ turn: 1, outcome: { _tag: "Abandoned", expired: true } }, { turn: 2, outcome: { _tag: "Completed" } }])
      return whole ? "whole" : `probe ${probe}, body ${stop}, heard ${heard.join(", ")} of ${journal.join(", ")}, ends ${JSON.stringify(ends)} after point ${point} under budget ${budget}`
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }).pipe(Effect.provide(TestClock.layer())))
    expect(results.filter((one) => one !== "whole")).toEqual([])
  }, 60_000)

  test("of another writer's turn, closed by a note from outside the session, is closed once its end was heard: the same plugin's next turn opens at once", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core, storage, names } = yield* over(1, { claim })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      // Another writer's turn, started in the store with a hold of a minute and never ended.
      yield* storage.append(id, Seq.make(0), TurnNumber.make(1), turnStarted(TurnNumber.make(1), 60_000))
      const heard = yield* Deferred.make<void>()
      const latch = yield* Deferred.make<void>()
      const order = yield* Ref.make<ReadonlyArray<string>>([])
      // A waiting listener of the end that is still at work once the end is stored.
      yield* core.on(turnEndedEvent, (ended) => ended.turn !== 1 ? Effect.void : Effect.andThen(
        Effect.andThen(Deferred.succeed(heard, undefined), Deferred.await(latch)),
        Ref.update(order, (all) => [...all, "the end heard"]),
      ), { name: "slow end", wait: true })
      yield* TestClock.adjust("1 minute")
      const noting = yield* Effect.forkScoped(Effect.andThen(
        turns.note(id, () => Effect.succeed({ draft: Option.some(stored(noted, {})), result: "noted" })),
        Ref.update(order, (all) => [...all, "the note returned"]),
      ), { startImmediately: true })
      yield* Deferred.await(heard)
      yield* Deferred.succeed(latch, undefined)
      yield* Fiber.join(noting)
      const next = yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn)))
      return { order: yield* Ref.get(order), next, names: yield* names(id) }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.order).toEqual(["the end heard", "the note returned"])
    expect(result.next).toBe(2)
    expect(result.names).toEqual([STARTED, ENDED, noted.name, STARTED, ENDED])
  })

  test("found past it by a write whose fiber is interrupted while the store keeps its end, still completes the turn's closed", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], after } = yield* over(1, { claim })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const kept = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      // The store has kept the abandoned end, and keeps its writer waiting before it says so.
      yield* after((event) => event.name === ENDED ? Effect.andThen(Deferred.succeed(kept, undefined), Deferred.await(go)) : Effect.void)
      const writer = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>()
      const turn = yield* Effect.forkScoped(turns.turn(id, (session) => Effect.gen(function* () {
        yield* TestClock.adjust("1 minute")
        yield* Deferred.succeed(writer, yield* Effect.forkChild(session.append(stored(noted, {}))))
        return yield* session.closed
      })), { startImmediately: true })
      yield* Deferred.await(kept)
      const writing = yield* Deferred.await(writer)
      // The interrupt is sent while the store keeps the writer waiting, before it lets it go.
      const stopping = yield* Effect.forkScoped(Fiber.interrupt(writing), { startImmediately: true })
      yield* after(() => Effect.void)
      yield* Deferred.succeed(go, undefined)
      yield* Fiber.join(stopping)
      return yield* Fiber.join(turn)
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result).toEqual("expired")
  })

  test("of no time, or of a time that never ends, dies where the layer is built", async () => {
    const built = (holdFor: Duration.Input) => Effect.runPromiseExit(Effect.scoped(Layer.build(sessions({ claim: { holdFor } }).pipe(Layer.provide(Layer.provideMerge(inProcessJournal(), kernel()))))))
    const exits = await Promise.all([built(0), built(Duration.infinity), built("1 minute")])
    expect(exits.map((exit) => Exit.isFailure(exit) && Exit.hasDies(exit))).toEqual([true, true, false])
  })
})

describe("a live event a check-then-append's decision says", () => {
  const said = liveEvent("notes", "said", { data: Schema.Struct({}), tags: ["trace"] })
  const marked = storedEvent("notes", "marked", { tags: ["trace"], data: Schema.Struct({}), skippable: true })
  const decision = (session: OpenSession) => session.transact(() => Effect.as(session.publish(said, {}), { draft: Option.some(stored(marked, {})), result: "decided" }))

  test("is published once the lock is let go, before the decision's record: a waiting listener of it transacts, appends and notes on the turn", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const sessionOf = yield* Deferred.make<OpenSession>()
      const wrote = yield* Deferred.make<ReadonlyArray<string>>()
      yield* core.on(said, () => Effect.gen(function* () {
        const session = yield* Deferred.await(sessionOf)
        const read = yield* session.transact(() => Effect.succeed({ draft: Option.none(), result: "read" }))
        yield* session.append(stored(noted, {}))
        const beside = yield* turns.note(id, () => Effect.succeed({ draft: Option.some(stored(noted, {})), result: "noted" }))
        yield* Deferred.succeed(wrote, [read.result, "appended", beside.result])
      }), { name: "writer", wait: true })
      const handed = yield* Effect.forkScoped(Stream.runCollect(Stream.take(Stream.filter(core.events, (event) => event.session === id), 6)), { startImmediately: true })
      const decided = yield* turns.turn(id, (session) => Effect.andThen(Deferred.succeed(sessionOf, session), decision(session)))
      return {
        decided: decided.result,
        wrote: yield* Deferred.await(wrote),
        journal: yield* names(id),
        stream: Array.from(yield* Fiber.join(handed), (event): string => event.name),
      }
    }))
    expect(result).toEqual({
      decided: "decided",
      wrote: ["read", "appended", "noted"],
      journal: [STARTED, marked.name, noted.name, noted.name, ENDED],
      // The event before the decision's record, then the listener's record, in the order stored; its note, which waits
      // for no turn's announcements, before the event it heard, which is handed over once the listener is done.
      stream: [STARTED, noted.name, said.name, marked.name, noted.name, ENDED],
    })
  })

  test("has a waiting listener of it that cancels the turn, saying it is a listener, given true: the end is heard after the event and the record", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const asked = yield* Deferred.make<string>()
      yield* core.on(said, (event) => Effect.flatMap(Effect.match(turns.cancel(id, event.turn ?? TurnNumber.make(1), { fromListener: true }), {
        onFailure: (error): string => error._tag === "SessionRefused" ? error.reason : error._tag,
        onSuccess: (given) => String(given),
      }), (given) => Deferred.succeed(asked, given)), { name: "canceller", wait: true })
      const handed = yield* Effect.forkScoped(Stream.runCollect(Stream.take(Stream.filter(core.events, (event) => event.session === id), 4)), { startImmediately: true })
      // The body's next step after the decision is refused, or the body interrupted by the cancel: NoOpenTurn either way.
      const late = yield* Effect.match(turns.turn(id, (session) => Effect.andThen(decision(session), session.append(stored(noted, {})))), { onFailure: (error): string => error._tag === "SessionRefused" ? error.reason : error._tag, onSuccess: () => "stored" })
      return {
        cancelled: yield* Deferred.await(asked),
        late,
        journal: yield* names(id),
        stream: Array.from(yield* Fiber.join(handed), (event): string => event.name),
        next: yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn))),
      }
    }))
    expect(result).toEqual({ cancelled: "true", late: "NoOpenTurn", journal: [STARTED, marked.name, ENDED], stream: [STARTED, said.name, marked.name, ENDED], next: 2 })
  })

  test("is counted as the turn's: a turn whose decision stored nothing has its end heard after the event, its listener letting go once the end is stored", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core, after } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const order = yield* Ref.make<ReadonlyArray<string>>([])
      const endStored = yield* Deferred.make<void>()
      const decided = yield* Deferred.make<void>()
      yield* after((event) => event.name === ENDED ? Deferred.succeed(endStored, undefined) : Effect.void)
      yield* core.on(said, () => Effect.andThen(Deferred.await(endStored), Ref.update(order, (all) => [...all, "event let go"])), { name: "holder", wait: true })
      yield* core.on(turnEndedEvent, () => Ref.update(order, (all) => [...all, "end heard"]), { name: "end listener", wait: true })
      // The body leaves its check-then-append under way once it decided, saying something and storing nothing, and returns.
      yield* turns.turn(id, (session) => Effect.andThen(
        Effect.forkDetach(session.transact(() => Effect.as(Effect.andThen(session.publish(said, {}), Deferred.succeed(decided, undefined)), { draft: Option.none(), result: "nothing" }))),
        Deferred.await(decided),
      ))
      return yield* Ref.get(order)
    }))
    expect(result).toEqual(["event let go", "end heard"])
  })
})

describe("a session's announcements, whatever is interrupted or races", () => {
  const said = liveEvent("notes", "said", { data: Schema.Struct({}), tags: ["trace"] })
  const marked = storedEvent("notes", "marked", { tags: ["trace"], data: Schema.Struct({}), skippable: true })
  const budgets = [3, 5, 8, 13, 21]
  const points = Array.from({ length: 14 }, (_, index) => index)
  const cases = budgets.flatMap((budget) => points.map((point) => [budget, point] as const))
  const verdict = (settled: { readonly heard: ReadonlyArray<string>; readonly journal: ReadonlyArray<string>; readonly probe: string }, budget: number, point: number) =>
    settled.probe === "Success" && settled.heard.join(", ") === settled.journal.join(", ")
      ? "each once, in order"
      : `heard ${settled.heard.join(", ")} of ${settled.journal.join(", ")} (probe ${settled.probe}) after point ${point} under budget ${budget}`

  test("a check-then-append interrupted at any point loses nothing it stored or said: each record handed over once, in order, what the decision said heard, and the session freed", async () => {
    const results = await run(Effect.forEach(cases, ([budget, point]) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const settled = yield* streamOf(core, turns, id)
      const saidCount = yield* Ref.make(0)
      const decided = yield* Ref.make(false)
      yield* core.on(said, () => Ref.update(saidCount, (count) => count + 1), { name: "said", wait: true })
      yield* Effect.exit(turns.turn(id, (session) => Effect.gen(function* () {
        const deciding = yield* Effect.forkChild(session.transact(() => Effect.gen(function* () {
          yield* session.publish(said, {})
          yield* Ref.set(decided, true)
          return { draft: Option.some(stored(marked, {})), result: "decided" }
        })))
        for (let step = 0; step < point; step++) yield* Effect.yieldNow
        yield* Fiber.interrupt(deciding)
      })))
      const outcome = verdict(yield* settled, budget, point)
      const heardSaid = yield* Ref.get(saidCount)
      if (outcome !== "each once, in order") return outcome
      if (!(heardSaid === ((yield* Ref.get(decided)) ? 1 : heardSaid) && heardSaid <= 1)) return `said heard ${heardSaid} times after point ${point} under budget ${budget}`
      return heardSaid === 1 ? "each once, in order, said heard" : outcome
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }).pipe(Effect.timeout("60 seconds")))
    expect(results.filter((one) => one !== "each once, in order" && one !== "each once, in order, said heard")).toEqual([])
    // Some case had the decision say its event before it was interrupted: it was heard, once.
    expect(results.filter((one) => one === "each once, in order, said heard").length).toBeGreaterThan(0)
  }, 90_000)

  test("a turn whose shared scope closes while it opens, as a cancel races it, at any point: its start and its end each handed over once, the start first", async () => {
    const results = await run(Effect.forEach(cases, ([budget, point]) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const settled = yield* streamOf(core, turns, id)
      const shared = yield* Scope.make()
      const opening = yield* Effect.forkScoped(Effect.exit(Effect.provideService(turns.open(id), Scope.Scope, shared)))
      for (let step = 0; step < point; step++) yield* Effect.yieldNow
      const closing = yield* Effect.forkScoped(Scope.close(shared, Exit.void))
      const cancelling = yield* Effect.forkScoped(Effect.exit(turns.cancel(id, TurnNumber.make(1))))
      yield* Fiber.await(opening)
      yield* Fiber.await(closing)
      yield* Fiber.await(cancelling)
      return verdict(yield* settled, budget, point)
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }).pipe(Effect.timeout("60 seconds")))
    expect(results.filter((one) => one !== "each once, in order")).toEqual([])
  }, 90_000)

  test("a turn cancelled as it opens by a cancel the scheduler lets run far longer than the opener, at any point: its start handed over before its end, each once", async () => {
    const dense = Array.from({ length: 40 }, (_, index) => index)
    const results = await Effect.runPromise(Effect.forEach([3, 4, 5, 6, 7].flatMap((budget) => dense.map((point) => [budget, point] as const)), ([budget, point]) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const settled = yield* streamOf(core, turns, id)
      const go = yield* Deferred.make<void>()
      const opening = yield* Effect.forkScoped(Effect.exit(turns.turn(id, () => Deferred.await(go))), { startImmediately: true })
      for (let step = 0; step < point; step++) yield* Effect.yieldNow
      // The cancel runs to its end in one slice where it can: it routes, stores and puts the end in line at once.
      const cancelling = yield* Effect.forkScoped(Effect.exit(turns.cancel(id, TurnNumber.make(1))).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 100_000)), { startImmediately: true })
      yield* Fiber.await(cancelling)
      yield* Deferred.succeed(go, undefined)
      yield* Fiber.await(opening)
      return verdict(yield* settled, budget, point)
    }).pipe(
      Effect.provideService(Scheduler.MaxOpsBeforeYield, budget),
      Effect.timeoutOption("3 seconds"),
      Effect.map(Option.getOrElse(() => `hung after point ${point} under budget ${budget}`)),
    )), { concurrency: 1 }))
    expect(results.filter((one) => one !== "each once, in order")).toEqual([])
  }, 90_000)

  test("a live event said as a cancel the scheduler lets run far longer races it, at any point: handed over before the turn's end, or refused", async () => {
    const dense = Array.from({ length: 30 }, (_, index) => index)
    const results = await Effect.runPromise(Effect.forEach([3, 4, 5, 6, 7].flatMap((budget) => dense.map((point) => [budget, point] as const)), ([budget, point]) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const ended = yield* Deferred.make<void>()
      // Everything about the session the stream hands over, up to turn 1's end.
      const handed = yield* Effect.forkScoped(Stream.runCollect(Stream.takeUntil(Stream.filter(core.events, (event) => event.session === id), (event) => event.name === ENDED)), { startImmediately: true })
      const inside = yield* Deferred.make<void>()
      const saying = yield* Deferred.make<string>()
      // The cancel interrupts the body: before it said the event, or as it waits for its announcement once in line.
      const turn = yield* Effect.forkScoped(Effect.exit(turns.turn(id, (session) => Effect.andThen(Deferred.succeed(inside, undefined), Effect.gen(function* () {
        for (let step = 0; step < point; step++) yield* Effect.yieldNow
        yield* Deferred.succeed(saying, yield* Effect.match(session.publish(said, {}), { onFailure: (error): string => error._tag === "SessionRefused" ? error.reason : error._tag, onSuccess: () => "said" }))
        yield* Deferred.await(ended)
      })).pipe(Effect.onInterrupt(() => Deferred.succeed(saying, "interrupted"))))), { startImmediately: true })
      yield* Deferred.await(inside)
      yield* Effect.exit(turns.cancel(id, TurnNumber.make(1))).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 100_000))
      const answer = yield* Deferred.await(saying)
      yield* Deferred.succeed(ended, undefined)
      yield* Fiber.await(turn)
      const names = Array.from(yield* Fiber.join(handed), (event): string => event.name).join(", ")
      const whole = [STARTED, said.name, ENDED].join(", ")
      const without = [STARTED, ENDED].join(", ")
      const right = answer === "said" ? names === whole : answer === "NoOpenTurn" ? names === without : answer === "interrupted" && (names === whole || names === without)
      return right ? "in order" : `${answer}: ${names} after point ${point} under budget ${budget}`
    }).pipe(
      Effect.provideService(Scheduler.MaxOpsBeforeYield, budget),
      Effect.timeoutOption("3 seconds"),
      Effect.map(Option.getOrElse(() => `hung after point ${point} under budget ${budget}`)),
    )), { concurrency: 1 }))
    expect(results.filter((one) => one !== "in order")).toEqual([])
  }, 90_000)

  test("a recovery interrupted at any point once its end is in the journal still hands the end over, and frees the session", async () => {
    const results = await run(Effect.forEach(cases, ([budget, point]) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], core, storage, after } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      // Another writer's turn, open in the store: never announced here, so the comparison starts after it.
      yield* storage.append(id, Seq.make(0), TurnNumber.make(1), turnStarted(TurnNumber.make(1)))
      const settled = yield* streamOf(core, turns, id, 1)
      // The end handed over: the session is freed in the step just before, so the probe after it finds it free.
      const endHanded = yield* Effect.forkScoped(Stream.runHead(Stream.filter(core.events, (event) => event.session === id && event.name === ENDED)), { startImmediately: true })
      const committed = yield* Deferred.make<void>()
      // The store keeps the end, says so, and gives its caller back a moment later, as a remote store may.
      yield* after((event) => event.name === ENDED ? Effect.andThen(Deferred.succeed(committed, undefined), Effect.yieldNow) : Effect.void)
      const recovering = yield* Effect.forkScoped(Effect.exit(turns.recover(id)))
      yield* Deferred.await(committed)
      for (let step = 0; step < point; step++) yield* Effect.yieldNow
      yield* Fiber.interrupt(recovering)
      yield* after(acknowledged)
      // An interrupted recovery does not wait for its end's announcement, which goes on in line: wait for its hand-over.
      yield* Effect.timeoutOption(Fiber.join(endHanded), "1 second")
      return verdict(yield* settled, budget, point)
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }).pipe(Effect.timeout("60 seconds")))
    expect(results.filter((one) => one !== "each once, in order")).toEqual([])
  }, 90_000)
})

/**
 * A session plugin whose scope the test closes, over a `Core` and a store that outlive it, the store's appends able to
 * hang before they go through (`pause`) or to answer late once they went through (`after`).
 */
const closable = (options: SessionsOptions = {}) => Effect.gen(function* () {
  const below = yield* Layer.build(Layer.provideMerge(inProcessJournal(), kernel()))
  const real = Context.get(below, JournalStorage)
  const pause = yield* Ref.make<Pause>(atOnce)
  const after = yield* Ref.make<After>(acknowledged)
  const storage = JournalStorage.of({
    ...real,
    append: (id, place, turn, event) => Effect.andThen(Effect.flatMap(Ref.get(pause), (wait) => wait(event)), real.append(id, place, turn, event)).pipe(
      Effect.tap(() => Effect.flatMap(Ref.get(after), (then) => then(event)))),
  })
  const pluginScope = yield* Scope.make()
  const built = yield* Layer.buildWithScope(Layer.provide(sessions(options), Layer.merge(Layer.succeed(Core, Context.get(below, Core)), Layer.succeed(JournalStorage, storage))), pluginScope)
  return {
    turns: Context.get(built, Sessions),
    core: Context.get(below, Core),
    storage: real,
    pause: (next: Pause) => Ref.set(pause, next),
    after: (next: After) => Ref.set(after, next),
    close: Scope.close(pluginScope, Exit.void),
  }
})

/** Every name the stream hands over about the session from now, live events included. */
const everythingOf = (core: Context.Service.Shape<typeof Core>, id: SessionId) => Effect.gen(function* () {
  const heard = yield* Ref.make<ReadonlyArray<string>>([])
  yield* Effect.forkScoped(Stream.runForEach(Stream.filter(core.events, (event) => event.session === id), (event) => Ref.update(heard, (all) => [...all, event.name])), { startImmediately: true })
  return Ref.get(heard)
})

describe("a session plugin whose scope closed (the plugin is gone)", () => {
  const gone = (error: { readonly _tag: string; readonly reason?: string }) => `${error._tag}${error.reason === undefined ? "" : ` ${error.reason}`}`

  test("refuses the end of a turn whose scope outlives it, typed, storing and announcing nothing: the turn stays open in the journal", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { turns, core, storage, close } = yield* closable({ closeWait: "50 millis" })
      const id = yield* turns.create({ owner })
      const heard = yield* everythingOf(core, id)
      const turnScope = yield* Scope.make()
      yield* Effect.provideService(turns.open(id), Scope.Scope, turnScope)
      yield* close
      const closed = yield* Effect.exit(Scope.close(turnScope, Exit.void))
      yield* Effect.yieldNow
      return { closed: closed._tag, journal: (yield* storage.read(id)).events.map((event): string => event.name), stream: yield* heard }
    })).pipe(Effect.timeout("2 seconds")))
    // `open`'s close cannot fail: an end that cannot be stored is a defect of the scope, and the turn stays open.
    expect(result).toEqual({ closed: "Failure", journal: [STARTED], stream: [STARTED] })
  })

  test("gives a turn that closes while it closes (one a plugin over it closes as it goes too) closeWait to do so: its end is stored and announced, and no new turn opens meanwhile", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { turns, core, storage, close } = yield* closable()
      const id = yield* turns.create({ owner })
      const other = yield* turns.create({ owner })
      const heard = yield* everythingOf(core, id)
      const turnScope = yield* Scope.make()
      yield* Effect.provideService(turns.open(id), Scope.Scope, turnScope)
      const closing = yield* Effect.forkScoped(close, { startImmediately: true })
      const opened = yield* Effect.flip(turns.turn(other, () => Effect.void))
      yield* Scope.close(turnScope, Exit.void)
      yield* Fiber.join(closing)
      return { opened: `${opened._tag} ${"reason" in opened ? opened.reason : ""}`, journal: (yield* storage.read(id)).events.map((event): string => event.name), stream: yield* heard }
    })).pipe(Effect.timeout("2 seconds")))
    expect(result).toEqual({ opened: "JournalStorageError Unavailable", journal: [STARTED, ENDED], stream: [STARTED, ENDED] })
  })

  test("refuses a turn's append, a check-then-append and a publish once it is gone, typed and stopped as closing, before the store is asked: its closed told it so as the close began", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { turns, core, storage, close, pause } = yield* closable({ closeWait: "50 millis" })
      const id = yield* turns.create({ owner })
      const asked = yield* Ref.make(0)
      yield* pause(() => Ref.update(asked, (count) => count + 1))
      const heard = yield* everythingOf(core, id)
      const turnScope = yield* Scope.make()
      const session = yield* Effect.provideService(turns.open(id), Scope.Scope, turnScope)
      const before = yield* Ref.get(asked)
      yield* close
      const said = liveEvent("notes", "said", { data: Schema.Struct({}), tags: ["trace"] })
      const append = yield* Effect.flip(session.append(stored(noted, {})))
      const transact = yield* Effect.flip(session.transact(() => Effect.succeed({ draft: Option.some(stored(noted, {})), result: "noted" })))
      const publish = yield* Effect.flip(session.publish(said, {}))
      yield* Effect.yieldNow
      return {
        refused: [gone(append), gone(transact), gone(publish)],
        stops: [append, transact, publish].map((error) => Option.map(stopOf(error), (stopped) => stopped.stop)),
        closed: yield* session.closed,
        asked: (yield* Ref.get(asked)) - before,
        journal: (yield* storage.read(id)).events.map((event): string => event.name),
        stream: yield* heard,
      }
    })).pipe(Effect.timeout("2 seconds")))
    expect(result).toEqual({
      refused: ["SessionRefused NoOpenTurn", "SessionRefused NoOpenTurn", "SessionRefused NoOpenTurn"],
      stops: [Option.some("closing"), Option.some("closing"), Option.some("closing")],
      closed: "closing",
      asked: 0,
      journal: [STARTED],
      stream: [STARTED],
    })
  })

  test("stops a body under turn that returns once it is gone as closing, its body having begun, its end not stored", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { turns, storage, close } = yield* closable({ closeWait: "20 millis" })
      const id = yield* turns.create({ owner })
      const inside = yield* Deferred.make<void>()
      const latch = yield* Deferred.make<void>()
      const body = yield* Effect.forkScoped(Effect.exit(turns.turn(id, () => Effect.andThen(Deferred.succeed(inside, undefined), Deferred.await(latch)))), { startImmediately: true })
      yield* Deferred.await(inside)
      yield* close
      yield* Deferred.succeed(latch, undefined)
      const ended = yield* Fiber.join(body)
      const stop = Exit.match(ended, { onSuccess: () => Option.none(), onFailure: (cause) => Option.flatMap(Cause.findErrorOption(cause), stopOf) })
      return { stop, journal: (yield* storage.read(id)).events.map((event): string => event.name) }
    })).pipe(Effect.timeout("2 seconds")))
    expect(result).toEqual({ stop: Option.some({ stop: "closing", began: Option.some(true) }), journal: [STARTED] })
  })

  test("has one stop per turn: a cancel of a turn told it is closing is refused as closing, which its closed gave", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { turns, close } = yield* closable({ closeWait: "1 second" })
      const id = yield* turns.create({ owner })
      const turnScope = yield* Scope.make()
      const session = yield* Effect.provideService(turns.open(id), Scope.Scope, turnScope)
      const closing = yield* Effect.forkScoped(close, { startImmediately: true })
      const told = yield* session.closed
      const cancelled = yield* turns.cancel(id, session.turn)
      const late = yield* Effect.flip(session.append(stored(noted, {})))
      yield* Scope.close(turnScope, Exit.void)
      yield* Fiber.join(closing)
      return { told, cancelled, late: Option.map(stopOf(late), (stopped) => stopped.stop), closedAgain: yield* session.closed }
    })).pipe(Effect.timeout("3 seconds")))
    expect(result).toEqual({ told: "closing", cancelled: true, late: Option.some("closing"), closedAgain: "closing" })
  })

  test("refuses a note, a turn, a recovery and a cancel once it is gone, typed, storing nothing", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { turns, storage, close } = yield* closable()
      const id = yield* turns.create({ owner })
      yield* close
      const noteExit = yield* Effect.flip(turns.note(id, () => Effect.succeed({ draft: Option.some(stored(noted, {})), result: "noted" })))
      const turnExit = yield* Effect.flip(turns.turn(id, () => Effect.void))
      const recoverExit = yield* Effect.flip(turns.recover(id))
      const cancelExit = yield* Effect.flip(turns.cancel(id, TurnNumber.make(1)))
      return { refused: [noteExit, turnExit, recoverExit, cancelExit].map(gone), journal: (yield* storage.read(id)).events.length }
    })).pipe(Effect.timeout("2 seconds")))
    expect(result).toEqual({ refused: Array.from({ length: 4 }, () => "JournalStorageError Unavailable"), journal: 0 })
  })

  test("closed while an append is under way, at any point, answers the writer truly: stored and handed over, or refused and not stored", async () => {
    const results = await Effect.runPromise(Effect.forEach([3, 5, 8, 13], (budget) => Effect.forEach(Array.from({ length: 12 }, (_, point) => point), (point) => Effect.scoped(Effect.gen(function* () {
      const { turns, core, storage, close } = yield* closable({ closeWait: "20 millis", listenWait: "1 second" })
      const id = yield* turns.create({ owner })
      // A waiting listener of the record that takes longer than the close gives the turn: the close finds its
      // announcement under way or in line.
      yield* core.on(noted, () => Effect.sleep("50 millis"), { name: "slow", wait: true })
      // The record as the stream is handed it: the hand-over itself.
      const onStream = yield* Effect.forkScoped(Stream.runHead(Stream.filter(core.events, (event) => event.session === id && event.name === noted.name)), { startImmediately: true })
      const turnScope = yield* Scope.make()
      const session = yield* Effect.provideService(turns.open(id), Scope.Scope, turnScope)
      const writing = yield* Effect.forkScoped(Effect.exit(session.append(stored(noted, {}))), { startImmediately: true })
      for (let step = 0; step < point; step++) yield* Effect.yieldNow
      yield* close
      const wrote = yield* Effect.timeoutOption(Fiber.join(writing), "1 second")
      yield* Effect.exit(Scope.close(turnScope, Exit.void))
      const kept = (yield* storage.read(id)).events.some((event) => event.name === noted.name)
      const where = `after point ${point} under budget ${budget}`
      if (Option.isNone(wrote)) return `hung ${where}`
      // Answered stored: the record is in the journal and the stream is handed it. Refused: it is not in the journal,
      // so nothing of it can be handed over.
      if (Exit.isFailure(wrote.value)) return kept ? `answered ${wrote.value.cause}, but kept ${where}` : "true"
      const handed = Option.isSome(yield* Effect.timeoutOption(Fiber.join(onStream), "1 second"))
      return kept && handed ? "true" : `answered stored, but kept ${kept} and handed over ${handed} ${where}`
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }), { concurrency: 1 }).pipe(Effect.timeout("30 seconds")))
    expect(results.flat().filter((one) => one !== "true")).toEqual([])
  }, 60_000)
})

describe("a session plugin's bounds on its listeners and its store", () => {
  const marked = storedEvent("notes", "marked", { tags: ["trace"], data: Schema.Struct({}), skippable: true })

  test("a waiting listener of a record that waits for a worker writing to the turn is waited for listenWait at most: the line moves on, and the worker's write and the body's go through", async () => {
    const result = await run(Effect.gen(function* () {
      const { turns, core } = yield* closable({ listenWait: "150 millis" })
      const id = yield* turns.create({ owner })
      const heard = yield* everythingOf(core, id)
      const workerWrote = yield* Deferred.make<string>()
      const held = yield* Deferred.make<OpenSession>()
      // The listener starts a worker that appends to the turn, and waits for it: the worker's append is in line after
      // the record the listener holds.
      yield* core.on(marked, () => Effect.flatMap(Deferred.await(held), (session) => Effect.flatMap(
        Effect.forkDetach(Effect.flatMap(Effect.exit(session.append(stored(noted, {}))), (exit) => Deferred.succeed(workerWrote, exit._tag))),
        Fiber.join,
      )), { name: "waits-for-worker", wait: true })
      yield* turns.turn(id, (session) => Effect.andThen(Deferred.succeed(held, session), session.append(stored(marked, {}))))
      return { worker: yield* Deferred.await(workerWrote), stream: yield* heard }
    }))
    expect(result.worker).toBe("Success")
    expect(result.stream.filter((name) => name !== listenerFailedEvent.name)).toEqual([STARTED, marked.name, noted.name, ENDED])
  })

  test("a waiting listener of a turn's start that never returns holds its body listenWait at most", async () => {
    const result = await run(Effect.gen(function* () {
      const { turns, core } = yield* closable({ listenWait: "150 millis" })
      const id = yield* turns.create({ owner })
      yield* core.on(turnStartedEvent, () => Effect.never, { name: "never", wait: true })
      return yield* turns.turn(id, (session) => Effect.as(session.append(stored(noted, {})), "ran"))
    }))
    expect(result).toBe("ran")
  })

  test("a write a waiting listener makes on a fiber of its own (inside a timeout) is no write of the listener's: it is stored in line behind the event, and announced once the listener is cut at listenWait", async () => {
    const result = await run(Effect.gen(function* () {
      const { turns, core } = yield* closable({ listenWait: "150 millis" })
      const id = yield* turns.create({ owner })
      const heard = yield* everythingOf(core, id)
      const held = yield* Deferred.make<OpenSession>()
      const ended = yield* Deferred.make<void>()
      yield* core.on(turnEndedEvent, () => Deferred.succeed(ended, undefined), { name: "end" })
      yield* core.on(marked, () => Effect.flatMap(Deferred.await(held), (session) => Effect.timeout(session.append(stored(noted, {})), "2 seconds")), { name: "times-its-write", wait: true })
      yield* turns.turn(id, (session) => Effect.andThen(Deferred.succeed(held, session), session.append(stored(marked, {}))))
      yield* Deferred.await(ended)
      return yield* heard
    }).pipe(Effect.timeout("3 seconds")))
    // The listener waited for its own write's announcement, behind the one it was part of: cut at listenWait, reported,
    // and the line went on.
    expect(result).toEqual([STARTED, marked.name, listenerFailedEvent.name, noted.name, ENDED])
  })

  /**
   * What an earlier version of the plugin took as an option: a bound on each call to its store, past which it gave up
   * on a write that might still commit. The plugin takes no such option now; `listenWait` is here so the object is one
   * of its options, and `storeWait` so the same test, run on that version, shows what giving up did.
   */
  const givingUp: SessionsOptions = Object.assign({ listenWait: "5 seconds" as const }, { storeWait: "20 millis" })

  test("the plugin waits for its store's answer: an append a slow store commits after a while is stored, announced and answered", async () => {
    const result = await run(Effect.gen(function* () {
      const { turns, core, storage, pause } = yield* closable(givingUp)
      const id = yield* turns.create({ owner })
      const heard = yield* Ref.make(0)
      yield* core.on(noted, () => Ref.update(heard, (count) => count + 1), { name: "counts", wait: true })
      // The store takes a while and cannot be stopped once asked: the write lands whatever its caller does.
      yield* pause((event) => event.name === noted.name ? Effect.uninterruptible(Effect.sleep("100 millis")) : Effect.void)
      const appended = yield* turns.turn(id, (session) => Effect.match(session.append(stored(noted, {})), { onFailure: (error) => error._tag, onSuccess: () => "stored" }))
      return { appended, journal: (yield* storage.read(id)).events.map((event): string => event.name), heard: yield* Ref.get(heard) }
    }))
    expect(result).toEqual({ appended: "stored", journal: [STARTED, noted.name, ENDED], heard: 1 })
  })

  test("a turn cancelled from a waiting listener of its start, on a fiber of the listener's, never runs its body once the end is in the journal, however late the store answers", async () => {
    const result = await run(Effect.gen(function* () {
      const { turns, core, after } = yield* closable(givingUp)
      const id = yield* turns.create({ owner })
      const log = yield* Ref.make<ReadonlyArray<string>>([])
      const committed = yield* Deferred.make<void>()
      const cancelled = yield* Deferred.make<string>()
      // The store keeps the end, says so, and answers its caller a while later, as a remote store may.
      yield* after((event) => event.name === ENDED
        ? Effect.andThen(Effect.andThen(Ref.update(log, (all) => [...all, "end stored"]), Deferred.succeed(committed, undefined)), Effect.sleep("100 millis"))
        : Effect.void)
      // The listener starts a cancel on a fiber of its own and returns once the end is in the journal.
      yield* core.on(turnStartedEvent, (started) => started.data.turn !== 1 ? Effect.void : Effect.andThen(
        Effect.forkDetach(Effect.flatMap(Effect.match(turns.cancel(id, started.data.turn), { onFailure: (error) => error._tag, onSuccess: String }), (answer) => Deferred.succeed(cancelled, answer))),
        Deferred.await(committed),
      ), { name: "cancels-elsewhere", wait: true })
      const opened = yield* Effect.match(turns.turn(id, () => Ref.update(log, (all) => [...all, "body"])), { onFailure: (error) => "reason" in error ? error.reason : error._tag, onSuccess: () => "ran" })
      return { opened, cancelled: yield* Deferred.await(cancelled), log: yield* Ref.get(log), outcome: yield* endOf(turns, id, 1) }
    }))
    expect(result).toEqual({ opened: "NoOpenTurn", cancelled: "true", log: ["end stored"], outcome: "cancelled" })
  })

  test("a body a cancel finds running is interrupted: nothing of it runs after the cancel, and the turn fails NoOpenTurn", async () => {
    const result = await run(Effect.gen(function* () {
      const { turns } = yield* closable()
      const id = yield* turns.create({ owner })
      const inside = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      const ranOn = yield* Ref.make(false)
      const running = yield* Effect.forkScoped(Effect.exit(turns.turn(id, (session) => Effect.gen(function* () {
        yield* session.append(stored(noted, {}))
        yield* Deferred.succeed(inside, undefined)
        yield* Deferred.await(go)
        yield* Ref.set(ranOn, true)
      }))), { startImmediately: true })
      yield* Deferred.await(inside)
      const cancelled = yield* turns.cancel(id, TurnNumber.make(1))
      yield* Deferred.succeed(go, undefined)
      const ended = yield* Effect.timeoutOption(Fiber.join(running), "1 second")
      const failure = Option.flatMap(ended, (exit) => Exit.isFailure(exit) ? Option.map(Cause.findErrorOption(exit.cause), (error) => "reason" in error ? error.reason : error._tag) : Option.none())
      return { cancelled, ended: Option.isSome(ended), failure, ranOn: yield* Ref.get(ranOn), outcome: yield* endOf(turns, id, 1) }
    }))
    expect(result).toEqual({ cancelled: true, ended: true, failure: Option.some("NoOpenTurn"), ranOn: false, outcome: "cancelled" })
  })

  test("a body interrupted by its caller reports the interruption, never NoOpenTurn, though a cancel of the turn comes as it ends", async () => {
    const result = await run(Effect.gen(function* () {
      const { turns } = yield* closable()
      const id = yield* turns.create({ owner })
      const inside = yield* Deferred.make<void>()
      const cut = yield* Deferred.make<void>()
      // The caller's interrupt reaches the body first; the body, as it is cut, has a cancel of its turn asked. Its
      // signals are inside the region its handler guards, so an interrupt that lands as it signals still runs it.
      const turning = yield* Effect.forkScoped(turns.turn(id, () => Effect.onInterrupt(Effect.andThen(Deferred.succeed(inside, undefined), Effect.never), () => Deferred.succeed(cut, undefined))), { startImmediately: true })
      yield* Deferred.await(inside)
      const cancelling = yield* Effect.forkScoped(Effect.andThen(Deferred.await(cut), turns.cancel(id, TurnNumber.make(1))), { startImmediately: true })
      yield* Fiber.interrupt(turning)
      const ended = yield* Fiber.await(turning)
      yield* Fiber.await(cancelling)
      return {
        interruptedOnly: Exit.isFailure(ended) && Cause.hasInterruptsOnly(ended.cause),
        noOpenTurn: Exit.isFailure(ended) && Option.exists(Cause.findErrorOption(ended.cause), (error) => typeof error === "object" && error !== null && "reason" in error && error.reason === "NoOpenTurn"),
      }
    }).pipe(Effect.timeout("3 seconds")))
    expect(result).toEqual({ interruptedOnly: true, noOpenTurn: false })
  })

  test("a body that never returns is interrupted by a cancel: the turn ends", async () => {
    const result = await run(Effect.gen(function* () {
      const { turns } = yield* closable()
      const id = yield* turns.create({ owner })
      const inside = yield* Deferred.make<void>()
      const running = yield* Effect.forkScoped(Effect.exit(turns.turn(id, () => Effect.andThen(Deferred.succeed(inside, undefined), Effect.never))), { startImmediately: true })
      yield* Deferred.await(inside)
      yield* turns.cancel(id, TurnNumber.make(1))
      return Option.isSome(yield* Effect.timeoutOption(Fiber.join(running), "1 second"))
    }))
    expect(result).toBe(true)
  })

  test("a cancel racing a body that returns as the cancel's end is stored either stops the body before it returned (NoOpenTurn) or leaves what the body started running, whatever the cancel's budget", async () => {
    // Budgets start at 3: under 2 or fewer, Effect's scheduler spends each budget on its own yield, and no fiber moves.
    const results = await Effect.runPromise(Effect.forEach(Array.from({ length: 298 }, (_, index) => index + 3), (budget) => Effect.scoped(Effect.gen(function* () {
      const { turns, after } = yield* closable()
      const id = yield* turns.create({ owner })
      const cut = yield* Ref.make(false)
      const endStored = yield* Deferred.make<void>()
      const inside = yield* Deferred.make<void>()
      const done = yield* Deferred.make<Exit.Exit<string, unknown>>()
      const hold = yield* Deferred.make<void>()
      yield* after((event) => event.name === ENDED ? Deferred.succeed(endStored, undefined) : Effect.void)
      // The body returns the first time it runs once the cancel's end is stored: wherever the cancel, yielding every
      // `budget` operations, is in the step that marks the turn closed and stops its body. The caller's fiber outlives
      // the turn until the check is done, so nothing the body started dies with it before.
      yield* Effect.forkScoped(Effect.flatMap(Effect.exit(turns.turn(id, () => Effect.gen(function* () {
        yield* Effect.forkChild(Effect.onInterrupt(Effect.never, () => Ref.set(cut, true)), { startImmediately: true })
        yield* Deferred.succeed(inside, undefined)
        yield* Deferred.await(endStored)
        return "returned"
      }))), (exit) => Effect.andThen(Deferred.succeed(done, exit), Deferred.await(hold))), { startImmediately: true })
      yield* Deferred.await(inside)
      const cancelling = yield* Effect.forkScoped(turns.cancel(id, TurnNumber.make(1)).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget)), { startImmediately: true })
      const ran = yield* Deferred.await(done)
      const cancelled = yield* Fiber.join(cancelling)
      const wasCut = yield* Ref.get(cut)
      yield* Deferred.succeed(hold, undefined)
      if (Exit.isSuccess(ran)) return wasCut ? `a fiber of a body that returned was cut by the cancel (${String(cancelled)}) under budget ${budget}` : "true"
      const refused = Option.exists(Cause.findErrorOption(ran.cause), (error) => typeof error === "object" && error !== null && "reason" in error && error.reason === "NoOpenTurn")
      return refused && cancelled ? "true" : `the turn ended neither returned nor NoOpenTurn under budget ${budget}`
    })), { concurrency: 1 }).pipe(Effect.timeout("30 seconds")))
    expect(results.filter((one) => one !== "true")).toEqual([])
  }, 60_000)

  test("the plugin's close publishes, in order, every event in line, its waiter answered only then", async () => {
    const slow = storedEvent("notes", "slow", { tags: ["trace"], data: Schema.Struct({}), skippable: true })
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { turns, core, close } = yield* closable({ closeWait: "20 millis", listenWait: "1 second" })
      const id = yield* turns.create({ owner })
      // What the stream is handed about the session, in its order: the hand-over itself, not a listener's word.
      const handed = yield* Effect.forkScoped(Stream.runCollect(Stream.take(Stream.filter(core.events, (event) => event.session === id), 3)), { startImmediately: true })
      const heard = Effect.map(Effect.timeoutOption(Fiber.join(handed), "1 second"), (events) => Option.match(events, { onNone: () => ["not all handed over"], onSome: (all) => Array.from(all, (event): string => event.name) }))
      const holding = yield* Deferred.make<void>()
      // A waiting listener holds the first record a while: the second waits in line behind it.
      yield* core.on(slow, () => Effect.andThen(Deferred.succeed(holding, undefined), Effect.sleep("100 millis")), { name: "slow", wait: true })
      const turnScope = yield* Scope.make()
      const session = yield* Effect.provideService(turns.open(id), Scope.Scope, turnScope)
      const first = yield* Effect.forkScoped(Effect.exit(session.append(stored(slow, {}))), { startImmediately: true })
      yield* Deferred.await(holding)
      const second = yield* Effect.forkScoped(Effect.exit(session.append(stored(noted, {}))), { startImmediately: true })
      yield* close
      const answers = [(yield* Fiber.join(first))._tag, (yield* Fiber.join(second))._tag]
      yield* Effect.exit(Scope.close(turnScope, Exit.void))
      return { answers, stream: yield* heard }
    })).pipe(Effect.timeout("3 seconds")))
    expect(result).toEqual({ answers: ["Success", "Success"], stream: [STARTED, "plugin.notes.slow", noted.name] })
  })

  test("a turn interrupted at any point never leaves its body running past its end", async () => {
    const results = await Effect.runPromise(Effect.forEach([3, 5, 8, 13], (budget) => Effect.forEach(Array.from({ length: 16 }, (_, point) => point), (point) => Effect.scoped(Effect.gen(function* () {
      const { turns, storage, pause } = yield* closable()
      const id = yield* turns.create({ owner })
      const alive = yield* Ref.make(false)
      const atEnd = yield* Ref.make(Option.none<boolean>())
      // Whether the body still runs as the end is asked of the store.
      yield* pause((event) => event.name === ENDED ? Effect.flatMap(Ref.get(alive), (running) => Ref.set(atEnd, Option.some(running))) : Effect.void)
      const running = yield* Effect.forkScoped(turns.turn(id, () => Effect.ensuring(Effect.andThen(Ref.set(alive, true), Effect.never), Ref.set(alive, false))), { startImmediately: true })
      for (let step = 0; step < point; step++) yield* Effect.yieldNow
      yield* Fiber.interrupt(running)
      const seen = yield* Ref.get(atEnd)
      // A turn whose start is stored had its end asked of the store, the body over by then; one that never opened, none.
      const started = (yield* storage.read(id)).events.some((event) => event.name === STARTED)
      const where = `after point ${point} under budget ${budget}`
      return started
        ? Option.contains(seen, false) ? "true" : Option.isNone(seen) ? `no end was asked for ${where}` : `the body ran past its end ${where}`
        : Option.isNone(seen) ? "true" : `an end with no start ${where}`
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }), { concurrency: 1 }).pipe(Effect.timeout("30 seconds")))
    expect(results.flat().filter((one) => one !== "true")).toEqual([])
  }, 60_000)

  test("a turn begun as the plugin's scope closes, at any point, either starts whole (stored and heard) or is refused before its store", async () => {
    const results = await Effect.runPromise(Effect.forEach([3, 5, 8, 13], (budget) => Effect.forEach(Array.from({ length: 16 }, (_, point) => point), (point) => Effect.scoped(Effect.gen(function* () {
      const { turns, core, storage, close } = yield* closable({ closeWait: "20 millis", listenWait: "1 second" })
      const id = yield* turns.create({ owner })
      const heard = yield* Ref.make(false)
      // A waiting listener of the start that takes a while: the close finds the start's announcement under way or in line.
      yield* core.on(turnStartedEvent, () => Effect.andThen(Effect.sleep("30 millis"), Ref.set(heard, true)), { name: "slow-start", wait: true })
      const opening = yield* Effect.forkScoped(Effect.exit(turns.turn(id, () => Effect.void)), { startImmediately: true })
      for (let step = 0; step < point; step++) yield* Effect.yieldNow
      yield* close
      const ended = yield* Effect.timeoutOption(Fiber.join(opening), "1 second")
      const started = (yield* storage.read(id)).events.some((event) => event.name === STARTED)
      const wasHeard = yield* Ref.get(heard)
      const where = `after point ${point} under budget ${budget}`
      return Option.isNone(ended) ? `hung ${where}` : started === wasHeard ? "true" : `stored ${started} and heard ${wasHeard} ${where}`
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }), { concurrency: 1 }).pipe(Effect.timeout("30 seconds")))
    expect(results.flat().filter((one) => one !== "true")).toEqual([])
  }, 60_000)

  test("a live event a decision that never returns said holds the plugin's close no longer than its bounds", async () => {
    const said = liveEvent("notes", "said", { data: Schema.Struct({}), tags: ["trace"] })
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { turns, close } = yield* closable({ closeWait: "20 millis", listenWait: "20 millis" })
      const id = yield* turns.create({ owner })
      const turnScope = yield* Scope.make()
      const session = yield* Effect.provideService(turns.open(id), Scope.Scope, turnScope)
      const saidIt = yield* Deferred.make<void>()
      // The decision says a live event, which waits in line for its lock, and never returns.
      const deciding = yield* Effect.forkScoped(session.transact(() => Effect.andThen(session.publish(said, {}), Effect.andThen(Deferred.succeed(saidIt, undefined), Effect.never))), { startImmediately: true })
      yield* Deferred.await(saidIt)
      const closed = yield* Effect.timeoutOption(close, "1 second")
      yield* Fiber.interrupt(deciding)
      yield* Effect.exit(Scope.close(turnScope, Exit.void))
      return Option.isSome(closed)
    })).pipe(Effect.timeout("3 seconds")))
    expect(result).toBe(true)
  })

  test("a create and a fork are refused once the plugin's scope is closing", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { turns, close } = yield* closable()
      const id = yield* turns.create({ owner })
      yield* turns.turn(id, () => Effect.void)
      yield* close
      const created = yield* Effect.flip(turns.create({ owner }))
      const forked = yield* Effect.flip(turns.fork(id))
      return [created, forked].map((error) => `${error._tag}${"reason" in error ? ` ${error.reason}` : ""}`)
    })).pipe(Effect.timeout("2 seconds")))
    expect(result).toEqual(["JournalStorageError Unavailable", "JournalStorageError Unavailable"])
  })

  test("a create, a fork and a note that began before the plugin's scope began to close, and reach their store while it closes, are refused and store nothing", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const paused = yield* Ref.make(false)
      const go = yield* Deferred.make<void>()
      const minted = yield* Ref.make(0)
      // Ids minted at once, until the test pauses the minting: a create or a fork then waits in it, past the plugin's checks.
      const mintId = Effect.andThen(
        Effect.flatMap(Ref.get(paused), (wait) => wait ? Deferred.await(go) : Effect.void),
        Effect.map(Ref.updateAndGet(minted, (count) => count + 1), (count) => SessionId.make(`00000000-0000-4000-8000-${String(count).padStart(12, "0")}`)),
      )
      const { turns, storage, close } = yield* closable({ closeWait: "500 millis", mintId })
      const held = yield* turns.create({ owner })
      const branched = yield* turns.create({ owner })
      yield* turns.turn(branched, () => Effect.void)
      // A turn held open keeps the close draining.
      const turnScope = yield* Scope.make()
      yield* Effect.provideService(turns.open(held), Scope.Scope, turnScope)
      yield* Ref.set(paused, true)
      const creating = yield* Effect.forkScoped(Effect.flip(turns.create({ owner })), { startImmediately: true })
      const forking = yield* Effect.forkScoped(Effect.flip(turns.fork(branched)), { startImmediately: true })
      // A note whose decision waits for the same signal: it reaches its store only then.
      const noting = yield* Effect.forkScoped(Effect.flip(turns.note(branched, () => Effect.as(Deferred.await(go), { draft: Option.some(stored(noted, {})), result: "noted" }))), { startImmediately: true })
      const closing = yield* Effect.forkScoped(close, { startImmediately: true })
      yield* Deferred.succeed(go, undefined)
      const refused = [yield* Fiber.join(creating), yield* Fiber.join(forking), yield* Fiber.join(noting)].map((error) => `${error._tag}${"reason" in error ? ` ${error.reason}` : ""}`)
      yield* Effect.exit(Scope.close(turnScope, Exit.void))
      yield* Fiber.join(closing)
      const notes = (yield* storage.read(branched)).events.filter((event) => event.name === noted.name).length
      return { refused, sessions: (yield* storage.list).length, notes }
    })).pipe(Effect.timeout("3 seconds")))
    expect(result).toEqual({ refused: ["JournalStorageError Unavailable", "JournalStorageError Unavailable", "JournalStorageError Unavailable"], sessions: 2, notes: 0 })
  })

  test("fibers a body starts live on after its turn returns, as they would on the caller's fiber: one that waits, masked, for the caller holds neither the turn's value nor its end", async () => {
    const result = await run(Effect.gen(function* () {
      const { turns, storage } = yield* closable()
      const id = yield* turns.create({ owner })
      const latch = yield* Deferred.make<void>()
      const child = yield* turns.turn(id, () => Effect.forkChild(Deferred.await(latch), { uninterruptible: true }))
      const journal = (yield* storage.read(id)).events.map((event): string => event.name)
      // Alive after the turn returned, before the caller's fiber ends.
      const alive = child.pollUnsafe() === undefined
      yield* Deferred.succeed(latch, undefined)
      return { alive, journal, ended: Exit.isSuccess(yield* Fiber.await(child)) }
    }))
    expect(result).toEqual({ alive: true, journal: [STARTED, ENDED], ended: true })
  })

  test("an append whose waiting listener still hears it as the Core closes is not answered as heard: it was never handed over", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const coreScope = yield* Scope.make()
      const core = Context.get(yield* Layer.buildWithScope(kernel(), coreScope), Core)
      const below = yield* Layer.build(Layer.provideMerge(inProcessJournal(), Layer.succeed(Core, core)))
      const turns = Context.get(yield* Layer.build(Layer.provide(sessions(), below.pipe(Layer.succeedContext))), Sessions)
      const id = yield* turns.create({ owner })
      const hearing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* core.on(noted, () => Effect.andThen(Deferred.succeed(hearing, undefined), Deferred.await(release)), { name: "hearing", wait: true })
      const turnScope = yield* Scope.make()
      const session = yield* Effect.provideService(turns.open(id), Scope.Scope, turnScope)
      const appending = yield* Effect.forkScoped(Effect.exit(session.append(stored(noted, {}))), { startImmediately: true })
      yield* Deferred.await(hearing)
      yield* Scope.close(coreScope, Exit.void)
      yield* Deferred.succeed(release, undefined)
      const appended = yield* Fiber.join(appending)
      yield* Effect.exit(Scope.close(turnScope, Exit.void))
      return { id, defect: defectOf(appended) }
    })).pipe(Effect.timeout("3 seconds")))
    expect(result.defect).toBe(`plugin.notes.noted of session ${result.id} was not handed over: the Core it was published on is closed`)
  })

  test("an append whose waiting listener fails once the Core closed under it gets the same defect, never the listener's failure", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const coreScope = yield* Scope.make()
      const core = Context.get(yield* Layer.buildWithScope(kernel(), coreScope), Core)
      const below = yield* Layer.build(Layer.provideMerge(inProcessJournal(), Layer.succeed(Core, core)))
      const turns = Context.get(yield* Layer.build(Layer.provide(sessions(), below.pipe(Layer.succeedContext))), Sessions)
      const id = yield* turns.create({ owner })
      const hearing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* core.on(noted, () => Effect.andThen(Deferred.succeed(hearing, undefined), Effect.andThen(Deferred.await(release), Effect.fail("refused"))), { name: "failing", wait: true })
      const turnScope = yield* Scope.make()
      const session = yield* Effect.provideService(turns.open(id), Scope.Scope, turnScope)
      const appending = yield* Effect.forkScoped(Effect.exit(session.append(stored(noted, {}))), { startImmediately: true })
      yield* Deferred.await(hearing)
      yield* Scope.close(coreScope, Exit.void)
      yield* Deferred.succeed(release, undefined)
      const appended = yield* Fiber.join(appending)
      yield* Effect.exit(Scope.close(turnScope, Exit.void))
      return { id, defect: defectOf(appended) }
    })).pipe(Effect.timeout("3 seconds")))
    expect(result.defect).toBe(`plugin.notes.noted of session ${result.id} was not handed over: the Core it was published on is closed`)
  })

  test("in the stock order, a session plugin over kernel(), the plugin closes while Core still takes its events", async () => {
    const appended = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const stack = yield* Scope.make()
      const built = yield* Layer.buildWithScope(Layer.provideMerge(sessions({ closeWait: "50 millis" }), Layer.provideMerge(inProcessJournal(), kernel())), stack)
      const turns = Context.get(built, Sessions)
      const id = yield* turns.create({ owner })
      const hearing = yield* Deferred.make<void>()
      // A waiting listener that holds the record: its announcement is under way when the stack closes, and the plugin's
      // close waits for it, past `listenWait`, to hand it over.
      yield* Context.get(built, Core).on(noted, () => Effect.andThen(Deferred.succeed(hearing, undefined), Effect.never), { name: "holding", wait: true })
      const session = yield* Effect.provideService(turns.open(id), Scope.Scope, yield* Scope.make())
      const appending = yield* Effect.forkScoped(Effect.exit(session.append(stored(noted, {}))), { startImmediately: true })
      yield* Deferred.await(hearing)
      yield* Scope.close(stack, Exit.void)
      return defectOf(yield* Fiber.join(appending))
    })).pipe(Effect.timeout("10 seconds")))
    // Handed over: `Core` closed after the plugin, never under it.
    expect(appended).toBe("Success")
  })

  test("a turn whose end a waiting listener still hears as the Core closes does not return as if the end were handed over", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const coreScope = yield* Scope.make()
      const core = Context.get(yield* Layer.buildWithScope(kernel(), coreScope), Core)
      const below = yield* Layer.build(Layer.provideMerge(inProcessJournal(), Layer.succeed(Core, core)))
      const turns = Context.get(yield* Layer.build(Layer.provide(sessions(), below.pipe(Layer.succeedContext))), Sessions)
      const id = yield* turns.create({ owner })
      const hearing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* core.on(turnEndedEvent, () => Effect.andThen(Deferred.succeed(hearing, undefined), Deferred.await(release)), { name: "hearing", wait: true })
      const turning = yield* Effect.forkScoped(Effect.exit(turns.turn(id, () => Effect.void)), { startImmediately: true })
      yield* Deferred.await(hearing)
      yield* Scope.close(coreScope, Exit.void)
      yield* Deferred.succeed(release, undefined)
      return { id, defect: defectOf(yield* Fiber.join(turning)) }
    })).pipe(Effect.timeout("3 seconds")))
    expect(result.defect).toBe(`core.session.turn.ended of session ${result.id} was not handed over: the Core it was published on is closed`)
  })

  test("a fiber a body starts that never ends is interrupted when its caller's fiber ends, which it does not hold", async () => {
    let cut = false
    const alive = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { turns } = yield* closable()
      const id = yield* turns.create({ owner })
      const child = yield* turns.turn(id, () => Effect.forkChild(Effect.onInterrupt(Effect.never, () => Effect.sync(() => { cut = true })), { startImmediately: true }))
      // Alive after the turn returned, before the caller's fiber ends.
      return child.pollUnsafe() === undefined && !cut
    })).pipe(Effect.timeout("3 seconds")))
    expect({ alive, cut }).toEqual({ alive: true, cut: true })
  })

  test("a live event a detached fiber of a decision says at once, preempted anywhere while its turn runs on to its end, is handed over before the end or refused", async () => {
    const said = liveEvent("notes", "said", { data: Schema.Struct({}), tags: ["trace"] })
    // The child is preempted every few operations; the turn, around it, runs on far longer between yields.
    const results = await Effect.runPromise(Effect.forEach(Array.from({ length: 38 }, (_, index) => index + 3), (budget) => Effect.scoped(Effect.gen(function* () {
      const { turns, core } = yield* closable()
      const id = yield* turns.create({ owner })
      const heard = yield* everythingOf(core, id)
      const answered = yield* Deferred.make<string>()
      yield* turns.turn(id, (session) => session.transact(() => Effect.as(Effect.forkDetach(
        Effect.flatMap(Effect.match(session.publish(said, {}), { onFailure: (error) => error._tag === "SessionRefused" ? error.reason : error._tag, onSuccess: () => "said" }), (answer) => Deferred.succeed(answered, answer)).pipe(
          Effect.provideService(Scheduler.MaxOpsBeforeYield, budget),
        ),
        { startImmediately: true },
      ), { draft: Option.none<StoredDraft>(), result: "decided" })))
      const answer = yield* Deferred.await(answered)
      yield* Effect.sleep("5 millis")
      const names = yield* heard
      const end = names.indexOf(ENDED)
      const at = names.indexOf(said.name)
      const fine = answer === "said" ? at >= 0 && at < end : answer === "NoOpenTurn" && at < 0
      return fine ? "in order" : `${answer}: ${names.join(", ")} under the child's budget ${budget}`
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 100_000), Effect.timeoutOption("3 seconds"), Effect.map(Option.getOrElse(() => `hung under the child's budget ${budget}`)))), { concurrency: 1 }))
    expect(results.filter((one) => one !== "in order")).toEqual([])
  }, 60_000)

  test("a decision of one session that transacts on another, on the same fiber, is still its own session's: what it says there is not held behind its own lock", async () => {
    const said = liveEvent("notes", "said", { data: Schema.Struct({}), tags: ["trace"] })
    const result = await run(Effect.gen(function* () {
      const { turns } = yield* closable()
      const a = yield* turns.create({ owner })
      const b = yield* turns.create({ owner })
      const other = yield* Effect.provideService(turns.open(b), Scope.Scope, yield* Effect.scope)
      return yield* turns.turn(a, (session) => session.transact(() => Effect.gen(function* () {
        yield* other.transact(() => Effect.succeed({ draft: Option.some(stored(noted, {})), result: "noted" }))
        yield* session.publish(said, {})
        return { draft: Option.none<StoredDraft>(), result: "decided" }
      })))
    }))
    expect(result.result).toBe("decided")
  })

  test("a waiting listener that waits for a worker the body started, whose write is in line behind the listener's event, is waited for listenWait at most", async () => {
    const result = await run(Effect.gen(function* () {
      const { turns, core } = yield* closable({ listenWait: "150 millis" })
      const id = yield* turns.create({ owner })
      const heard = yield* everythingOf(core, id)
      const go = yield* Deferred.make<void>()
      const workerDone = yield* Deferred.make<string>()
      // The listener tells the worker to write, and waits for it.
      yield* core.on(marked, () => Effect.andThen(Deferred.succeed(go, undefined), Deferred.await(workerDone)), { name: "waits-for-worker", wait: true })
      yield* turns.turn(id, (session) => Effect.gen(function* () {
        // A worker the body started before its record, which writes to the turn when it is told to.
        yield* Effect.forkScoped(Effect.andThen(Deferred.await(go), Effect.flatMap(Effect.exit(session.append(stored(noted, {}))), (exit) => Deferred.succeed(workerDone, exit._tag))))
        yield* session.append(stored(marked, {}))
        yield* Deferred.await(workerDone)
      }))
      return { worker: yield* Deferred.await(workerDone), stream: yield* heard }
    }))
    expect(result.worker).toBe("Success")
    expect(result.stream.filter((name) => name !== listenerFailedEvent.name)).toEqual([STARTED, marked.name, noted.name, ENDED])
  })
})

describe("a session's header", () => {
  test("is stamped with the time it was created at, and the sessions are listed by it", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns] } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const before = yield* Clock.currentTimeMillis
      const first = yield* turns.create({ owner })
      const second = yield* turns.create({ owner, parent: first })
      const listed = yield* turns.list
      return { fresh: listed.every((header) => header.createdAt >= before && header.format === JOURNAL_FORMAT), ids: Arr.sort(listed.map((header): string => header.id), Order.String), expected: Arr.sort([first, second].map(String), Order.String), parents: listed.filter((header) => header.parent === first).length }
    }))
    expect(result.fresh).toBe(true)
    expect(result.ids).toEqual(result.expected)
    expect(result.parents).toBe(1)
  })
})

describe("a session's id", () => {
  test("is a version 4 UUID from the platform's random source, a new one each time", async () => {
    const ids = await run(Effect.gen(function* () {
      const { plugins: [turns] } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      return (yield* Effect.forEach(Array.from({ length: 8 }), () => turns.create({ owner }), { concurrency: 1 })).map(String)
    }))
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(new Set(ids).size).toBe(8)
  })

  test("is the one the plugin was told to mint, when it was told how", async () => {
    const result = await run(Effect.gen(function* () {
      const minted = yield* Ref.make(0)
      const mintId = Effect.map(Ref.updateAndGet(minted, (count) => count + 1), (count) => SessionId.make(`session-${count}`))
      const below = yield* Layer.build(Layer.provideMerge(sessions({ mintId }), Layer.provideMerge(inProcessJournal(), kernel())))
      const turns = Context.get(below, Sessions)
      const ids = [yield* turns.create({ owner }), yield* turns.create({ owner })]
      return { ids: ids.map(String), turn: yield* turns.turn(SessionId.make("session-2"), (session) => Effect.succeed(Number(session.turn))) }
    }))
    expect(result.ids).toEqual(["session-1", "session-2"])
    expect(result.turn).toBe(1)
  })
})

describe("what a session refuses to store or to open", () => {
  test("a value `stored` did not make from a definition `storedEvent` made is refused with NotADraft, and the turn goes on", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const refusals = yield* turns.turn(id, (session) => Effect.gen(function* () {
        const copy = yield* Effect.flip(session.append({ ...stored(noted, {}) }))
        const changed = yield* Effect.flip(session.append({ ...stored(noted, {}), skippable: false }))
        // A definition written by hand could declare a tag no part reads by: what `stored` makes of it is no record.
        const byHand = yield* Effect.flip(session.append(stored({ kind: "stored", name: noted.name, data: Schema.Struct({}), skippable: true, tags: noted.tags }, {})))
        yield* session.append(stored(noted, {}))
        return [copy, changed, byHand].map((refusal) => refusal._tag === "SessionRefused" ? `${refusal.reason}: ${refusal.message}` : refusal._tag)
      }))
      return { refusals, names: yield* names(id) }
    }))
    const message = "NotADraft: this value is not a record `stored(definition, data)` made from a definition `storedEvent` made: build a record with `stored`, or with `userMessage`, `assistantMessage` or `toolResult`, never by hand or as a copy"
    expect(result.refusals).toEqual([message, message, message])
    expect(result.names).toEqual([STARTED, "plugin.notes.noted", ENDED])
  })

  test("a journal written in another format is read as it is, and no turn opens on it: nothing is stored", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], storage, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = SessionId.make("from-a-later-kernel")
      yield* storage.create({ id, owner, createdAt: 1, format: JOURNAL_FORMAT + 1 })
      const ran = yield* Ref.make(false)
      const told = (refusal: { readonly _tag: string; readonly reason?: string }) => refusal.reason ?? refusal._tag
      const turned = yield* Effect.flip(turns.turn(id, () => Ref.set(ran, true)))
      const opened = yield* Effect.flip(Effect.scoped(turns.open(id)))
      const read = yield* turns.read(id)
      return { turned: told(turned), opened: told(opened), ran: yield* Ref.get(ran), format: read.header.format, names: yield* names(id) }
    }))
    expect(result).toEqual({ turned: "FormatMismatch", opened: "FormatMismatch", ran: false, format: JOURNAL_FORMAT + 1, names: [] })
  })
})

describe("a live event published through the open session", () => {
  const glanced = liveEvent("notes", "glanced", { tags: ["trace"], data: Schema.Struct({ at: Schema.String }) })

  test("is about its session and turn, reaches Core's listeners and stream, and is stored nowhere", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const heard = yield* Ref.make<ReadonlyArray<string>>([])
      yield* core.on(glanced, (event) => Ref.update(heard, (all) => [...all, `${event.session === id ? "this session" : "another"} turn ${event.turn ?? "none"} at ${event.data.at}`]), { name: "watch", wait: true })
      yield* turns.turn(id, (session) => session.publish(glanced, { at: "the first step" }))
      yield* turns.turn(id, (session) => session.publish(glanced, { at: "the second turn" }))
      return { heard: yield* Ref.get(heard), names: yield* names(id) }
    }))
    expect(result.heard).toEqual(["this session turn 1 at the first step", "this session turn 2 at the second turn"])
    expect(result.names).toEqual([STARTED, ENDED, STARTED, ENDED])
  })

  test("is refused with NoOpenTurn once its turn closed, and a waiting listener that fails fails the publish", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const kept = yield* turns.turn(id, (session) => Effect.succeed(session))
      const late = yield* Effect.flip(kept.publish(glanced, { at: "too late" }))
      yield* core.on(glanced, () => Effect.fail(new JournalStorageError({ reason: "Unavailable", message: "the watcher broke" })), { name: "watch", wait: true })
      const failed = yield* turns.turn(id, (session) => Effect.flip(session.publish(glanced, { at: "watched" })))
      return [late, failed].map((failure) => failure._tag === "SessionRefused" ? failure.reason : `${failure._tag} of ${failure.listener}`)
    }))
    expect(result).toEqual(["NoOpenTurn", "ListenerFailed of watch"])
  })

  test("an unclaimed instance reclaims a locally held turn after another writer closes it, and session.turn records its actual outcome", async () => {
    const spans: Array<Tracer.NativeSpan> = []
    const builtTracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      },
    })
    const result = await run(Effect.gen(function* () {
      const { plugins: [first, second] } = yield* over(2)
      if (first === undefined || second === undefined) return yield* Effect.die("expected two session plugins")
      const id = yield* first.create({ owner })
      const started = yield* Deferred.make<void>()
      const held = yield* Deferred.make<void>()
      const fiber = yield* Effect.forkChild(
        first.turn(id, () => Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(held))).pipe(Effect.withTracer(builtTracer)),
      )
      yield* Deferred.await(started)
      // Another writer recovers/closes the open turn in the shared journal while `first` still holds its local fiber.
      yield* second.recover(id)
      const nextTurn = yield* first.turn(id, (open) => Effect.succeed(Number(open.turn)))
      yield* Fiber.interrupt(fiber)
      // A turn cancelled through `cancel` records "interrupted" on `session.turn`, not "failed" from `NoOpenTurn`.
      const cancelStarted = yield* Deferred.make<void>()
      const cancelled = yield* Effect.forkChild(
        Effect.exit(first.turn(id, () => Effect.andThen(Deferred.succeed(cancelStarted, undefined), Effect.never)).pipe(Effect.withTracer(builtTracer))),
      )
      yield* Deferred.await(cancelStarted)
      yield* first.cancel(id, TurnNumber.make(3))
      yield* Fiber.join(cancelled)
      return nextTurn
    }))
    expect(result).toBe(2)
    expect(spans.filter((span) => span.name === "session.turn").map((span) => span.attributes.get("efferent.outcome"))).toEqual([
      "abandoned",
      "interrupted",
    ])
  })
})
