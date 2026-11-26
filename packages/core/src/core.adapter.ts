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

/** A listener the publisher waits for, in the order it registered. */
interface Waiting {
  readonly key: number
  readonly event: EventName
  readonly run: (event: KernelEvent, stopped: Option.Option<Deferred.Deferred<void>>) => Effect.Effect<void, ListenerFailed>
}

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
   * The waiting listeners left running by a publisher that stopped waiting (`stopWaiting`), by listener: each with the
   * fiber that watches it, reports its failure and forgets it when it ends. A listener is left once at a time: while it
   * is here it is not called again. The Core's close interrupts each, waiting for none.
   */
  const left = yield* Ref.make<ReadonlyMap<number, { readonly listener: Fiber.Fiber<void, ListenerFailed>; readonly watcher: Fiber.Fiber<void> }>>(new Map())
  yield* Effect.addFinalizer(() => Effect.flatMap(Ref.getAndSet(left, new Map()), (all) => Effect.sync(() => all.forEach(({ listener, watcher }) => {
    watcher.interruptUnsafe()
    listener.interruptUnsafe()
  }))))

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
   * Leave a waiting listener's call running: a fiber of its own watches it, forgets it and reports the failure it ends
   * with. A call already ended is reported at once and never left.
   */
  const leave = (key: number, event: KernelEvent, fiber: Fiber.Fiber<void, ListenerFailed>) => Effect.suspend(() => {
    const ended = fiber.pollUnsafe()
    if (ended !== undefined) return reportExit(event, ended)
    const forget = Ref.update(left, (all) => all.get(key)?.listener === fiber ? new Map(Array.from(all).filter(([other]) => other !== key)) : all)
    return Effect.flatMap(
      Effect.forkDetach(Effect.flatMap(Fiber.await(fiber), (exit) => Effect.andThen(forget, reportExit(event, exit)))),
      (watcher) => Ref.update(left, (all) => new Map([...all, [key, { listener: fiber, watcher }]])),
    )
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
  const call = (key: number, event: KernelEvent, run: Effect.Effect<void, ListenerFailed>, cut: Effect.Effect<void>, marked: boolean, stopped: Option.Option<Deferred.Deferred<void>>) =>
    Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      const own = marked ? Effect.withFiber((fiber) => Effect.provideService(run, WaitingCall, Option.some({ fiber: fiber.id, event }))) : run
      // Started at once, so a listener that does not suspend is done before anything else runs, as if it were called in place.
      const fiber = yield* Effect.forkDetach(own, { startImmediately: true })
      const waited = Option.match(stopped, {
        onNone: () => Fiber.join(fiber),
        // Once the publisher stopped waiting, a call is left as the ones before it were: the race is not run, so a
        // listener that ended at once does not win it, and fails nothing.
        onSome: (stop) => Effect.flatMap(Deferred.isDone(stop), (already) => already ? leave(key, event, fiber) : Effect.flatMap(
          Effect.raceFirst(Effect.map(Fiber.await(fiber), Option.some), Effect.as(Deferred.await(stop), Option.none())),
          (ended) => Option.match(ended, {
            onSome: (exit) => exit,
            onNone: () => leave(key, event, fiber),
          }),
        )),
      })
      return yield* restore(waited).pipe(
        Effect.onInterrupt(() => Effect.andThen(cut, Effect.forkDetach(Fiber.interrupt(fiber)))),
      )
    }))

  /** Run a waiting listener, unless its scope closed since the publish began. */
  const stillWaiting = (listener: Waiting, event: KernelEvent, stopped: Option.Option<Deferred.Deferred<void>>) =>
    Effect.flatMap(Ref.get(waiting), (now) => now.some((entry) => entry.key === listener.key) ? listener.run(event, stopped) : Effect.void)

  /** The publisher's signal to stop waiting, as a latch its listeners' calls look at, made for the length of `use`. */
  const stopSignal = <A, E>(stopWaiting: Effect.Effect<void> | undefined, use: (stopped: Option.Option<Deferred.Deferred<void>>) => Effect.Effect<A, E>) =>
    stopWaiting === undefined ? use(Option.none()) : Effect.flatMap(Deferred.make<void>(), (stopped) => Effect.flatMap(
      Effect.forkDetach(Effect.andThen(stopWaiting, Deferred.succeed(stopped, undefined)), { startImmediately: true }),
      (signalling) => use(Option.some(stopped)).pipe(Effect.ensuring(Effect.forkDetach(Fiber.interrupt(signalling)))),
    ))

  // Waiting listeners first, in registration order; then the publisher's own step; then the hub, whatever they did, so
  // the stream shows what the journal holds. A reader of the hub hears of the event only once it was handed over. By
  // default the first failure stops the waiting listeners after it and fails the publish; told to report, every one runs,
  // and each failure is reported after the hand-over, in the order the listeners ran.
  function publish(event: KernelEvent, options: PublishOptions & { readonly listenerFailures: "report" }): Effect.Effect<void>
  function publish(event: KernelEvent, options?: PublishOptions): Effect.Effect<void, ListenerFailed>
  function publish(event: KernelEvent, options?: PublishOptions): Effect.Effect<void, ListenerFailed> {
    const reporting = options?.listenerFailures === "report"
    return Effect.flatMap(Ref.make<ReadonlyArray<ListenerFailed>>([]), (failed) => stopSignal(options?.stopWaiting, (stopped) => {
      const run = (listener: Waiting) => reporting
        ? stillWaiting(listener, event, stopped).pipe(Effect.catchTag("ListenerFailed", (failure) => Ref.update(failed, (all) => [...all, failure])))
        : stillWaiting(listener, event, stopped)
      return Effect.uninterruptibleMask((restore) => restore(Ref.get(waiting).pipe(
        Effect.flatMap((listeners) => Effect.forEach(listeners.filter((listener) => listener.event === event.name), run, { concurrency: 1, discard: true })),
      )).pipe(
        Effect.ensuring(options?.beforeHandOver ?? Effect.void),
        Effect.ensuring(hand(event)),
        Effect.ensuring(Effect.flatMap(Ref.get(failed), (all) => Effect.forEach(all, (failure) => report(event, failure), { concurrency: 1, discard: true }))),
      ))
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
      // A listener still running on an event a publisher left it on is not called again until that call ends: the event
      // it misses is reported, so a stuck listener is left once, never once per event.
      // One whose left call has ended, its watcher not yet run, is called.
      const waited = (event: KernelEvent, stopped: Option.Option<Deferred.Deferred<void>>) => !ofDefinition(event) ? Effect.void : Effect.flatMap(Ref.get(left), (now) => Option.exists(Option.fromNullishOr(now.get(key)), (entry) => entry.listener.pollUnsafe() === undefined)
        ? report(event, failed(event, "not called: it is still running on an earlier event a publisher stopped waiting for"))
        : call(key, event, run(event), report(event, failed(event, "interrupted before it finished")), true, stopped))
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
        ? call(key, next, run(next), Effect.void, false, Option.none()).pipe(Effect.catchTag("ListenerFailed", (failure) => report(next, failure)))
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
