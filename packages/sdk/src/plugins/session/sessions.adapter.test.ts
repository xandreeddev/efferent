import { describe, expect, test } from "bun:test"
import { Array as Arr, Clock, Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Order, Ref, Scheduler, Schema, Stream } from "effect"
import type { Scope } from "effect"
import { TestClock } from "effect/testing"
import { Core, JOURNAL_FORMAT, kernel, listenerFailedEvent, liveEvent, Owner, Seq, SessionId, SessionRefused, Sessions, JournalStorage, JournalStorageError, stored, storedEvent, turnEnded, turnEndedEvent, turnStarted, turnStartedEvent, TurnNumber } from "@xandreed/core"
import type { Admit, StoredDraft, TurnOutcome } from "@xandreed/core"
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
    read: (id, from) => Effect.flatMap(real.read(id, from), (journal) => Effect.as(Effect.flatten(Ref.get(reading)), journal)),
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
      // A background listener opens turn 2 on hearing turn 1's end, and waits in it for a cancel.
      yield* core.on(turnEndedEvent, (ended) => ended.data.turn === 1
        ? Effect.exit(turns.turn(id, (session) => Effect.andThen(Deferred.succeed(opened, undefined), Effect.timeoutOption(session.closed, "1 second")))).pipe(Effect.flatMap((exit) => Deferred.done(closed, exit)))
        : Effect.void, { name: "follower" })
      yield* turns.turn(id, () => Effect.void)
      yield* Deferred.await(opened)
      const cancelled = yield* turns.cancel(id, TurnNumber.make(2))
      const outcome = yield* Deferred.await(closed)
      return { budget, cancelled, outcome, ends: yield* Ref.get(ends) }
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }))
    expect(results).toEqual(budgets.map((budget) => ({ budget, cancelled: true, outcome: Option.some({ _tag: "Interrupted", cancelled: true }), ends: 1 })))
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
  /** The next end of a turn as the stream hands it over, read from now: the session is free once it is there. */
  const endOnStream = (core: Context.Service.Shape<typeof Core>) =>
    Effect.forkScoped(Stream.runHead(Stream.filter(core.events, (event) => event.name === ENDED)), { startImmediately: true })

  test("interrupted while its store, which has committed, still keeps it waiting: the turn's end is stored after it, and the next turn opens", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core, after, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const committed = yield* Deferred.make<void>()
      // The noted record is stored, and then the store keeps its caller waiting, as a remote store may before it answers.
      yield* after((event) => event.name === noted.name ? Effect.andThen(Deferred.succeed(committed, undefined), Effect.never) : Effect.void)
      const handed = yield* endOnStream(core)
      const running = yield* Effect.forkChild(turns.turn(id, (session) => session.append(stored(noted, {}))))
      yield* Deferred.await(committed)
      yield* Fiber.interrupt(running)
      const stored_ = yield* names(id)
      yield* after(acknowledged)
      const announced = yield* Effect.timeoutOption(Fiber.join(handed), "1 second")
      const next = yield* Effect.exit(turns.turn(id, (session) => Effect.succeed(Number(session.turn))))
      return { stored: stored_, announced: Option.isSome(announced), next, names: yield* names(id) }
    }))
    expect(result.stored).toEqual([STARTED, noted.name, ENDED])
    expect(result.announced).toBe(true)
    expect(result.next).toMatchObject({ _tag: "Success", value: 2 })
    expect(result.names).toEqual([STARTED, noted.name, ENDED, STARTED, ENDED])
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
    expect(result.late).toMatchObject({ _tag: "SessionRefused", reason: "NoOpenTurn" })
    expect(result.late.message).toMatch(/^turn 1 of session .+ is no longer open in the journal: another writer closed it$/)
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

