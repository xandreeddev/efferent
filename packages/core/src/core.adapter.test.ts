import { describe, expect, test } from "bun:test"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Ref, Result, Scheduler, Schema, Scope, Stream } from "effect"
import { kernel, makeCore, waitingDelivery } from "./core.adapter.js"
import { Core } from "./core.port.js"
import { announced, dataOf, live, liveEvent, stored, storedEvent } from "./event.entity.functions.js"
import type { KernelEvent } from "./event.entity.js"
import { Seq, SessionId, TurnNumber } from "./ids.entity.js"
import { listenerFailed } from "./vocabulary.entity.functions.js"
import { listenerFailedEvent } from "./vocabulary.entity.js"
import { ListenerFailed } from "./event.entity.js"

const origin = { id: SessionId.make("s-1"), turn: TurnNumber.make(1) }
const ticked = liveEvent("clock", "ticked", { tags: ["trace"], data: Schema.Struct({ n: Schema.Int }) })
const tocked = liveEvent("clock", "tocked", { tags: ["trace"], data: Schema.Struct({ n: Schema.Int }) })
const tick = (n: number) => live(ticked, origin, { n })
/** An event no listener waits for: published after something, it marks "everything before this has been handed over". */
const probe = live(tocked, origin, { n: 0 })

class Broken extends Schema.TaggedError<Broken>()("Broken", { message: Schema.String }) {}

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect))

/** Everything the hub hands over, in its order, up to and including the probe; reading from now. */
const untilProbe = (core: Effect.Success<ReturnType<typeof makeCore>>) =>
  Effect.forkScoped(Stream.runCollect(Stream.takeUntil(core.events, (event) => event.name === tocked.name)), { startImmediately: true })

describe("Core.on", () => {
  const noted = storedEvent("notes", "noted", { tags: ["trace"], data: Schema.Struct({ text: Schema.String }), skippable: true })
  /** A live definition under the same name as the stored one: what a careless publisher could make. */
  const impostor = { ...liveEvent("notes", "noted", { tags: ["trace"], data: Schema.Struct({ text: Schema.String }) }) }
  const record = (seq: number, text: string) => announced(origin, { seq: Seq.make(seq), at: 0, turn: origin.turn, ...stored(noted, { text }, { message: { _tag: "User", text } }) })

  test("hands a stored definition's listener the record, and a live one's the live event: neither is told apart by hand", async () => {
    const heard = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const heard = yield* Ref.make<ReadonlyArray<string>>([])
      // The handler reads the record's place and the message it bears, and a live event's turn, with no check of which it was given.
      yield* core.on(noted, (event) => Ref.update(heard, (all) => [...all, `record ${event.seq} ${event.data.text} ${event.message?._tag ?? "no message"}`]), { wait: true, name: "host" })
      yield* core.on(ticked, (event) => Ref.update(heard, (all) => [...all, `live ${event.data.n} turn ${event.turn ?? "none"}`]), { wait: true, name: "host" })
      yield* core.publish(record(4, "kept"))
      yield* core.publish(tick(7))
      return yield* Ref.get(heard)
    }))
    expect(heard).toEqual(["record 4 kept User", "live 7 turn 1"])
  })

  test("delivers an event to a listener only when it is of the definition's kind as well as its name", async () => {
    const heard = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const heard = yield* Ref.make<ReadonlyArray<string>>([])
      const reached = yield* Deferred.make<void>()
      yield* core.on(noted, (event) => Ref.update(heard, (all) => [...all, `waiting ${event.seq}`]), { wait: true, name: "host" })
      yield* core.on(noted, (event) => Effect.andThen(Ref.update(heard, (all) => [...all, `background ${event.seq}`]), Deferred.succeed(reached, undefined)), { name: "host" })
      // A live event under the record's name is no record: a handler written for records is not given it, waiting or not.
      // It is published first, so a background listener that took it would have it before the record.
      yield* core.publish(live(impostor, origin, { text: "not stored" }))
      yield* core.publish(record(2, "stored"))
      yield* Deferred.await(reached)
      return yield* Ref.get(heard)
    }))
    expect(heard).toEqual(["waiting 2", "background 2"])
  })
})

