import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, MutableRef, Option, PubSub, Ref, Stream } from "effect"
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
 * A listener the publisher waits for, in the order it registered. `later` collects the reports the publish makes after
 * its hand-over for the calls it stopped waiting for.
 */
interface Waiting {
  readonly key: number
  readonly event: EventName
  readonly run: (event: KernelEvent, stopped: Option.Option<Deferred.Deferred<void>>, later: Ref.Ref<ReadonlyArray<Effect.Effect<void>>>) => Effect.Effect<void, ListenerFailed>
}

/** Every listener call under way, so the Core's close interrupts them all; none is held once it closed. */
interface Calls {
  readonly closed: boolean
  readonly running: ReadonlySet<Fiber.Fiber<unknown, unknown>>
}

/** What a waiting listener's call a publisher stopped waiting for is reported as. */
const TOO_SLOW = "interrupted: it ran longer than its publisher waits for a listener"

/**
 * `Core` in one process: the waiting listeners in a list, in the order
 * they registered, and one bounded sliding hub for the background
 * listeners and the host's stream. A reader that falls more than
 * `capacity` events behind loses the oldest ones.
 *
 * A listener runs on a fiber of its own. Whoever waits for it stops
 * waiting the moment its own wait is interrupted, or its publisher's
 * signal to stop waiting comes, whether or not the listener can be
 * interrupted: so a limit put on a publish, and the close of a scope, hold
 * at their own time, and a listener cut short is interrupted, never waited
 * for, and reported by the one who stopped waiting.
 */