describe("the close of a turn whose listeners hold a record and its end", () => {
  test("is bounded by one closeWait for the whole close, not one for each wait: the end is handed over, the session freed and the next turn opens", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1, { closeWait: "500 millis" })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const scope = yield* Effect.scope
      const holding = yield* Deferred.make<void>()
      // Waiting listeners that never let go: one of a record of the body, still being announced when the turn closes, and one of the end.
      yield* core.on(noted, () => Effect.andThen(Deferred.succeed(holding, undefined), Effect.never), { name: "record holder", wait: true })
      yield* core.on(turnEndedEvent, () => Effect.never, { name: "end holder", wait: true })
      const handed = yield* Effect.forkScoped(Stream.runHead(Stream.filter(core.events, (event) => event.name === ENDED)), { startImmediately: true })
      const took = yield* Effect.scoped(Effect.gen(function* () {
        const session = yield* turns.open(id)
        yield* Effect.forkIn(session.append(stored(noted, {})), scope, { startImmediately: true })
        yield* Deferred.await(holding)
        return yield* Clock.currentTimeMillis
      })).pipe(Effect.flatMap((closing) => Effect.map(Clock.currentTimeMillis, (closed) => closed - closing)))
      const ended = yield* Effect.timeoutOption(Fiber.join(handed), "1 second")
      const next = yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn)))
      return { within: took < 800, ended: Option.isSome(Option.flatten(ended)), next }
    }))
    expect(result).toEqual({ within: true, ended: true, next: 2 })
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
    expect(result.closed).toEqual(Option.some(CANCELLED))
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
      // The next turn opens and stays open while the first one's body returns and its scope closes.
      const second = yield* turns.open(id)
      yield* Deferred.succeed(go, undefined)
      yield* Fiber.join(first)
      const third = yield* Effect.flip(turns.turn(id, () => Effect.void))
      return { cancelled, second: Number(second.turn), third: third._tag === "SessionRefused" ? third.reason : third._tag, heard: yield* heard, after: yield* names(id) }
    }))
    expect(result.cancelled).toBe(true)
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
      return yield* turns.turn(id, (session) => Effect.andThen(turns.cancel(id, session.turn), Effect.flip(session.publish(progress, {}))))
    }))
    expect(result).toMatchObject({ _tag: "SessionRefused", reason: "NoOpenTurn" })
  })

  test("is not cancelled by a waiting listener of its start, which the start's announcement still holds: busy, and the start is heard once", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core, names } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const starts = yield* Ref.make(0)
      const refused = yield* Deferred.make<string>()
      yield* core.on(turnStartedEvent, () => Ref.update(starts, (count) => count + 1), { name: "starts", wait: true })
      yield* core.on(turnStartedEvent, (started) => Effect.flatMap(Effect.flip(turns.cancel(id, started.data.turn)), (error) =>
        Deferred.succeed(refused, error._tag === "SessionRefused" ? error.reason : error._tag)), { name: "canceller", wait: true })
      const value = yield* turns.turn(id, (session) => Effect.as(session.append(stored(noted, {})), "done"))
      return { value, refused: yield* Deferred.await(refused), starts: yield* Ref.get(starts), after: yield* names(id) }
    }))
    expect(result).toEqual({ value: "done", refused: "SessionBusy", starts: 1, after: [STARTED, noted.name, ENDED] })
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
      yield* Fiber.join(first)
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
      yield* core.on(noted, (record) => Effect.asVoid(turns.cancel(id, record.turn)), { name: "canceller", wait: true })
      const body = yield* Effect.exit(turns.turn(id, (session) => session.append(stored(noted, {}))))
      yield* Ref.set(order, Array.from(yield* Fiber.join(handed), (event): string => event.name))
      return { order: yield* Ref.get(order), body: body._tag, next: yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn))) }
    }))
    expect(result).toEqual({ order: [STARTED, noted.name, ENDED], body: "Success", next: 2 })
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

  test("cancelled while it opens by a cancel whose end the store refuses, keeps its start: heard before the body's record, once, at any point, wherever the plugin is preempted", async () => {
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
      yield* Effect.exit(turns.cancel(id, TurnNumber.make(1)))
      yield* fault(through)
      yield* Deferred.succeed(go, undefined)
      // A turn that found the session claimed by the cancel did not open, and nothing of it is heard.
      const opened = (yield* Fiber.await(turn))._tag === "Success"
      const all = yield* Ref.get(heard)
      return all.join(", ") === (opened ? [STARTED, noted.name, ENDED] : []).join(", ") ? "kept" : `${all.join(", ")} after point ${point} under budget ${budget}`
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }).pipe(Effect.timeout("20 seconds")))
    expect(results.filter((one) => one !== "kept")).toEqual([])
  })

  test("cancelled by a caller cut short at any point, never leaves the session held, wherever the plugin is preempted", async () => {
    const budgets = [3, 5, 8, 13, 21, 34]
    const points = Array.from({ length: 12 }, (_, index) => index)
    const results = await run(Effect.forEach(budgets.flatMap((budget) => points.map((point) => [budget, point] as const)), ([budget, point]) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], core, storage } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      // Another writer's turn, open in the store: a cancel of it claims the session here while it runs.
      yield* storage.append(id, Seq.make(0), TurnNumber.make(1), turnStarted(TurnNumber.make(1)))
      const ended = yield* Effect.forkScoped(Stream.runHead(Stream.filter(core.events, (event) => event.name === ENDED)), { startImmediately: true })
      const cancelling = yield* Effect.forkScoped(turns.cancel(id, TurnNumber.make(1)))
      for (let step = 0; step < point; step++) yield* Effect.yieldNow
      yield* Fiber.interrupt(cancelling)
      const stored = (yield* storage.read(id)).events.some((event) => event.name === ENDED)
      if (stored) yield* Effect.timeoutOption(Fiber.join(ended), "1 second")
      const recovered = yield* Effect.exit(turns.recover(id))
      return recovered._tag === "Success" ? "free" : `held after point ${point} under budget ${budget}`
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }).pipe(Effect.timeout("20 seconds")))
    expect(results.filter((one) => one !== "free")).toEqual([])
  })

  test("cancelled while it opens, at any point, has its start heard once at most and its end once, wherever the plugin is preempted", async () => {
    const budgets = [3, 5, 8, 13, 21, 34]
    const points = Array.from({ length: 12 }, (_, index) => index)
    const results = await run(Effect.forEach(budgets.flatMap((budget) => points.map((point) => [budget, point] as const)), ([budget, point]) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], core } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const heard = yield* Ref.make<ReadonlyArray<string>>([])
      yield* Effect.forEach([turnStartedEvent, turnEndedEvent], (definition) => core.on(definition, (event) => Ref.update(heard, (all) => [...all, event.name]), { name: "heard", wait: true }), { concurrency: 1, discard: true })
      const go = yield* Deferred.make<void>()
      const turn = yield* Effect.forkScoped(turns.turn(id, () => Deferred.await(go)))
      for (let step = 0; step < point; step++) yield* Effect.yieldNow
      yield* Effect.exit(turns.cancel(id, TurnNumber.make(1)))
      yield* Deferred.succeed(go, undefined)
      yield* Fiber.await(turn)
      const all = yield* Ref.get(heard)
      const starts = all.filter((name) => name === STARTED).length
      const ends = all.filter((name) => name === ENDED).length
      return starts <= 1 && ends === starts ? "once" : `${starts} starts and ${ends} ends after point ${point} under budget ${budget}`
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }).pipe(Effect.timeout("20 seconds")))
    expect(results.filter((one) => one !== "once")).toEqual([])
  })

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
        return { outcome: outcome._tag, next: next._tag === "Success" ? next.value : "refused" }
      }), { startImmediately: true })
      yield* Deferred.await(inside)
      yield* Effect.forkScoped(turns.cancel(id, TurnNumber.make(1)), { startImmediately: true })
      return { budget, ...(yield* Fiber.join(host)) }
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }))
    expect(results).toEqual(budgets.map((budget) => ({ budget, outcome: "Interrupted", next: 2 })))
  })

  test("recovered by a caller cut short at any point, never leaves the session held, wherever the plugin is preempted", async () => {
    const budgets = [3, 5, 8, 13, 21, 34]
    const points = Array.from({ length: 12 }, (_, index) => index)
    const results = await run(Effect.forEach(budgets.flatMap((budget) => points.map((point) => [budget, point] as const)), ([budget, point]) => Effect.scoped(Effect.gen(function* () {
      const { plugins: [turns], storage } = yield* over(1)
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      yield* storage.append(id, Seq.make(0), TurnNumber.make(1), turnStarted(TurnNumber.make(1)))
      const recovering = yield* Effect.forkScoped(turns.recover(id))
      for (let step = 0; step < point; step++) yield* Effect.yieldNow
      yield* Fiber.interrupt(recovering)
      // A recovery gives its claim back on every way out: one asked again is never refused as busy here.
      const again = yield* Effect.exit(turns.recover(id))
      return again._tag === "Success" ? "free" : `held after point ${point} under budget ${budget}`
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }).pipe(Effect.timeout("20 seconds")))
    expect(results.filter((one) => one !== "free")).toEqual([])
  })

  test("cancelled by its own plugin after another plugin over the store closed it, completes its closed with that end at once, with no write", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [writer, other] } = yield* over(2)
      if (writer === undefined || other === undefined) return yield* Effect.die("no session plugins")
      const id = yield* writer.create({ owner })
      return yield* writer.turn(id, (session) => Effect.gen(function* () {
        const theirs = yield* other.cancel(id, session.turn)
        const mine = yield* writer.cancel(id, session.turn)
        return { theirs, mine, closed: yield* Effect.timeoutOption(session.closed, "1 second") }
      }))
    }))
    expect(result).toEqual({ theirs: true, mine: false, closed: Option.some({ _tag: "Interrupted", cancelled: true }) })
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
      yield* turns.turn(id, (session) => Effect.andThen(turns.cancel(id, session.turn), session.closed))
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
      const admit: Admit = (start, admission) => Effect.onExit(start, (exit) => Ref.update(tries, (all) => [...all, `turn ${admission.turn}: ${Exit.isSuccess(exit) ? "stored" : "failed"}`]))
      const { plugins: [turns], taken, names } = yield* over(1, { admit })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      yield* taken(STARTED, 1, note)
      const turn = yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn)))
      return { turn, tries: yield* Ref.get(tries), names: yield* names(id) }
    }))
    expect(result).toEqual({ turn: 1, tries: ["turn 1: failed", "turn 1: stored"], names: [noted.name, STARTED, ENDED] })
  })

  test("refused, refuses the turn as NotAdmitted in the host's words: its body never runs, nothing is stored, and the session is free", async () => {
    const result = await run(Effect.gen(function* () {
      const open = yield* Ref.make(false)
      const admit: Admit = (start) => Effect.andThen(
        Effect.flatMap(Ref.get(open), (yes) => yes ? Effect.void : Effect.fail(new SessionRefused({ reason: "NotAdmitted", message: "no turn is left this month" }))),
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
        ? Effect.fail(new SessionRefused({ reason: "NotAdmitted", message: "the count went over as the start was stored" }))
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
  /**
   * A turn of `holder` that appends, waits for `go`, then tries to append again: what came of it and, for a write that
   * was refused, what its closed gave, which must have completed by then (the test's bound cuts a wait that never ends).
   */
  const holding = (holder: Context.Service.Shape<typeof Sessions>, id: SessionId) => Effect.gen(function* () {
    const inside = yield* Deferred.make<void>()
    const go = yield* Deferred.make<void>()
    const fiber = yield* Effect.forkScoped(holder.turn(id, (session) => Effect.gen(function* () {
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
    expect(result.held).toEqual({ late: "NoOpenTurn", closed: { _tag: "Abandoned" } })
    expect(result.names).toEqual([STARTED, noted.name, ENDED, STARTED, ENDED])
    expect(result.ends).toEqual([{ turn: 1, outcome: { _tag: "Abandoned" } }, { turn: 2, outcome: { _tag: "Completed" } }])
  })

  test("found past it by its holder's own write, frees its session for the same plugin's next turn while the holder's body still runs: its end heard once, and the holder's close doing nothing", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], core, names } = yield* over(1, { claim })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const heard = yield* Ref.make<ReadonlyArray<unknown>>([])
      yield* core.on(turnEndedEvent, (ended) => Ref.update(heard, (all) => [...all, ended.data]), { name: "ends", wait: true })
      const id = yield* turns.create({ owner })
      const refused = yield* Deferred.make<string>()
      const go = yield* Deferred.make<void>()
      const holder = yield* Effect.forkScoped(turns.turn(id, (session) => Effect.gen(function* () {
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
    expect(result.closed).toEqual({ _tag: "Abandoned" })
    expect(result.names).toEqual([STARTED, noted.name, ENDED, STARTED, ENDED])
    expect(result.heard).toEqual([{ turn: 1, outcome: { _tag: "Abandoned" } }, { turn: 2, outcome: { _tag: "Completed" } }])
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

  test("is not renewed by the holder's writes: a turn that writes every half minute is past it a minute after its start", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], storage } = yield* over(1, { claim })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const writes = yield* turns.turn(id, (session) => Effect.gen(function* () {
        const first = yield* session.append(stored(noted, {})).pipe(Effect.as("stored"))
        yield* TestClock.adjust("30 seconds")
        const second = yield* session.append(stored(noted, {})).pipe(Effect.as("stored"))
        yield* TestClock.adjust("30 seconds")
        const third = yield* session.append(stored(noted, {})).pipe(Effect.as("stored"), Effect.catchTag("SessionRefused", (refused) => Effect.succeed(refused.reason)))
        return [first, second, third]
      }))
      return { writes, last: (yield* storage.read(id)).events.at(-1)?.data }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.writes).toEqual(["stored", "stored", "NoOpenTurn"])
    expect(result.last).toEqual({ turn: 1, outcome: { _tag: "Abandoned" } })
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
      const held = yield* turns.turn(id, (session) => Effect.gen(function* () {
        yield* session.append(stored(noted, {}))
        // The store takes its time with the next append: a minute passes before it stores it.
        yield* pause((event) => event.name === noted.name ? Effect.andThen(TestClock.adjust("1 minute"), pause(atOnce)) : Effect.void)
        const late = yield* session.append(stored(noted, {})).pipe(Effect.as("stored"), Effect.catchTag("SessionRefused", (refused) => Effect.succeed(refused.reason)))
        return { late, closed: yield* session.closed }
      }))
      const events = (yield* storage.read(id)).events
      return { held, names: events.map((event): string => event.name), past: pastItsClaim(events, 1), last: events.at(-1)?.data }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.held).toEqual({ late: "NoOpenTurn", closed: { _tag: "Abandoned" } })
    expect(result.names).toEqual([STARTED, noted.name, ENDED])
    expect(result.past).toEqual([])
    expect(result.last).toEqual({ turn: 1, outcome: { _tag: "Abandoned" } })
  })

  test("a check-then-append whose decision takes it past it stores nothing of the decision: the turn is ended as abandoned", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], storage } = yield* over(1, { claim })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const held = yield* turns.turn(id, (session) => Effect.gen(function* () {
        const late = yield* session.transact(() => Effect.as(TestClock.adjust("2 minutes"), { draft: Option.some(stored(noted, {})), result: "decided" })).pipe(
          Effect.as("stored"),
          Effect.catchTag("SessionRefused", (refused) => Effect.succeed(refused.reason)),
        )
        return { late, closed: yield* session.closed }
      }))
      const events = (yield* storage.read(id)).events
      return { held, names: events.map((event): string => event.name), past: pastItsClaim(events, 1) }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.held).toEqual({ late: "NoOpenTurn", closed: { _tag: "Abandoned" } })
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

  test("past it, taken by another plugin that ran the next turn to its end, frees the session for the holder's own next turn while its body still waits: its closed completes and its next write is refused", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [holder, next], names } = yield* over(2, { claim })
      if (holder === undefined || next === undefined) return yield* Effect.die("no session plugins")
      const id = yield* holder.create({ owner })
      const inside = yield* Deferred.make<void>()
      const body = yield* Effect.forkScoped(holder.turn(id, (session) => Effect.gen(function* () {
        yield* Deferred.succeed(inside, undefined)
        const closed = yield* session.closed
        const late = yield* session.append(stored(noted, {})).pipe(Effect.as("stored"), Effect.catchTag("SessionRefused", (refused) => Effect.succeed(refused.reason)))
        return { closed, late }
      })), { startImmediately: true })
      yield* Deferred.await(inside)
      yield* TestClock.adjust("1 minute")
      const second = yield* next.turn(id, (session) => Effect.succeed(Number(session.turn)))
      const third = yield* holder.turn(id, (session) => Effect.succeed(Number(session.turn)))
      return { second, third, held: yield* Fiber.join(body), names: yield* names(id) }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.second).toBe(2)
    expect(result.third).toBe(3)
    expect(result.held).toEqual({ closed: { _tag: "Abandoned" }, late: "NoOpenTurn" })
    expect(result.names).toEqual([STARTED, ENDED, STARTED, ENDED, STARTED, ENDED])
  })

  test("past it, closed by another writer as its holder's next turn closes it too, frees the session for that turn: the holder takes the other's end as its own", async () => {
    const result = await run(Effect.gen(function* () {
      const { plugins: [turns], taken, names } = yield* over(1, { claim })
      if (turns === undefined) return yield* Effect.die("no session plugin")
      const id = yield* turns.create({ owner })
      const inside = yield* Deferred.make<void>()
      const body = yield* Effect.forkScoped(turns.turn(id, (session) => Effect.gen(function* () {
        yield* Deferred.succeed(inside, undefined)
        const closed = yield* session.closed
        const late = yield* session.append(stored(noted, {})).pipe(Effect.as("stored"), Effect.catchTag("SessionRefused", (refused) => Effect.succeed(refused.reason)))
        return { closed, late }
      })), { startImmediately: true })
      yield* Deferred.await(inside)
      yield* TestClock.adjust("1 minute")
      // Another writer stores the turn's end as abandoned at the place the holder's own end of it was to take.
      yield* taken(ENDED, 1, (turn) => turnEnded(turn, { _tag: "Abandoned" }))
      const next = yield* turns.turn(id, (session) => Effect.succeed(Number(session.turn)))
      return { next, held: yield* Fiber.join(body), names: yield* names(id) }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.next).toBe(2)
    expect(result.held).toEqual({ closed: { _tag: "Abandoned" }, late: "NoOpenTurn" })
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
      const late = yield* turns.turn(id, (session) => Effect.gen(function* () {
        yield* TestClock.adjust("1 minute")
        return yield* session.append(stored(noted, {})).pipe(Effect.as("stored"), Effect.catchTag("SessionRefused", (refused) => Effect.succeed(refused.reason)))
      }))
      const noteTurn = yield* Deferred.await(heardNote)
      return { late, noteTurn, names: yield* names(id) }
    }).pipe(Effect.provide(TestClock.layer())))
    expect(result.late).toBe("NoOpenTurn")
    expect(result.noteTurn).toBe(2)
    expect(result.names).toEqual([STARTED, ENDED, noted.name])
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
    expect(result).toEqual({ _tag: "Abandoned" })
  })

  test("of no time, or of a time that never ends, dies where the layer is built", async () => {
    const built = (holdFor: Duration.Input) => Effect.runPromiseExit(Effect.scoped(Layer.build(sessions({ claim: { holdFor } }).pipe(Layer.provide(Layer.provideMerge(inProcessJournal(), kernel()))))))
    const exits = await Promise.all([built(0), built(Duration.infinity), built("1 minute")])
    expect(exits.map((exit) => Exit.isFailure(exit) && Exit.hasDies(exit))).toEqual([true, true, false])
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
})