describe("Core.publish", () => {
  test("runs the waiting listeners in the order they registered, one after another, before it returns", async () => {
    const log = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const log = yield* Ref.make<ReadonlyArray<string>>([])
      const note = (entry: string) => Ref.update(log, (all) => [...all, entry])
      yield* core.on(ticked, (event) => Effect.andThen(note(`first ${event.data.n} in`), Effect.andThen(Effect.yieldNow, note(`first ${event.data.n} out`))), { wait: true, name: "host" })
      yield* core.on(tocked, () => note("not for this event"), { wait: true, name: "host" })
      yield* core.on(ticked, (event) => note(`second ${event.data.n}`), { wait: true, name: "host" })
      yield* core.publish(tick(1))
      yield* note("published 1")
      yield* core.publish(tick(2))
      return yield* Ref.get(log)
    }))
    expect(log).toEqual(["first 1 in", "first 1 out", "second 1", "published 1", "first 2 in", "first 2 out", "second 2"])
  })

  test("hands the event to the hub only after the waiting listeners are done", async () => {
    const order = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const entered = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      const handed = yield* untilProbe(core)
      yield* core.on(ticked, () => Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(go)), { wait: true, name: "host" })
      const publisher = yield* Effect.forkChild(core.publish(tick(1)))
      yield* Deferred.await(entered)
      // The waiting listener holds the first event. An event published now reaches the hub before it: were the
      // hub handed an event before its waiting listeners ran, the tick would be there first.
      yield* core.publish(live(liveEvent("clock", "chimed", { tags: ["trace"], data: Schema.Struct({}) }), origin, {}))
      yield* Deferred.succeed(go, undefined)
      yield* Fiber.join(publisher)
      yield* core.publish(probe)
      return (yield* Fiber.join(handed)).map((event): string => event.name)
    }))
    expect(order).toEqual(["plugin.clock.chimed", "plugin.clock.ticked", "plugin.clock.tocked"])
  })

  test("does not wait for a background listener, even one that never returns", async () => {
    const heard = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const heard = yield* Deferred.make<number>()
      yield* core.on(ticked, () => Effect.never, { name: "host" })
      yield* core.on(ticked, (event) => Deferred.succeed(heard, event.data.n), { name: "host" })
      yield* core.publish(tick(1))
      return yield* Deferred.await(heard)
    }))
    expect(heard).toBe(1)
  })

  test("fails with the listener and the event named when a waiting listener fails, and runs none after it", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const ran = yield* Ref.make<ReadonlyArray<string>>([])
      const host = yield* Effect.forkScoped(Stream.runCollect(Stream.take(core.events, 1)), { startImmediately: true })
      yield* core.on(ticked, () => Effect.fail(new Broken({ message: "no room" })), { wait: true, name: "ledger" })
      yield* core.on(ticked, () => Ref.update(ran, (all) => [...all, "later listener"]), { wait: true, name: "host" })
      const failure = yield* Effect.flip(core.publish(tick(1)))
      return { failure, ran: yield* Ref.get(ran), host: yield* Fiber.join(host) }
    }))
    expect(result.failure).toMatchObject({ _tag: "ListenerFailed", listener: "ledger", event: "plugin.clock.ticked", message: "Broken: no room" })
    expect(result.failure.cause).toMatchObject({ _tag: "Broken" })
    expect(result.ran).toEqual([])
    // The stream still shows the event: for a stored one, the journal already holds it.
    expect(result.host.map((event) => event.name)).toEqual([ticked.name])
  })

  test("told to report listener failures, runs every waiting listener, and reports each failure once the event was handed over, without failing", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const ran = yield* Ref.make<ReadonlyArray<string>>([])
      const handed = yield* untilProbe(core)
      yield* core.on(ticked, () => Effect.fail(new Broken({ message: "no room" })), { wait: true, name: "ledger" })
      yield* core.on(ticked, () => Ref.update(ran, (all) => [...all, "between"]), { wait: true, name: "host" })
      yield* core.on(ticked, () => Effect.die("a bug"), { wait: true, name: "buggy" })
      yield* core.on(ticked, () => Ref.update(ran, (all) => [...all, "last"]), { wait: true, name: "host" })
      const exit = yield* Effect.exit(core.publish(tick(1), { listenerFailures: "report" }))
      yield* core.publish(probe)
      const events = yield* Fiber.join(handed)
      return {
        exit: exit._tag,
        ran: yield* Ref.get(ran),
        handed: events.map((event) => event.name === listenerFailedEvent.name ? `${event.name} ${JSON.stringify(event.data)}` : event.name),
      }
    }))
    expect(result.exit).toBe("Success")
    expect(result.ran).toEqual(["between", "last"])
    // The event first, as the default hands it over; then one report per failure, in the order the listeners ran.
    expect(result.handed).toEqual([
      ticked.name,
      `${listenerFailedEvent.name} {"listener":"ledger","event":"${ticked.name}","reason":"Broken: no room"}`,
      `${listenerFailedEvent.name} {"listener":"buggy","event":"${ticked.name}","reason":"defect"}`,
      tocked.name,
    ])
  })

  test("a waiting listener that dies fails the publish too, as a failure and not a crash", async () => {
    const failure = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      yield* core.on(ticked, () => Effect.die("a bug"), { wait: true, name: "buggy" })
      return yield* Effect.flip(core.publish(tick(1)))
    }))
    expect(failure).toMatchObject({ _tag: "ListenerFailed", listener: "buggy", message: "defect" })
  })

  test("a waiting listener that throws as it is called, before it gives an effect, is that listener's failure: told to report, the listeners after it still run", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const after = yield* Ref.make(0)
      // `decodeURIComponent` throws on a lone `%`: the handler throws before it returns an effect.
      yield* core.on(ticked, () => Effect.as(Effect.void, decodeURIComponent("%")), { wait: true, name: "thrower" })
      yield* core.on(ticked, () => Ref.update(after, (count) => count + 1), { wait: true, name: "after" })
      const failed = yield* Effect.flip(core.publish(tick(1)))
      const handed = yield* untilProbe(core)
      yield* core.publish(tick(2), { listenerFailures: "report" })
      yield* core.publish(probe)
      return { failed, after: yield* Ref.get(after), handed: Array.from(yield* Fiber.join(handed), (event): string => event.name) }
    }))
    expect(result.failed).toMatchObject({ _tag: "ListenerFailed", listener: "thrower", event: ticked.name })
    expect(result.after).toBe(1)
    expect(result.handed).toEqual([ticked.name, listenerFailedEvent.name, tocked.name])
  })

  test("a waiting listener that ends with an interrupt it was not sent fails the publish with ListenerFailed, not an interrupt", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const reported = yield* Ref.make<ReadonlyArray<unknown>>([])
      yield* core.on(listenerFailedEvent, (event) => Ref.update(reported, (all) => [...all, event.data]), { wait: true, name: "host" })
      // Joining a fiber that was interrupted ends the handler with an interrupt it was not sent.
      yield* core.on(ticked, () => Effect.flatMap(Effect.forkChild(Effect.never), (fiber) => Effect.andThen(Fiber.interrupt(fiber), Fiber.join(fiber))), { wait: true, name: "joiner" })
      const exit = yield* Effect.exit(core.publish(tick(1)))
      yield* core.publish(probe)
      return { exit, reported: yield* Ref.get(reported) }
    }).pipe(Effect.timeout("2 seconds")))
    expect(Exit.hasInterrupts(result.exit)).toBe(false)
    expect(Exit.isFailure(result.exit) ? Cause.squash(result.exit.cause) : result.exit).toMatchObject({ _tag: "ListenerFailed", listener: "joiner", event: "plugin.clock.ticked", message: "interrupted" })
    // Nothing reports the listener as cut short: its publisher was never interrupted.
    expect(result.reported).toEqual([])
  })

  test("a waiting listener that does not suspend runs before any other fiber, as if it were called in place", async () => {
    const order = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const order = yield* Ref.make<ReadonlyArray<string>>([])
      const note = (line: string) => Ref.update(order, (all) => [...all, line])
      yield* core.on(ticked, () => note("the listener"), { wait: true, name: "host" })
      // A fiber ready to run before the publish begins.
      const other = yield* Effect.forkChild(note("another fiber"))
      yield* core.publish(tick(1))
      yield* Fiber.join(other)
      return yield* Ref.get(order)
    }))
    expect(order).toEqual(["the listener", "another fiber"])
  })

  test("an event whose data is not what a listener's definition describes is that listener's failure", async () => {
    const failure = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      yield* core.on(ticked, () => Effect.void, { wait: true, name: "strict" })
      const wrong: KernelEvent = { _tag: "Live", session: origin.id, turn: origin.turn, name: ticked.name, tags: ticked.tags, data: { n: "one" } }
      return yield* Effect.flip(core.publish(wrong))
    }))
    expect(failure).toMatchObject({ _tag: "ListenerFailed", listener: "strict", event: "plugin.clock.ticked" })
  })

  test("skips a waiting listener whose scope closed while the publish was under way", async () => {
    const ran = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const ran = yield* Ref.make<ReadonlyArray<string>>([])
      const later = yield* Scope.make()
      // The first listener closes the scope the second was registered in, while the same publish is running.
      yield* core.on(ticked, () => Effect.andThen(Ref.update(ran, (all) => [...all, "first"]), Scope.close(later, Exit.void)), { wait: true, name: "host" })
      yield* Effect.provideService(core.on(ticked, () => Ref.update(ran, (all) => [...all, "second, after its scope closed"]), { wait: true, name: "host" }), Scope.Scope, later)
      yield* core.publish(tick(1))
      return yield* Ref.get(ran)
    }))
    expect(ran).toEqual(["first"])
  })
})