export const makeCore = Effect.fnUntraced(function* (options: KernelOptions = {}) {
  const hub = yield* Effect.acquireRelease(PubSub.sliding<KernelEvent>(options.capacity ?? DEFAULT_CAPACITY), PubSub.shutdown)
  const waiting = yield* Ref.make<ReadonlyArray<Waiting>>([])
  const keys = yield* Ref.make(0)
  const nextKey = Ref.getAndUpdate(keys, (next) => next + 1)

  /**
   * Every listener call under way, waiting or background, held while it runs and let go as it ends. The Core's close
   * first shuts the hub, so a publish whose call it cuts hands nothing over and says so, then interrupts every call,
   * waiting for none (a call inside an uninterruptible step ends when it leaves it); a call begun after is interrupted
   * at once.
   */
  const calls = yield* Ref.make<Calls>({ closed: false, running: new Set() })
  yield* Effect.addFinalizer(() => Effect.andThen(PubSub.shutdown(hub), Effect.flatMap(
    Ref.modify(calls, (now): readonly [ReadonlySet<Fiber.Fiber<unknown, unknown>>, Calls] => [now.running, { closed: true, running: new Set() }]),
    (running) => Effect.sync(() => running.forEach((fiber) => fiber.interruptUnsafe())),
  )))

  /**
   * Start a listener's call on a fiber of its own, at once, so a listener that does not suspend is done before anything
   * else runs, as if it were called in place; held among the Core's calls while it runs. A call that ended already is
   * not held; one held is let go by an observer of its fiber, called in the step that ends it, or at once when it ended
   * between the two, so none is held past its end. Once the Core closed, a call is interrupted as it starts.
   */
  const start = (own: Effect.Effect<void, ListenerFailed>) => Effect.flatMap(
    Effect.forkDetach(own, { startImmediately: true }),
    (fiber) => Effect.flatMap(
      Ref.modify(calls, (now): readonly [boolean, Calls] => now.closed ? [true, now] : fiber.pollUnsafe() !== undefined ? [false, now] : [false, { ...now, running: new Set([...now.running, fiber]) }]),
      (closed) => Effect.sync(() => {
        if (closed) fiber.interruptUnsafe()
        else fiber.addObserver(() => MutableRef.update(calls.ref, (now) => ({ ...now, running: new Set(Array.from(now.running).filter((other) => other !== fiber)) })))
        return fiber
      }),
    ),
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
   * Call a listener on a fiber of its own and wait for it. When the wait is
   * interrupted it returns at once, whatever the listener is doing: `cut`
   * runs, and the listener is interrupted behind the one who waited. When
   * `stopped` is done first, or was done before the call, it returns at once
   * too: a listener that ended by then has its failure reported, failing
   * nobody; one still running is interrupted, waited for by nobody, and
   * reported once (`tooSlow`). Each report is made after the hand-over
   * (`later`). A waiting call marks the listener's own fiber
   * (`waitingDelivery`).
   */
  const call = (event: KernelEvent, run: Effect.Effect<void, ListenerFailed>, cut: Effect.Effect<void>, marked: boolean, stopped: Option.Option<Deferred.Deferred<void>>, tooSlow: ListenerFailed, later: (report: Effect.Effect<void>) => Effect.Effect<void>) =>
    Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      const own = marked ? Effect.withFiber((fiber) => Effect.provideService(run, WaitingCall, Option.some({ fiber: fiber.id, event }))) : run
      const fiber = yield* start(own)
      // The publisher stopped waiting: a call that ended has its failure reported; one that runs on is interrupted.
      const stop = Effect.suspend(() => {
        const ended = fiber.pollUnsafe()
        if (ended !== undefined) return later(reportExit(event, ended))
        fiber.interruptUnsafe()
        return later(report(event, tooSlow))
      })
      const waited = Option.match(stopped, {
        onNone: () => Fiber.join(fiber),
        // Once the publisher stopped waiting the race is not run, so a listener that ended at once does not win it,
        // and fails nothing.
        onSome: (signal) => Effect.flatMap(Deferred.isDone(signal), (already) => already ? stop : Effect.flatMap(
          Effect.raceFirst(Effect.map(Fiber.await(fiber), Option.some), Effect.as(Deferred.await(signal), Option.none())),
          (ended) => Option.match(ended, {
            onSome: (exit) => exit,
            onNone: () => stop,
          }),
        )),
      })
      return yield* restore(waited).pipe(
        Effect.onInterrupt(() => Effect.andThen(cut, Effect.sync(() => fiber.interruptUnsafe()))),
      )
    }))

  /** Run a waiting listener, unless its scope closed since the publish began. */
  const stillWaiting = (listener: Waiting, event: KernelEvent, stopped: Option.Option<Deferred.Deferred<void>>, later: Ref.Ref<ReadonlyArray<Effect.Effect<void>>>) =>
    Effect.flatMap(Ref.get(waiting), (now) => now.some((entry) => entry.key === listener.key) ? listener.run(event, stopped, later) : Effect.void)

  /** The publisher's signal to stop waiting, as a latch its listeners' calls look at, made for the length of `use`. */
  const stopSignal = <A, E>(stopWaiting: Effect.Effect<void> | undefined, use: (stopped: Option.Option<Deferred.Deferred<void>>) => Effect.Effect<A, E>) =>
    stopWaiting === undefined ? use(Option.none()) : Effect.flatMap(Deferred.make<void>(), (stopped) => Effect.flatMap(
      Effect.forkDetach(Effect.andThen(stopWaiting, Deferred.succeed(stopped, undefined)), { startImmediately: true }),
      (signalling) => use(Option.some(stopped)).pipe(Effect.ensuring(Effect.forkDetach(Fiber.interrupt(signalling)))),
    ))

  // Waiting listeners first, in registration order; then the publisher's own step; then the hub, whatever they did, so
  // the stream shows what the journal holds. A reader of the hub hears of the event only once it was handed over. By
  // default the first failure stops the waiting listeners after it and fails the publish; told to report, every one runs,
  // and each failure is reported after the hand-over, in the order the listeners ran, then each call the publisher
  // stopped waiting for. A hub that took nothing (the Core closed) is a publish that handed nothing over: the
  // publisher's defect, whatever its listeners did, never a success.
  function publish(event: KernelEvent, options: PublishOptions & { readonly listenerFailures: "report" }): Effect.Effect<void>
  function publish(event: KernelEvent, options?: PublishOptions): Effect.Effect<void, ListenerFailed>
  function publish(event: KernelEvent, options?: PublishOptions): Effect.Effect<void, ListenerFailed> {
    const reporting = options?.listenerFailures === "report"
    // Masked from the start, so an interrupt before the listeners are called still runs the step and the hand-over.
    return Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      const failed = yield* Ref.make<ReadonlyArray<ListenerFailed>>([])
      const later = yield* Ref.make<ReadonlyArray<Effect.Effect<void>>>([])
      const handed = yield* Ref.make(false)
      const published = yield* Effect.exit(stopSignal(options?.stopWaiting, (stopped) => {
        const run = (listener: Waiting) => reporting
          ? stillWaiting(listener, event, stopped, later).pipe(Effect.catchTag("ListenerFailed", (failure) => Ref.update(failed, (all) => [...all, failure])))
          : stillWaiting(listener, event, stopped, later)
        return restore(Ref.get(waiting).pipe(
          Effect.flatMap((listeners) => Effect.forEach(listeners.filter((listener) => listener.event === event.name), run, { concurrency: 1, discard: true })),
        )).pipe(
          Effect.ensuring(options?.beforeHandOver ?? Effect.void),
          Effect.ensuring(Effect.flatMap(hand(event), (took) => Ref.set(handed, took))),
          Effect.ensuring(Effect.flatMap(Ref.get(failed), (all) => Effect.forEach(all, (failure) => report(event, failure), { concurrency: 1, discard: true }))),
          Effect.ensuring(Effect.flatMap(Ref.get(later), (all) => Effect.forEach(all, (record) => record, { concurrency: 1, discard: true }))),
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
      // A waiting listener cut short is reported by name, by the publisher: it was interrupted, or it ran past the
      // publisher's wait. Every event calls it afresh: nothing of an earlier call it was cut from holds it back.
      const waited = (event: KernelEvent, stopped: Option.Option<Deferred.Deferred<void>>, later: Ref.Ref<ReadonlyArray<Effect.Effect<void>>>) => !ofDefinition(event)
        ? Effect.void
        : call(event, run(event), report(event, failed(event, "interrupted before it finished")), true, stopped, failed(event, TOO_SLOW), (report) => Ref.update(later, (all) => [...all, report]))
      yield* Effect.acquireRelease(
        Ref.update(waiting, (all) => [...all, { key, event: definition.name, run: waited }]),
        () => Ref.update(waiting, (all) => all.filter((entry) => entry.key !== key)),
      )
      return
    }
    // Subscribed before `on` returns, so the listener misses nothing published after it.
    const subscription = yield* PubSub.subscribe(hub)
    // Its scope's close stops the wait for a call under way, and the call behind it: no report, the listener is going.
    yield* Effect.forkScoped(Effect.forever(PubSub.take(subscription).pipe(
      Effect.flatMap((next) => ofDefinition(next)
        ? call(next, run(next), Effect.void, false, Option.none(), failed(next, TOO_SLOW), (report) => report).pipe(Effect.catchTag("ListenerFailed", (failure) => report(next, failure)))
        : Effect.void),
    )))
  })

  return Core.of({ publish, on, events: Stream.fromPubSub(hub) })
})

const defaultKernel: Layer.Layer<Core> = Layer.effect(Core, makeCore())

/**
 * The kernel of an agent, as a layer: `Core`, the events of the agent in
 * one process, and nothing else. Every other part is a layer of its own,
 * composed over this one: sessions and their storage, and every workflow.
 *
 * With default options, one `Layer` value is returned so Effect's layer
 * memoization shares one `Core` bus across every branch built in the same
 * scope, while separate `Effect.provide` scopes still build independent buses.
 *
 * @public
 */
export const kernel = (options?: KernelOptions): Layer.Layer<Core> =>
  options?.capacity === undefined ? defaultKernel : Layer.effect(Core, makeCore(options))
