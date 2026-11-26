import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Option, PubSub, Ref, Stream } from "effect"
import type { Schema } from "effect"
import { Core } from "./core.port.js"
import type { ListenOptions, PublishOptions } from "./core.port.js"
import { dataOf, reasonOf } from "./event.entity.functions.js"
import { ListenerFailed } from "./event.entity.js"
import type { DeliveryOf, EventDefinition, KernelEvent } from "./event.entity.js"
import type { EventName } from "./ids.entity.js"
import { listenerFailed } from "./vocabulary.entity.functions.js"
import { listenerFailedEvent } from "./vocabulary.entity.js"

/**
 * How an agent's kernel is set up: how `Core` delivers events, and
 * nothing of a workflow.
 *
 * @public
 */
export interface KernelOptions {
  /** How many events background delivery holds for a reader that is behind, before it loses the oldest. 256 when left out. */
  readonly capacity?: number
}

const DEFAULT_CAPACITY = 256

/** The waiting listener's call a fiber runs, by that fiber's id: its forks inherit it, and are told apart by their own id. */
const WaitingCall = Context.Reference<Option.Option<{ readonly fiber: number; readonly event: KernelEvent }>>("@xandreed/core/WaitingCall", { defaultValue: () => Option.none() })

/**
 * The event the running fiber is a waiting listener's own call of, as `makeCore` publishes it: the very event given to
 * `publish`, while its publisher waits for the call. None on any other fiber: a fiber the listener forks (a timeout, a
 * race, a worker), a background listener's, the publisher's. A part that must tell a listener's own write from any
 * other reads it (the session plugin: a waiting listener's write to its session does not wait for its own
 * announcement, which comes after the one it is part of). A `Core` not made by `makeCore` marks no call.
 *
 * @public
 */
export const waitingDelivery: Effect.Effect<Option.Option<KernelEvent>> = Effect.withFiber((fiber) =>
  Effect.map(WaitingCall, (call) => Option.flatMap(call, (marked) => marked.fiber === fiber.id ? Option.some(marked.event) : Option.none())))

/**
 * A listener the publisher waits for, in the order it registered. `missed` collects what the publish records after
 * its hand-over for a listener it did not call (`Left`).
 */
interface Waiting {
  readonly key: number
  readonly event: EventName
  readonly run: (event: KernelEvent, stopped: Option.Option<Deferred.Deferred<void>>, missed: Ref.Ref<ReadonlyArray<Effect.Effect<void>>>) => Effect.Effect<void, ListenerFailed>
}

/**
 * A waiting listener's call a publisher left running (`key`, the listener; `session`, the event's), the fiber that
 * watches it, and the events of that session the listener was not given while this call ran: counted on this call
 * alone, the first kept, and reported once, when this call ends (`describe`).
 */
interface LeftCall {
  readonly key: number
  readonly session: string
  readonly listener: Fiber.Fiber<void, ListenerFailed>
  readonly watcher: Fiber.Fiber<void>
  readonly missed: number
  readonly first: Option.Option<KernelEvent>
  readonly describe: (first: KernelEvent, count: number) => ListenerFailed
}

/**
 * Every left call, in one `Ref`; once the Core closed, a call left is interrupted at once. `full` holds the listeners
 * that reached `LEFT_LIMIT` calls left running and were told so, once, until one of those calls ends.
 */
interface Left {
  readonly closed: boolean
  readonly calls: ReadonlyArray<LeftCall>
  readonly full: ReadonlySet<number>
}

/**
 * Why a waiting listener is not called for an event: behind its call left running for the event's session (some), or
 * with `LEFT_LIMIT` calls left running (none).
 */
type Skipped = Option.Option<Fiber.Fiber<void, ListenerFailed>>

/** How many calls of one waiting listener may be left running at once: past it the listener is not called at all. */
const LEFT_LIMIT = 8

const running = (call: LeftCall) => call.listener.pollUnsafe() === undefined

/**
 * `Core` in one process: the waiting listeners in a list, in the order
 * they registered, and one bounded sliding hub for the background
 * listeners and the host's stream. A reader that falls more than
 * `capacity` events behind loses the oldest ones.
 *
 * A listener runs on a fiber of its own. Whoever waits for it stops
 * waiting the moment its own wait is interrupted, whether or not the
 * listener can be interrupted: so a limit put on a publish, and the close
 * of a scope, hold at their own time, and a listener cut short is reported
 * by the one who stopped waiting.
 */