describe("a publisher that stops waiting (stopWaiting)", () => {
  test("leaves a waiting listener still running to run on, calls each one after it, hands the event over, and reports the one left behind when it fails", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const release = yield* Deferred.make<void>()
      const reported = yield* Deferred.make<KernelEvent>()
      const second = yield* Ref.make(0)
      yield* core.on(listenerFailedEvent, (event) => Deferred.succeed(reported, event), { name: "host" })
      yield* core.on(ticked, () => Effect.andThen(Deferred.await(release), Effect.fail(new Broken({ message: "late" }))), { wait: true, name: "slow" })
      yield* core.on(ticked, () => Ref.update(second, (count) => count + 1), { wait: true, name: "second" })
      const handed = yield* untilProbe(core)
      // The publisher stops waiting at once: the slow listener is left running, not interrupted.
      yield* core.publish(tick(1), { stopWaiting: Effect.void })
      const heardSecond = yield* Ref.get(second)
      yield* Deferred.succeed(release, undefined)
      const report = yield* Deferred.await(reported)
      yield* core.publish(probe)
      return { heardSecond, report, handed: Array.from(yield* Fiber.join(handed), (event): string => event.name) }
    }).pipe(Effect.timeout("2 seconds")))
    expect(result.heardSecond).toBe(1)
    expect(result.report).toMatchObject({ name: listenerFailedEvent.name, data: { listener: "slow", event: ticked.name, reason: "Broken: late" } })
    expect(result.handed.slice(0, 1)).toEqual([ticked.name])
  })

  test("waits as it always does while the signal has not come: a listener that returns in time is waited for, its failure the publisher's", async () => {
    const failure = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      yield* core.on(ticked, () => Effect.andThen(Effect.sleep("10 millis"), Effect.fail(new Broken({ message: "in time" }))), { wait: true, name: "timely" })
      return yield* Effect.flip(core.publish(tick(1), { stopWaiting: Effect.never }))
    }).pipe(Effect.timeout("2 seconds")))
    expect(failure).toMatchObject({ _tag: "ListenerFailed", listener: "timely" })
  })

  test("once the signal came, a later listener that fails as it is called is left as the others are: the publish does not fail, and the one after it is called", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const reported = yield* Deferred.make<KernelEvent>()
      const third = yield* Ref.make(0)
      yield* core.on(listenerFailedEvent, (event) => event.data.listener === "throws" ? Deferred.succeed(reported, event) : Effect.void, { name: "host" })
      yield* core.on(ticked, () => Effect.never, { wait: true, name: "stuck" })
      yield* core.on(ticked, () => Effect.fail(new Broken({ message: "at once" })), { wait: true, name: "throws" })
      yield* core.on(ticked, () => Ref.update(third, (count) => count + 1), { wait: true, name: "third" })
      const published = yield* Effect.exit(core.publish(tick(1), { stopWaiting: Effect.sleep("20 millis") }))
      return { published: published._tag, third: yield* Ref.get(third), report: yield* Deferred.await(reported) }
    }).pipe(Effect.timeout("2 seconds")))
    expect(result.published).toBe("Success")
    expect(result.third).toBe(1)
    expect(result.report).toMatchObject({ data: { listener: "throws", reason: "Broken: at once" } })
  })

  test("a listener still running on an event it was left on is not called again for that session: what it misses is reported once, after its call ends, and it is called once it ended", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const calls = yield* Ref.make<ReadonlyArray<number>>([])
      const release = yield* Deferred.make<void>()
      const reports = yield* Ref.make<ReadonlyArray<string>>([])
      const late = yield* Deferred.make<void>()
      const counted = yield* Deferred.make<void>()
      yield* core.on(listenerFailedEvent, (event) => Effect.andThen(
        Ref.update(reports, (all) => [...all, `${event.data.listener}: ${event.data.reason}`]),
        event.data.reason === "Broken: late" ? Deferred.succeed(late, undefined) : event.data.reason.startsWith("not called") ? Deferred.succeed(counted, undefined) : Effect.void,
      ), { name: "host" })
      yield* core.on(ticked, (event) => Effect.andThen(
        Ref.update(calls, (all) => [...all, event.data.n]),
        event.data.n === 1 ? Effect.andThen(Deferred.await(release), Effect.fail(new Broken({ message: "late" }))) : Effect.void,
      ), { wait: true, name: "stuck" })
      yield* core.publish(tick(1), { stopWaiting: Effect.void })
      yield* core.publish(tick(2), { stopWaiting: Effect.void })
      yield* core.publish(tick(3))
      const beforeRelease = (yield* Ref.get(reports)).length
      yield* Deferred.succeed(release, undefined)
      // The left call's failure and what it missed are reported once it is forgotten: the next publish calls it again.
      yield* Deferred.await(late)
      yield* Deferred.await(counted)
      yield* core.publish(tick(4))
      return { calls: yield* Ref.get(calls), beforeRelease, reports: yield* Ref.get(reports) }
    }).pipe(Effect.timeout("2 seconds")))
    expect(result.calls).toEqual([1, 4])
    expect(result.beforeRelease).toBe(0)
    expect(result.reports.filter((line) => line.startsWith("stuck"))).toEqual([
      "stuck: Broken: late",
      "stuck: not called for 2 events of its session, from this one on, while it still ran on an earlier one a publisher stopped waiting for",
    ])
  })

  test("a listener left running on one session's event is still called for another session's", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const calls = yield* Ref.make<ReadonlyArray<string>>([])
      const other = { id: SessionId.make("s-2"), turn: TurnNumber.make(1) }
      yield* core.on(ticked, (event) => Effect.andThen(
        Ref.update(calls, (all) => [...all, `${event.session} ${event.data.n}`]),
        event.data.n === 1 ? Effect.never : Effect.void,
      ), { wait: true, name: "stuck" })
      yield* core.publish(tick(1), { stopWaiting: Effect.void })
      yield* core.publish(live(ticked, other, { n: 2 }), { stopWaiting: Effect.void })
      yield* core.publish(tick(3), { stopWaiting: Effect.void })
      return yield* Ref.get(calls)
    }).pipe(Effect.timeout("2 seconds")))
    expect(result).toEqual(["s-1 1", "s-2 2"])
  })

  test("a listener left running on two sessions' events at once has both calls interrupted when the Core's scope closes", async () => {
    const interrupted = await Effect.runPromise(Effect.gen(function* () {
      const scope = yield* Scope.make()
      const core = yield* Scope.provide(makeCore(), scope)
      const cut = yield* Ref.make(0)
      const both = yield* Deferred.make<void>()
      const other = { id: SessionId.make("s-2"), turn: TurnNumber.make(1) }
      const started = yield* Ref.make(0)
      yield* Scope.provide(core.on(ticked, () => Effect.andThen(
        Effect.flatMap(Ref.updateAndGet(started, (count) => count + 1), (count) => count === 2 ? Deferred.succeed(both, undefined) : Effect.void),
        Effect.onInterrupt(Effect.never, () => Ref.update(cut, (count) => count + 1)),
      ), { wait: true, name: "left" }), scope)
      // Two publishes under way at once, each leaving its call once both calls have begun.
      const first = yield* Effect.forkDetach(core.publish(tick(1), { stopWaiting: Deferred.await(both) }), { startImmediately: true })
      const second = yield* Effect.forkDetach(core.publish(live(ticked, other, { n: 2 }), { stopWaiting: Deferred.await(both) }), { startImmediately: true })
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      // The close sends each interrupt at once, and a call that waits runs its finalizer as it gets it.
      yield* Scope.close(scope, Exit.void)
      return yield* Ref.get(cut)
    }).pipe(Effect.timeout("2 seconds")))
    expect(interrupted).toBe(2)
  })

  test("what a listener misses is counted on its oldest call left running for the session, and reported when that call ends, not a later one", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const reported = yield* Deferred.make<string>()
      const releases = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      const started = yield* Ref.make(0)
      const both = yield* Deferred.make<void>()
      yield* core.on(listenerFailedEvent, (event) => event.data.reason.startsWith("not called") ? Deferred.succeed(reported, event.data.reason) : Effect.void, { name: "host" })
      yield* core.on(ticked, (event) => Effect.andThen(
        Effect.flatMap(Ref.updateAndGet(started, (count) => count + 1), (count) => count === 2 ? Deferred.succeed(both, undefined) : Effect.void),
        event.data.n <= 2 ? Deferred.await(releases[event.data.n - 1] ?? both) : Effect.void,
      ), { wait: true, name: "two-calls" })
      // Two calls of one session left running at once; then a third event of the session, not given to it.
      const first = yield* Effect.forkDetach(core.publish(tick(1), { stopWaiting: Deferred.await(both) }), { startImmediately: true })
      const second = yield* Effect.forkDetach(core.publish(tick(2), { stopWaiting: Deferred.await(both) }), { startImmediately: true })
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      yield* core.publish(tick(3), { stopWaiting: Effect.void })
      // The older call ends: its miss is reported now, while the newer one still runs.
      yield* Deferred.succeed(releases[0] ?? both, undefined)
      const reason = yield* Effect.timeoutOption(Deferred.await(reported), "1 second")
      yield* Deferred.succeed(releases[1] ?? both, undefined)
      return reason
    }).pipe(Effect.timeout("3 seconds")))
    expect(result).toEqual(Option.some("not called for 1 event of its session, from this one on, while it still ran on an earlier one a publisher stopped waiting for"))
  })

  test("a listener unregistered while a call of it is left running has that call interrupted", async () => {
    const interrupted = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const listening = yield* Scope.make()
      const started = yield* Deferred.make<void>()
      const cut = yield* Deferred.make<void>()
      yield* Scope.provide(core.on(ticked, () => Effect.andThen(Deferred.succeed(started, undefined), Effect.onInterrupt(Effect.never, () => Deferred.succeed(cut, undefined))), { wait: true, name: "going" }), listening)
      yield* core.publish(tick(1), { stopWaiting: Deferred.await(started) })
      yield* Scope.close(listening, Exit.void)
      return Option.isSome(yield* Effect.timeoutOption(Deferred.await(cut), "1 second"))
    }))
    expect(interrupted).toBe(true)
  })

  test("a miss is counted on the call it was skipped behind: that call ended while the publish stalled in a later listener, it is reported at once, not with a newer call", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const reported = yield* Deferred.make<string>()
      const firstRelease = yield* Deferred.make<void>()
      const thirdStarted = yield* Deferred.make<void>()
      const bStalls = yield* Deferred.make<void>()
      const bRelease = yield* Deferred.make<void>()
      const aStarted = yield* Deferred.make<void>()
      yield* core.on(listenerFailedEvent, (event) => event.data.reason.startsWith("not called") ? Deferred.succeed(reported, event.data.reason) : Effect.void, { name: "host" })
      // A: left running on event 1 until released; on event 3 it never ends.
      yield* core.on(ticked, (event) => event.data.n === 1
        ? Effect.andThen(Deferred.succeed(aStarted, undefined), Deferred.await(firstRelease))
        : event.data.n === 3 ? Effect.andThen(Deferred.succeed(thirdStarted, undefined), Effect.never) : Effect.void, { wait: true, name: "a" })
      // B, after A: stalls on event 2 until released.
      yield* core.on(ticked, (event) => event.data.n === 2 ? Effect.andThen(Deferred.succeed(bStalls, undefined), Deferred.await(bRelease)) : Effect.void, { wait: true, name: "b" })
      yield* core.publish(tick(1), { stopWaiting: Deferred.await(aStarted) })
      // Event 2 skips A, behind its call on event 1, and stalls in B.
      const second = yield* Effect.forkDetach(core.publish(tick(2)), { startImmediately: true })
      yield* Deferred.await(bStalls)
      // A's call on event 1 ends, and a newer one is left on event 3.
      yield* Deferred.succeed(firstRelease, undefined)
      yield* core.publish(tick(3), { stopWaiting: Deferred.await(thirdStarted) })
      yield* Deferred.succeed(bRelease, undefined)
      yield* Fiber.join(second)
      return yield* Effect.timeoutOption(Deferred.await(reported), "1 second")
    }).pipe(Effect.timeout("3 seconds")))
    expect(result).toEqual(Option.some("not called for 1 event of its session, from this one on, while it still ran on an earlier one a publisher stopped waiting for"))
  })

  test("a listener unregistered while its publisher still waits for it has the call that publisher then leaves interrupted", async () => {
    const interrupted = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const listening = yield* Scope.make()
      const started = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      const cut = yield* Deferred.make<void>()
      yield* Scope.provide(core.on(ticked, () => Effect.andThen(Deferred.succeed(started, undefined), Effect.onInterrupt(Effect.never, () => Deferred.succeed(cut, undefined))), { wait: true, name: "going" }), listening)
      const publishing = yield* Effect.forkDetach(core.publish(tick(1), { stopWaiting: Deferred.await(go) }), { startImmediately: true })
      yield* Deferred.await(started)
      // Unregistered while the publisher waits: nothing is left yet to drop.
      yield* Scope.close(listening, Exit.void)
      yield* Deferred.succeed(go, undefined)
      yield* Fiber.join(publishing)
      return Option.isSome(yield* Effect.timeoutOption(Deferred.await(cut), "1 second"))
    }))
    expect(interrupted).toBe(true)
  })

  test("a listener with eight calls left running, each on a session of its own, is called for no other session, and told so once", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const calls = yield* Ref.make(0)
      yield* core.on(ticked, () => Effect.andThen(Ref.update(calls, (count) => count + 1), Effect.never), { wait: true, name: "stuck-everywhere" })
      const sessionOf = (n: number) => ({ id: SessionId.make(`s-${n}`), turn: TurnNumber.make(1) })
      // Everything the stream is handed, up to a probe published after the ten events.
      const heard = yield* untilProbe(core)
      yield* Effect.forEach(Array.from({ length: 10 }, (_, index) => index + 1), (n) => core.publish(live(ticked, sessionOf(n), { n }), { stopWaiting: Effect.void }), { concurrency: 1, discard: true })
      yield* core.publish(probe)
      const full = Array.from(yield* Fiber.join(heard)).filter((event) => Option.exists(dataOf(listenerFailedEvent, event), (data) => data.reason.startsWith("not called from this event on"))).length
      return { calls: yield* Ref.get(calls), full }
    }).pipe(Effect.timeout("3 seconds")))
    expect(result).toEqual({ calls: 8, full: 1 })
  })

  test("a listener left running after the Core's scope closed is interrupted at once", async () => {
    const interrupted = await run(Effect.gen(function* () {
      const scope = yield* Scope.make()
      const core = yield* Scope.provide(makeCore(), scope)
      const started = yield* Deferred.make<void>()
      const cut = yield* Deferred.make<void>()
      const stop = yield* Deferred.make<void>()
      yield* core.on(ticked, () => Effect.andThen(Deferred.succeed(started, undefined), Effect.onInterrupt(Effect.never, () => Deferred.succeed(cut, undefined))), { wait: true, name: "late" })
      // The publisher stops waiting only after the Core's close, so the call is left after it.
      const publishing = yield* Effect.forkDetach(Effect.exit(core.publish(tick(1), { stopWaiting: Deferred.await(stop) })), { startImmediately: true })
      yield* Deferred.await(started)
      yield* Scope.close(scope, Exit.void)
      yield* Deferred.succeed(stop, undefined)
      yield* Fiber.join(publishing)
      return Option.isSome(yield* Effect.timeoutOption(Deferred.await(cut), "1 second"))
    }))
    expect(interrupted).toBe(true)
  })

  test("a publish on a Core whose scope closed hands nothing over, and says so: it is no success", async () => {
    const exit = await Effect.runPromise(Effect.gen(function* () {
      const scope = yield* Scope.make()
      const core = yield* Scope.provide(makeCore(), scope)
      yield* Scope.close(scope, Exit.void)
      return yield* Effect.exit(core.publish(tick(1), { listenerFailures: "report" }))
    }))
    expect(exit._tag).toBe("Failure")
  })

  test("a publish whose Core closes while a waiting listener runs is not handed over, and says that alone, though the listener then fails", async () => {
    const outcome = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const scope = yield* Scope.make()
      const core = yield* Scope.provide(makeCore(), scope)
      const hearing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* core.on(ticked, () => Effect.andThen(Deferred.succeed(hearing, undefined), Effect.andThen(Deferred.await(release), Effect.fail("refused"))), { wait: true, name: "failing" })
      const publishing = yield* Effect.forkDetach(Effect.exit(core.publish(tick(1))), { startImmediately: true })
      yield* Deferred.await(hearing)
      yield* Scope.close(scope, Exit.void)
      yield* Deferred.succeed(release, undefined)
      const exit = yield* Fiber.join(publishing)
      return Exit.isSuccess(exit) ? "Success" : Result.match(Cause.findDefect(exit.cause), {
        onSuccess: (defect) => defect instanceof Error ? defect.message : String(defect),
        onFailure: () => Cause.hasFails(exit.cause) ? "Failed" : "Interrupted",
      })
    })).pipe(Effect.timeout("3 seconds")))
    expect(outcome).toBe("plugin.clock.ticked of session s-1 was not handed over: the Core it was published on is closed")
  })

  test("a listener left running is interrupted when the Core's scope closes", async () => {
    const interrupted = await Effect.runPromise(Effect.gen(function* () {
      const scope = yield* Scope.make()
      const core = yield* Scope.provide(makeCore(), scope)
      const cut = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      yield* Scope.provide(core.on(ticked, () => Effect.andThen(Deferred.succeed(started, undefined), Effect.onInterrupt(Effect.never, () => Deferred.succeed(cut, undefined))), { wait: true, name: "left" }), scope)
      yield* core.publish(tick(1), { stopWaiting: Deferred.await(started) })
      yield* Scope.close(scope, Exit.void)
      return Option.isSome(yield* Effect.timeoutOption(Deferred.await(cut), "1 second"))
    }))
    expect(interrupted).toBe(true)
  })
})

describe("waitingDelivery", () => {
  test("is the event on a waiting listener's own fiber, and none on a fiber it forks, in a background listener, or outside", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const own = yield* Deferred.make<Option.Option<KernelEvent>>()
      const forked = yield* Deferred.make<Option.Option<KernelEvent>>()
      const background = yield* Deferred.make<Option.Option<KernelEvent>>()
      yield* core.on(ticked, () => Effect.gen(function* () {
        yield* Deferred.succeed(own, yield* waitingDelivery)
        yield* Fiber.join(yield* Effect.forkChild(Effect.flatMap(waitingDelivery, (seen) => Deferred.succeed(forked, seen))))
      }), { wait: true, name: "waiting" })
      yield* core.on(ticked, () => Effect.flatMap(waitingDelivery, (seen) => Deferred.succeed(background, seen)), { name: "background" })
      const event = tick(1)
      yield* core.publish(event)
      return {
        own: Option.map(yield* Deferred.await(own), (seen) => seen === event),
        forked: yield* Deferred.await(forked),
        background: yield* Deferred.await(background),
        outside: yield* waitingDelivery,
      }
    }).pipe(Effect.timeout("2 seconds")))
    expect(result).toEqual({ own: Option.some(true), forked: Option.none(), background: Option.none(), outside: Option.none() })
  })
})