export const makeCore = Effect.fnUntraced(function* (options: KernelOptions = {}) {
  const hub = yield* Effect.acquireRelease(PubSub.sliding<KernelEvent>(options.capacity ?? DEFAULT_CAPACITY), PubSub.shutdown)
  const waiting = yield* Ref.make<ReadonlyArray<Waiting>>([])
  const keys = yield* Ref.make(0)
  const nextKey = Ref.getAndUpdate(keys, (next) => next + 1)

  /**
   * The waiting listeners' calls left running by a publisher that stopped waiting (`stopWaiting`, `Left`), moved only
   * by a `Ref.modify`: a call is added by `leave` and removed by its watcher when it ends. While a listener has a call
   * left running for a session, it is not called for that session's events; it is for any other's, until it has
   * `LEFT_LIMIT` calls left running. A listener's unregistering, and the Core's close, interrupt its calls left,
   * waiting for none; one left after the close is interrupted at once.
   */
  const left = yield* Ref.make<Left>({ closed: false, calls: [], full: new Set() })
  const stop = (call: { readonly listener: Fiber.Fiber<void, ListenerFailed>; readonly watcher: Fiber.Fiber<void> }) => {
    call.watcher.interruptUnsafe()
    call.listener.interruptUnsafe()
  }
  yield* Effect.addFinalizer(() => Effect.flatMap(
    Ref.modify(left, (now): readonly [ReadonlyArray<LeftCall>, Left] => [now.calls, { closed: true, calls: [], full: new Set() }]),
    (calls) => Effect.sync(() => calls.forEach(stop)),
  ))
  /** Drop and interrupt every call left of a listener that is unregistered. */
  const dropLeft = (key: number) => Effect.flatMap(
    Ref.modify(left, (now): readonly [ReadonlyArray<LeftCall>, Left] => [
      now.calls.filter((call) => call.key === key),
      { ...now, calls: now.calls.filter((call) => call.key !== key), full: new Set(Array.from(now.full).filter((other) => other !== key)) },
    ]),
    (calls) => Effect.sync(() => calls.forEach(stop)),
  )

  /** Hand the event to the hub, and say whether it took it: a hub the Core's close shut down takes nothing. */
  const hand = (event: KernelEvent) => PubSub.publish(hub, event)

  // A failure nobody can fail for becomes `core.listener.failed`, handed to the hub and waited for by nobody: no
  // listener can hold the report. A listener of that event that fails is logged, never reported again.
  const report = (event: KernelEvent, failure: ListenerFailed): Effect.Effect<void> =>
    event.name === listenerFailedEvent.name
      ? Effect.logWarning(`a listener of ${event.name} failed`, failure.listener, failure.message)
      : Effect.asVoid(hand(listenerFailed(event, failure)))

  /** A failure a listener ended with, reported; nothing for one that did not fail. */
  const reportExit = (event: KernelEvent, exit: Exit.Exit<void, ListenerFailed>) =>
    Exit.isFailure(exit) ? Option.match(Cause.findErrorOption(exit.cause), { onNone: () => Effect.void, onSome: (failure) => report(event, failure) }) : Effect.void

  /**
   * Leave a waiting listener's call running: a fiber of its own watches it, and when it ends forgets it, reports the
   * failure it ended with and, once its group has no call left running, the events of the session it was not given
   * meanwhile, in one report. A call already ended is reported at once and never left; one left once the Core closed is
   * interrupted at once.
   */
  const leave = (key: number, event: KernelEvent, fiber: Fiber.Fiber<void, ListenerFailed>, describe: LeftCall["describe"], later: (report: Effect.Effect<void>) => Effect.Effect<void>) => Effect.suspend(() => {
    const ended = fiber.pollUnsafe()
    // Ended already: its failure is reported after the event's hand-over, as every report of a publish is.
    if (ended !== undefined) return later(reportExit(event, ended))
    // Forgotten in one step, with the misses counted on it: a listener that was full is told of again when next full.
    const forget = Ref.modify(left, (now): readonly [Option.Option<LeftCall>, Left] => {
      const at = now.calls.find((call) => call.listener === fiber)
      if (at === undefined) return [Option.none(), now]
      return [Option.some(at), { ...now, calls: now.calls.filter((call) => call !== at), full: new Set(Array.from(now.full).filter((other) => other !== key)) }]
    })
    const missedReport = (done: Option.Option<LeftCall>) => Option.match(Option.flatMap(done, (at) => Option.map(at.first, (first) => [at, first] as const)), {
      onNone: () => Effect.void,
      onSome: ([at, first]) => report(first, at.describe(first, at.missed)),
    })
    return Effect.flatMap(
      Effect.forkDetach(Effect.flatMap(Fiber.await(fiber), (exit) => Effect.flatMap(forget, (done) => Effect.andThen(reportExit(event, exit), missedReport(done))))),
      (watcher) => Effect.flatMap(Ref.modify(left, (now): readonly [boolean, Left] => {
        if (now.closed) return [true, now]
        // A call that ended since its watcher was forked is not added: the watcher, which reports it, has nothing to forget.
        if (fiber.pollUnsafe() !== undefined) return [false, now]
        return [false, { ...now, calls: [...now.calls, { key, session: event.session, listener: fiber, watcher, missed: 0, first: Option.none(), describe }] }]
      }), (closed) => closed
        ? Effect.sync(() => stop({ listener: fiber, watcher }))
        // A listener unregistered while its publisher waited dropped its calls before this one was left: dropped now. Its
        // unregistering takes it off `waiting` before it drops, so one of the two always sees the other.
        : Effect.flatMap(Ref.get(waiting), (now) => now.some((entry) => entry.key === key) ? Effect.void : dropLeft(key))),
    )
  })

  /**
   * Record, after the hand-over, an event a listener was not given: counted on its oldest call left running for the
   * session, and reported once when that call ends (the first miss of its stretch also logged at once, so a call that
   * never ends is seen); reported at once if that call ended since. A listener not given it because it has
   * `LEFT_LIMIT` calls left running is reported once, until one of them ends.
   */
  const missedBy = (key: number, event: KernelEvent, skipped: Skipped, describe: LeftCall["describe"], full: (event: KernelEvent) => ListenerFailed) => Effect.flatten(Ref.modify(left, (now): readonly [Effect.Effect<void>, Left] => Option.match(skipped, {
    // Counted on the call it was skipped behind, never on a later one; that call forgotten since, it is reported at once.
    onSome: (behind) => {
      const at = now.calls.find((call) => call.listener === behind)
      if (at === undefined) return [report(event, describe(event, 1)), now]
      const first = at.missed === 0
        ? Effect.logWarning(`a waiting listener still runs on an earlier event of session ${event.session}: it is not called for ${event.name}, nor for the session's events after it until it ends`, describe(event, 1).listener)
        : Effect.void
      return [first, { ...now, calls: now.calls.map((call) => call === at ? { ...at, missed: at.missed + 1, first: Option.orElse(at.first, () => Option.some(event)) } : call) }]
    },
    onNone: () => now.full.has(key) ? [Effect.void, now] : [report(event, full(event)), { ...now, full: new Set([...now.full, key]) }],
  })))

  /**
   * Whether a listener is not called for the event, and why (`Skipped`): it has a call left running for the event's
   * session, the oldest of which it is skipped behind, or `LEFT_LIMIT` calls left running in all.
   */
  const stuck = (key: number, event: KernelEvent) => Effect.map(Ref.get(left), (now): Option.Option<Skipped> => {
    const its = now.calls.filter((call) => call.key === key && running(call))
    const behind = its.find((call) => call.session === event.session)
    if (behind !== undefined) return Option.some(Option.some(behind.listener))
    return its.length >= LEFT_LIMIT ? Option.some(Option.none()) : Option.none()
  })

  /**
   * Call a listener on a fiber of its own and wait for it. When the wait is
   * interrupted it returns at once, whatever the listener is doing: `cut`
   * runs, and the listener is interrupted behind the one who waited. When
   * `stopped` is done first, or was done before the call, it returns at once
   * too, and leaves the listener running (`leave`), whatever it did: one
   * that failed as it was called is reported, and fails nobody. A waiting
   * call marks the listener's own fiber (`waitingDelivery`).
   */
  const call = (key: number, event: KernelEvent, run: Effect.Effect<void, ListenerFailed>, cut: Effect.Effect<void>, marked: boolean, stopped: Option.Option<Deferred.Deferred<void>>, describe: LeftCall["describe"], later: (report: Effect.Effect<void>) => Effect.Effect<void> = (report) => report) =>
    Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      const own = marked ? Effect.withFiber((fiber) => Effect.provideService(run, WaitingCall, Option.some({ fiber: fiber.id, event }))) : run
      // Started at once, so a listener that does not suspend is done before anything else runs, as if it were called in place.
      const fiber = yield* Effect.forkDetach(own, { startImmediately: true })
      const waited = Option.match(stopped, {
        onNone: () => Fiber.join(fiber),
        // Once the publisher stopped waiting, a call is left as the ones before it were: the race is not run, so a
        // listener that ended at once does not win it, and fails nothing.
        onSome: (signal) => Effect.flatMap(Deferred.isDone(signal), (already) => already ? leave(key, event, fiber, describe, later) : Effect.flatMap(
          Effect.raceFirst(Effect.map(Fiber.await(fiber), Option.some), Effect.as(Deferred.await(signal), Option.none())),
          (ended) => Option.match(ended, {
            onSome: (exit) => exit,
            onNone: () => leave(key, event, fiber, describe, later),
          }),
        )),
      })
      return yield* restore(waited).pipe(
        Effect.onInterrupt(() => Effect.andThen(cut, Effect.forkDetach(Fiber.interrupt(fiber)))),
      )
    }))

  /** Run a waiting listener, unless its scope closed since the publish began. */
  const stillWaiting = (listener: Waiting, event: KernelEvent, stopped: Option.Option<Deferred.Deferred<void>>, missed: Ref.Ref<ReadonlyArray<Effect.Effect<void>>>) =>
    Effect.flatMap(Ref.get(waiting), (now) => now.some((entry) => entry.key === listener.key) ? listener.run(event, stopped, missed) : Effect.void)

  /** The publisher's signal to stop waiting, as a latch its listeners' calls look at, made for the length of `use`. */
  const stopSignal = <A, E>(stopWaiting: Effect.Effect<void> | undefined, use: (stopped: Option.Option<Deferred.Deferred<void>>) => Effect.Effect<A, E>) =>
    stopWaiting === undefined ? use(Option.none()) : Effect.flatMap(Deferred.make<void>(), (stopped) => Effect.flatMap(
      Effect.forkDetach(Effect.andThen(stopWaiting, Deferred.succeed(stopped, undefined)), { startImmediately: true }),
      (signalling) => use(Option.some(stopped)).pipe(Effect.ensuring(Effect.forkDetach(Fiber.interrupt(signalling)))),
    ))

  // Waiting listeners first, in registration order; then the publisher's own step; then the hub, whatever they did, so
  // the stream shows what the journal holds. A reader of the hub hears of the event only once it was handed over. By
  // default the first failure stops the waiting listeners after it and fails the publish; told to report, every one runs,
  // and each failure is reported after the hand-over, in the order the listeners ran, then each event a stuck
  // listener was not given recorded (`missedBy`). A hub that took nothing (the Core closed) is a publish that handed
  // nothing over: the publisher's defect, whatever its listeners did, never a success.
  function publish(event: KernelEvent, options: PublishOptions & { readonly listenerFailures: "report" }): Effect.Effect<void>
  function publish(event: KernelEvent, options?: PublishOptions): Effect.Effect<void, ListenerFailed>
  function publish(event: KernelEvent, options?: PublishOptions): Effect.Effect<void, ListenerFailed> {
    const reporting = options?.listenerFailures === "report"
    // Masked from the start, so an interrupt before the listeners are called still runs the step and the hand-over.
    return Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      const failed = yield* Ref.make<ReadonlyArray<ListenerFailed>>([])
      const missed = yield* Ref.make<ReadonlyArray<Effect.Effect<void>>>([])
      const handed = yield* Ref.make(false)
      const published = yield* Effect.exit(stopSignal(options?.stopWaiting, (stopped) => {
        const run = (listener: Waiting) => reporting
          ? stillWaiting(listener, event, stopped, missed).pipe(Effect.catchTag("ListenerFailed", (failure) => Ref.update(failed, (all) => [...all, failure])))
          : stillWaiting(listener, event, stopped, missed)
        return restore(Ref.get(waiting).pipe(
          Effect.flatMap((listeners) => Effect.forEach(listeners.filter((listener) => listener.event === event.name), run, { concurrency: 1, discard: true })),
        )).pipe(
          Effect.ensuring(options?.beforeHandOver ?? Effect.void),
          Effect.ensuring(Effect.flatMap(hand(event), (took) => Ref.set(handed, took))),
          Effect.ensuring(Effect.flatMap(Ref.get(failed), (all) => Effect.forEach(all, (failure) => report(event, failure), { concurrency: 1, discard: true }))),
          Effect.ensuring(Effect.flatMap(Ref.get(missed), (all) => Effect.forEach(all, (record) => record, { concurrency: 1, discard: true }))),
        )
      }))
      // Not handed over is one outcome whatever the listeners did: a listener's failure is no answer to a publish whose
      // event never reached the hub.
      if (!(yield* Ref.get(handed))) {
        return yield* Effect.die(new Error(`${event.name} of session ${event.session} was not handed over: the Core it was published on is closed`))
      }
      return yield* published
    }))
  }

  const on = Effect.fnUntraced(function* <Definition extends EventDefinition<Schema.Json>, E>(definition: Definition, handler: (event: DeliveryOf<Definition>) => Effect.Effect<void, E>, options: ListenOptions) {
    const listener = options.name
    // An event is the definition's when it has its name and its kind: a live event published under a stored
    // definition's name is not a record, and a handler written for records is not given it.
    const ofDefinition = (event: KernelEvent) => event.name === definition.name && (event._tag === "Stored") === (definition.kind === "stored")
    const failed = (event: KernelEvent, message: string, cause?: unknown) =>
      new ListenerFailed({ listener, event: event.name, message, ...(cause === undefined ? {} : { cause }) })
    const run = (event: KernelEvent): Effect.Effect<void, ListenerFailed> =>
      Option.match(dataOf(definition, event), {
        onNone: () => Effect.fail(failed(event, "the event's data is not what the listener's definition describes")),
        // Whatever the handler ends with is its own failure, an interrupt it was not sent included (`Effect.interrupt`,
        // a join of an interrupted fiber): only the interruption of whoever waits for it is the cut, and `call` sees that.
        // A handler that throws as it is called, before it gives an effect, has that throw as its own failure too.
        onSome: (data): Effect.Effect<void, ListenerFailed> => Effect.suspend(() => handler({ ...event, data } as DeliveryOf<Definition>)).pipe(
          Effect.catchCause((cause) => Effect.fail(failed(event, reasonOf(cause), Cause.squash(cause)))),
        ),
      })
    const key = yield* nextKey
    // `core.listener.failed` is never waited for: a report must not be held by the listeners it is for.
    if (options.wait === true && definition.name !== listenerFailedEvent.name) {
      // A waiting listener cut short is reported by name, by the publisher that stopped waiting: it was interrupted, or its limit ran out.
      // A listener still running on an event of a session a publisher left it on is not called for that session's later
      // events until that call ends (it is for other sessions'): what it misses is counted and reported once, after the
      // hand-over of the events, when its last call left for the session ends, so a stuck listener is left once, never
      // once per event, and its reports never crowd the events out of the stream. One whose left call has ended, its
      // watcher not yet run, is called.
      const describe = (first: KernelEvent, count: number) =>
        failed(first, `not called for ${count} event${count === 1 ? "" : "s"} of its session, from this one on, while it still ran on an earlier one a publisher stopped waiting for`)
      const full = (event: KernelEvent) =>
        failed(event, `not called from this event on: ${LEFT_LIMIT} of its calls are still running on earlier events publishers stopped waiting for, and it is called again once one ends`)
      const waited = (event: KernelEvent, stopped: Option.Option<Deferred.Deferred<void>>, missed: Ref.Ref<ReadonlyArray<Effect.Effect<void>>>) => !ofDefinition(event) ? Effect.void : Effect.flatMap(stuck(key, event), Option.match({
        onSome: (skipped) => Ref.update(missed, (all) => [...all, missedBy(key, event, skipped, describe, full)]),
        onNone: () => call(key, event, run(event), report(event, failed(event, "interrupted before it finished")), true, stopped, describe, (report) => Ref.update(missed, (all) => [...all, report])),
      }))
      // Unregistered, it is called no more, and its calls left running are interrupted and forgotten.
      yield* Effect.acquireRelease(
        Ref.update(waiting, (all) => [...all, { key, event: definition.name, run: waited }]),
        () => Effect.andThen(Ref.update(waiting, (all) => all.filter((entry) => entry.key !== key)), dropLeft(key)),
      )
      return
    }
    // Subscribed before `on` returns, so the listener misses nothing published after it.
    const subscription = yield* PubSub.subscribe(hub)
    // Its scope's close stops the wait for a call under way, and the call behind it: no report, the listener is going.
    yield* Effect.forkScoped(Effect.forever(PubSub.take(subscription).pipe(
      Effect.flatMap((next) => ofDefinition(next)
        ? call(key, next, run(next), Effect.void, false, Option.none(), (first) => failed(first, "not called")).pipe(Effect.catchTag("ListenerFailed", (failure) => report(next, failure)))
        : Effect.void),
    )))
  })

  return Core.of({ publish, on, events: Stream.fromPubSub(hub) })
})

/**
 * The kernel of an agent, as a layer: `Core`, the events of the agent in
 * one process, and nothing else. Every other part is a layer of its own,
 * composed over this one: sessions and their storage, and every workflow.
 *
 * @public
 */
export const kernel = (options: KernelOptions = {}): Layer.Layer<Core> => Layer.effect(Core, makeCore(options))