describe("a background listener", () => {
  test("that fails is reported as core.listener.failed, and goes on listening", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const reported = yield* Deferred.make<KernelEvent>()
      const second = yield* Deferred.make<number>()
      yield* core.on(listenerFailedEvent, (event) => Deferred.succeed(reported, event), { name: "host" })
      yield* core.on(ticked, (event) => event.data.n === 1 ? Effect.fail(new Broken({ message: "no room" })) : Deferred.succeed(second, event.data.n), { name: "ledger" })
      yield* core.publish(tick(1))
      yield* core.publish(tick(2))
      return { reported: yield* Deferred.await(reported), second: yield* Deferred.await(second) }
    }))
    expect(result.reported).toEqual({ _tag: "Live", session: origin.id, turn: origin.turn, name: listenerFailedEvent.name, tags: listenerFailedEvent.tags, data: { listener: "ledger", event: "plugin.clock.ticked", reason: "Broken: no room" } })
    expect(result.second).toBe(2)
  })

  test("that throws as it is called, before it gives an effect, is reported as core.listener.failed, and goes on listening", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const reported = yield* Deferred.make<KernelEvent>()
      const second = yield* Deferred.make<number>()
      yield* core.on(listenerFailedEvent, (event) => Deferred.succeed(reported, event), { name: "host" })
      // `decodeURIComponent` throws on a lone `%`: on the first event the handler throws before it returns an effect.
      yield* core.on(ticked, (event) => event.data.n === 1 ? Effect.as(Effect.void, decodeURIComponent("%")) : Deferred.succeed(second, event.data.n), { name: "ledger" })
      yield* core.publish(tick(1))
      yield* core.publish(tick(2))
      return { reported: yield* Deferred.await(reported), second: yield* Deferred.await(second) }
    }).pipe(Effect.timeout("2 seconds")))
    expect(result.reported).toMatchObject({ name: listenerFailedEvent.name, data: { listener: "ledger", event: ticked.name } })
    expect(result.second).toBe(2)
  })

  test("that ends with an interrupt it was not sent is reported as core.listener.failed, and goes on listening", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const reported = yield* Deferred.make<KernelEvent>()
      const heard = yield* Ref.make<ReadonlyArray<number>>([])
      const third = yield* Deferred.make<void>()
      yield* core.on(listenerFailedEvent, (event) => Deferred.succeed(reported, event), { name: "host" })
      // On the first event the handler interrupts itself; nobody interrupted the one who waits for it.
      yield* core.on(ticked, (event) => event.data.n === 1
        ? Effect.interrupt
        : Effect.andThen(Ref.update(heard, (all) => [...all, event.data.n]), event.data.n === 3 ? Deferred.succeed(third, undefined) : Effect.void), { name: "ledger" })
      yield* Effect.forEach([1, 2, 3], (n) => core.publish(tick(n)), { concurrency: 1, discard: true })
      yield* Deferred.await(third)
      return { reported: yield* Deferred.await(reported), heard: yield* Ref.get(heard) }
    }).pipe(Effect.timeout("2 seconds")))
    expect(result.heard).toEqual([2, 3])
    expect(result.reported).toEqual({ _tag: "Live", session: origin.id, turn: origin.turn, name: listenerFailedEvent.name, tags: listenerFailedEvent.tags, data: { listener: "ledger", event: "plugin.clock.ticked", reason: "interrupted" } })
  })

  test("that reads slower than events arrive loses the oldest ones: delivery is bounded and sliding", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore({ capacity: 2 })
      const go = yield* Deferred.make<void>()
      const entered = yield* Deferred.make<void>()
      const last = yield* Deferred.make<void>()
      const heard = yield* Ref.make<ReadonlyArray<number>>([])
      yield* core.on(ticked, (event) => Ref.update(heard, (all) => [...all, event.data.n]).pipe(
        Effect.andThen(Deferred.succeed(entered, undefined)),
        Effect.andThen(Deferred.await(go)),
        Effect.andThen(event.data.n === 6 ? Deferred.succeed(last, undefined) : Effect.void),
      ), { name: "host" })
      yield* core.publish(tick(1))
      yield* Deferred.await(entered)
      // The listener is busy with the first event while five more arrive; the hub keeps the newest two.
      yield* Effect.forEach([2, 3, 4, 5, 6], (n) => core.publish(tick(n)), { concurrency: 1, discard: true })
      yield* Deferred.succeed(go, undefined)
      yield* Deferred.await(last)
      return yield* Ref.get(heard)
    }))
    expect(result).toEqual([1, 5, 6])
  })
})

describe("core.listener.failed", () => {
  test("is never waited for: a listener registered on it with wait holds neither a publish nor the report of a listener cut short", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const entered = yield* Deferred.make<void>()
      const reported = yield* Deferred.make<unknown>()
      // A listener of the report that never returns, registered as one to wait for; and a healthy one beside it.
      yield* core.on(listenerFailedEvent, () => Effect.never, { wait: true, name: "hung-reporter" })
      yield* core.on(listenerFailedEvent, (event) => Deferred.succeed(reported, event.data), { wait: true, name: "host" })
      // Publishing the report itself returns: nothing waits for the hung listener.
      yield* core.publish(listenerFailed(tick(0), new ListenerFailed({ listener: "someone", event: ticked.name, message: "said so" })))
      const direct = yield* Deferred.await(reported)
      // And a waiting listener cut short by its publisher's interrupt is reported from a finalizer, which returns too.
      yield* core.on(ticked, () => Effect.andThen(Deferred.succeed(entered, undefined), Effect.never), { wait: true, name: "stuck" })
      const publisher = yield* Effect.forkChild(core.publish(tick(1)))
      yield* Deferred.await(entered)
      const interrupted = yield* Effect.timeoutOption(Fiber.interrupt(publisher), "2 seconds")
      return { direct, interrupted: interrupted._tag }
    }))
    expect(result.direct).toEqual({ listener: "someone", event: "plugin.clock.ticked", reason: "said so" })
    expect(result.interrupted).toBe("Some")
  })

  test("a waiting listener cut short by its publisher's interrupt is reported by name", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const entered = yield* Deferred.make<void>()
      const reported = yield* Deferred.make<unknown>()
      yield* core.on(listenerFailedEvent, (event) => Deferred.succeed(reported, event.data), { name: "host" })
      yield* core.on(ticked, () => Effect.andThen(Deferred.succeed(entered, undefined), Effect.never), { wait: true, name: "stuck" })
      const publisher = yield* Effect.forkChild(core.publish(tick(1)))
      yield* Deferred.await(entered)
      yield* Fiber.interrupt(publisher)
      return yield* Deferred.await(reported)
    }))
    expect(result).toEqual({ listener: "stuck", event: "plugin.clock.ticked", reason: "interrupted before it finished" })
  })

  test("a listener of it that fails is not reported again", async () => {
    const handed = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const calls = yield* Ref.make(0)
      const second = yield* Deferred.make<void>()
      const all = yield* untilProbe(core)
      // The reporter fails on the first report it hears and says so on the second. It hears them one after another,
      // so when it has heard the second it is done with the first: had that failure been reported, the hub holds it.
      yield* core.on(listenerFailedEvent, () => Effect.flatMap(Ref.updateAndGet(calls, (count) => count + 1), (count) =>
        count === 1 ? Effect.fail(new Broken({ message: "the reporter broke" })) : Effect.asVoid(Deferred.succeed(second, undefined))), { name: "reporter" })
      yield* core.on(ticked, () => Effect.fail(new Broken({ message: "no room" })), { name: "ledger" })
      yield* core.publish(tick(1))
      yield* core.publish(listenerFailed(tick(2), new ListenerFailed({ listener: "someone", event: ticked.name, message: "said so" })))
      yield* Deferred.await(second)
      yield* core.publish(probe)
      return (yield* Fiber.join(all)).map((event): string => event.name)
    }))
    // The ledger's failure and the one published by hand: two reports, and none of the reporter's own failure.
    expect(handed).toEqual(["plugin.clock.ticked", "core.listener.failed", "core.listener.failed", "plugin.clock.tocked"])
  })
})

describe("a listener's registration", () => {
  test("lasts as long as the scope it was made in, waiting or not", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const heard = yield* Ref.make<ReadonlyArray<string>>([])
      const note = (entry: string) => Ref.update(heard, (all) => [...all, entry])
      const first = yield* Deferred.make<void>()
      const probed = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.provideService(Effect.andThen(
        core.on(ticked, (event) => note(`waiting ${event.data.n}`), { wait: true, name: "host" }),
        core.on(ticked, (event) => Effect.andThen(note(`background ${event.data.n}`), Deferred.succeed(first, undefined)), { name: "host" }),
      ), Scope.Scope, scope)
      // A listener that outlives the scope, registered after the two: the hub wakes it after them.
      yield* core.on(tocked, () => Deferred.succeed(probed, undefined), { name: "host" })
      yield* core.publish(tick(1))
      yield* Deferred.await(first)
      const during = yield* Ref.get(heard)
      // Closing the scope removes the waiting listener and ends the background one's fiber before it returns.
      yield* Scope.close(scope, Exit.void)
      yield* core.publish(tick(2))
      yield* core.publish(probe)
      yield* Deferred.await(probed)
      return { during, after: yield* Ref.get(heard) }
    }))
    expect(result.during).toEqual(["waiting 1", "background 1"])
    expect(result.after).toEqual(["waiting 1", "background 1"])
  })

  test("is reported under the name it was registered with", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      yield* core.on(ticked, () => Effect.fail(new Broken({ message: "no room" })), { wait: true, name: "ledger" })
      return (yield* Effect.flip(core.publish(tick(1)))).listener
    }))
    expect(result).toBe("ledger")
  })
})

describe("kernel", () => {
  test("provides Core and nothing else, and its events end with its scope", async () => {
    const result = await run(Effect.gen(function* () {
      const built = yield* Layer.build(kernel({ capacity: 4 }))
      const core = Context.get(built, Core)
      const heard = yield* Deferred.make<number>()
      yield* core.on(ticked, (event) => Deferred.succeed(heard, event.data.n), { name: "host" })
      yield* core.publish(tick(7))
      return { keys: Array.from(built.mapUnsafe.keys()).filter((key) => !key.startsWith("effect/")), heard: yield* Deferred.await(heard) }
    }).pipe(Effect.timeout("2 seconds")))
    expect(result).toEqual({ keys: ["@xandreed/core/Core"], heard: 7 })
  })
})

/*
 * No limit on a wait for a listener depends on the listener: a publisher
 * whose limit ran out, and a scope that closes, return at their own time
 * over a listener that cannot be interrupted. Each of these gives itself
 * two seconds, so code that waits on the listener fails here and does not
 * hang the run.
 */
describe("a listener that cannot be interrupted", () => {
  const deaf = Effect.uninterruptible(Effect.never)

  test("does not hold a publish past the limit put on it: the publish returns at its limit, and the listener is reported", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const entered = yield* Deferred.make<void>()
      const reported = yield* Deferred.make<unknown>()
      yield* core.on(listenerFailedEvent, (event) => Deferred.succeed(reported, event.data), { name: "host" })
      yield* core.on(ticked, () => Effect.andThen(Deferred.succeed(entered, undefined), deaf), { wait: true, name: "deaf" })
      const handed = yield* untilProbe(core)
      const limited = yield* core.publish(tick(1)).pipe(Effect.timeoutOption("20 millis"))
      yield* Deferred.await(entered)
      const report = yield* Deferred.await(reported)
      // The publisher is free: the next event goes through, and the one it gave up on was handed over all the same.
      yield* core.publish(probe)
      return { limited: Option.isNone(limited), report, handed: (yield* Fiber.join(handed)).map((event): string => event.name) }
    }).pipe(Effect.timeout("2 seconds")))
    expect(result.limited).toBe(true)
    expect(result.report).toEqual({ listener: "deaf", event: "plugin.clock.ticked", reason: "interrupted before it finished" })
    expect(result.handed).toEqual(["core.listener.failed", "plugin.clock.ticked", "plugin.clock.tocked"])
  })

  test("does not hold its publisher's interrupt", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const entered = yield* Deferred.make<void>()
      yield* core.on(ticked, () => Effect.andThen(Deferred.succeed(entered, undefined), deaf), { wait: true, name: "host" })
      const publisher = yield* Effect.forkChild(core.publish(tick(1)))
      yield* Deferred.await(entered)
      return (yield* Fiber.interrupt(publisher).pipe(Effect.as("returned")))
    }).pipe(Effect.timeout("2 seconds")))
    expect(result).toBe("returned")
  })

  test("does not hold the close of its scope, in the background", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const scope = yield* Scope.make()
      const entered = yield* Deferred.make<void>()
      yield* core.on(ticked, () => Effect.andThen(Deferred.succeed(entered, undefined), deaf), { name: "host" }).pipe(Scope.provide(scope))
      yield* core.publish(tick(1))
      yield* Deferred.await(entered)
      yield* Scope.close(scope, Exit.void)
      // The bus goes on without it.
      const heard = yield* Deferred.make<number>()
      yield* core.on(ticked, (event) => Deferred.succeed(heard, event.data.n), { name: "host" })
      yield* core.publish(tick(2))
      return yield* Deferred.await(heard)
    }).pipe(Effect.timeout("2 seconds")))
    expect(result).toBe(2)
  })

  test("does not hold the close of the scope of the one who waits for it", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const scope = yield* Scope.make()
      const entered = yield* Deferred.make<void>()
      const reported = yield* Deferred.make<unknown>()
      yield* core.on(listenerFailedEvent, (event) => Deferred.succeed(reported, event.data), { name: "host" })
      // Registered and waited for in the same scope: the publish is a fiber of that scope, held by the listener.
      yield* core.on(ticked, () => Effect.andThen(Deferred.succeed(entered, undefined), deaf), { wait: true, name: "deaf" }).pipe(Scope.provide(scope))
      yield* Effect.forkIn(core.publish(tick(1)), scope)
      yield* Deferred.await(entered)
      yield* Scope.close(scope, Exit.void)
      const report = yield* Deferred.await(reported)
      // The bus goes on without it: the waiting listener left with its scope.
      const heard = yield* Deferred.make<number>()
      yield* core.on(ticked, (event) => Deferred.succeed(heard, event.data.n), { wait: true, name: "host" })
      yield* core.publish(tick(2))
      return { report, heard: yield* Deferred.await(heard) }
    }).pipe(Effect.timeout("2 seconds")))
    expect(result).toEqual({ report: { listener: "deaf", event: "plugin.clock.ticked", reason: "interrupted before it finished" }, heard: 2 })
  })
})

describe("a listener that is cut short", () => {
  test("is interrupted behind the one who stopped waiting: by a limit on the publish, and by the close of its scope", async () => {
    const result = await run(Effect.gen(function* () {
      const core = yield* makeCore()
      const scope = yield* Scope.make()
      const entered = { waited: yield* Deferred.make<void>(), background: yield* Deferred.make<void>() }
      const stopped = { waited: yield* Deferred.make<string>(), background: yield* Deferred.make<string>() }
      // Each runs until it is interrupted, and says so when it is.
      const until = (which: "waited" | "background") => Deferred.succeed(entered[which], undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(stopped[which], `${which} interrupted`)),
      )
      yield* core.on(ticked, () => until("waited"), { wait: true, name: "host" })
      yield* core.on(tocked, () => until("background"), { name: "host" }).pipe(Scope.provide(scope))
      const limited = yield* core.publish(tick(1)).pipe(Effect.timeoutOption("20 millis"))
      yield* core.publish(probe)
      yield* Deferred.await(entered.background)
      yield* Scope.close(scope, Exit.void)
      return { limited: Option.isNone(limited), stopped: [yield* Deferred.await(stopped.waited), yield* Deferred.await(stopped.background)] }
    }).pipe(Effect.timeout("2 seconds")))
    expect(result.limited).toBe(true)
    expect(result.stopped).toEqual(["waited interrupted", "background interrupted"])
  })
})

describe("the publisher's own step, beforeHandOver", () => {
  /** A bus with a waiting listener, a background one and the stream, each writing down when it saw the event. */
  const ordered = (waited: Effect.Effect<void, Broken>) => Effect.gen(function* () {
    const core = yield* makeCore()
    const order = yield* Ref.make<ReadonlyArray<string>>([])
    const note = (line: string) => Ref.update(order, (all) => [...all, line])
    const heard = yield* Deferred.make<void>()
    yield* core.on(ticked, () => Effect.andThen(note("the waiting listener"), waited), { wait: true, name: "host" })
    yield* core.on(ticked, () => Effect.andThen(note("the background listener"), Deferred.succeed(heard, undefined)), { name: "host" })
    yield* Effect.forkScoped(Stream.runForEach(Stream.filter(core.events, (event) => event.name === ticked.name), () => note("the stream")), { startImmediately: true })
    return { core, note, order: Effect.andThen(Deferred.await(heard), Ref.get(order)) }
  })

  test("runs after the waiting listeners and before the event is handed to the background listeners and the stream", async () => {
    const order = await run(Effect.gen(function* () {
      const bus = yield* ordered(Effect.void)
      yield* bus.core.publish(tick(1), { beforeHandOver: bus.note("the publisher's step") })
      yield* bus.note("the publish returned")
      return yield* bus.order
    }).pipe(Effect.timeout("2 seconds")))
    expect(order.slice(0, 2)).toEqual(["the waiting listener", "the publisher's step"])
    // The background and the stream have it only after the step, in whatever order between them.
    expect(order.indexOf("the publisher's step")).toBeLessThan(order.indexOf("the background listener"))
    expect(order.indexOf("the publisher's step")).toBeLessThan(order.indexOf("the stream"))
  })

  test("runs whatever the waiting listeners did: when one fails, and when the publish is cut by a limit, still before the hand-over", async () => {
    const result = await run(Effect.gen(function* () {
      const failing = yield* ordered(Effect.fail(new Broken({ message: "no" })))
      const failed = yield* Effect.flip(failing.core.publish(tick(1), { beforeHandOver: failing.note("the publisher's step") }))
      const hanging = yield* ordered(Effect.uninterruptible(Effect.never))
      const limited = yield* hanging.core.publish(tick(1), { beforeHandOver: hanging.note("the publisher's step") }).pipe(Effect.timeoutOption("20 millis"))
      return { failed: failed._tag, limited: Option.isNone(limited), whenFailed: yield* failing.order, whenCut: yield* hanging.order }
    }).pipe(Effect.timeout("2 seconds")))
    expect(result.failed).toBe("ListenerFailed")
    expect(result.limited).toBe(true)
    for (const order of [result.whenFailed, result.whenCut]) {
      expect(order.slice(0, 2)).toEqual(["the waiting listener", "the publisher's step"])
      expect(order).toContain("the background listener")
    }
  })

  // The session plugin's close relies on it: the time left of its one `closeWait` may be none by the end's publish.
  test("runs, and the event is handed over, when the publish is cut by a limit that ran out before it began, wherever its fiber is preempted", async () => {
    const budgets = [3, 5, 8, 13, 2048]
    const results = await run(Effect.forEach(budgets, (budget) => Effect.scoped(Effect.gen(function* () {
      const hanging = yield* ordered(Effect.never)
      yield* hanging.core.publish(tick(1), { beforeHandOver: hanging.note("the publisher's step") }).pipe(Effect.timeoutOption("0 millis"))
      const order = yield* Effect.timeoutOption(hanging.order, "1 second")
      return Option.exists(order, (all) => all.includes("the publisher's step") && all.includes("the background listener")) ? "handed over" : `lost under budget ${budget}`
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget))), { concurrency: 1 }).pipe(Effect.timeout("4 seconds")))
    expect(results.filter((one) => one !== "handed over")).toEqual([])
  })
})
