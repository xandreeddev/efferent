import { Context } from "effect"
import type { Effect, Schema, Scope, Stream } from "effect"
import type { DeliveryOf, EventDefinition, KernelEvent, ListenerFailed } from "./event.entity.js"

/**
 * How a listener takes part: its name, and whether the publisher waits for it.
 *
 * @public
 */
export interface ListenOptions {
  /** The listener's name, as a failure of it is reported: the plugin's own name, as a rule. */
  readonly name: string
  /** The publisher waits for this listener, and fails if it fails. */
  readonly wait?: boolean
}

/**
 * What a publisher may add to a publish.
 *
 * @public
 */
export interface PublishOptions {
  /**
   * A step of the publisher's own between the two halves of a publish: it
   * runs after the waiting listeners, whatever they did, and before the
   * event is handed to the background listeners and the stream. The session
   * plugin frees a session there, so whoever hears of a turn's end in the
   * background finds the session free.
   */
  readonly beforeHandOver?: Effect.Effect<void>
  /**
   * What a failure of a waiting listener does. `"fail"`, the default: the
   * first failure stops the waiting listeners after it and fails the
   * publish with `ListenerFailed`, after the event was handed over.
   * `"report"`: every waiting listener runs whatever the others did, each
   * failure is reported as `core.listener.failed` once the event was handed
   * over, in the order the listeners ran, and the publish does not fail. A
   * publisher whose listeners must not fail it, and must all hear the event,
   * asks for it: the end of a turn, a queued message.
   */
  readonly listenerFailures?: "fail" | "report"
  /**
   * When the publisher stops waiting. Once this effect completes, the
   * publish waits for no waiting listener: the one it is waiting for is
   * left running, not interrupted, and each after it is called and left
   * running too, none skipped and none failing the publish, even one that
   * fails as it is called; the event is then handed over. A listener left so
   * reports its failure (`core.listener.failed`) when it ends. While it runs
   * it is not called again, by any publish, for events of the same session
   * (it is for another session's, until eight of its calls are left running
   * at once: then for none, said once, until one ends): what it misses is
   * counted on that call and reported once, when the call ends ("not called
   * for N events"), after those events were handed over, so a stuck listener
   * is left once, never once per event, and its reports do not crowd the
   * events out of the stream; the first miss of a stretch is logged as a
   * warning at once. The listener's unregistering interrupts its calls
   * still left running, and the Core's close every one, waiting for none. Until the signal the publish waits as it
   * always does. The session plugin bounds each of its announcements so.
   */
  readonly stopWaiting?: Effect.Effect<void>
}

/**
 * Events, and nothing else: core stores nothing and runs no turn.
 *
 * `publish` first runs the listeners registered with `{ wait: true }`, in
 * the order they registered, one after another, and fails with
 * `ListenerFailed` when one fails, running none after it; then it hands the
 * event to the background listeners and to `events`. Told
 * `{ listenerFailures: "report" }`, it runs every waiting listener and
 * reports each failure as `core.listener.failed` instead, and cannot fail.
 * A stored event reaches `publish` after it is in the journal.
 *
 * Background delivery is bounded and sliding: a listener or a host that
 * reads slower than events arrive loses the oldest ones it has not read.
 * The journal is what is complete.
 *
 * `core.listener.failed` is never waited for: a listener registered on it
 * with `{ wait: true }` is delivered in the background like any other, so
 * the report of a failure cannot be held by a listener.
 *
 * A publisher waits for its waiting listeners for as long as it is not
 * interrupted itself. When it is, by its caller or by a limit put on the
 * publish, it returns at once, whether or not the listener can be
 * interrupted: the listener is reported as `core.listener.failed` and
 * interrupted behind it. The close of a listener's scope does not wait for
 * a call of the listener that is under way either. Whatever a handler ends
 * with is its own failure, an interrupt it was not sent included: only the
 * interruption of whoever waits cuts a listener short. A publisher that
 * would stop waiting without cutting its listeners short says when
 * (`PublishOptions.stopWaiting`): from then on it waits for none, leaves
 * them running and hands the event over; a listener left running misses the
 * session's events published until it ends, reported once. A publish on a
 * Core whose scope closed, before it or while its listeners ran, hands
 * nothing over, and is the publisher's defect whatever its listeners did,
 * never a success and never a listener's failure. A waiting listener's own fiber is
 * marked for as long as it handles the event (`waitingDelivery`, by the
 * fiber's id, so a fiber it forks is not marked).
 */
export class Core extends Context.Service<Core, {
  /** Tell every listener; stores nothing. Told to report its listeners' failures, it cannot fail. */
  readonly publish: {
    (event: KernelEvent, options: PublishOptions & { readonly listenerFailures: "report" }): Effect.Effect<void>
    (event: KernelEvent, options?: PublishOptions): Effect.Effect<void, ListenerFailed>
  }
  /**
   * React to the events of one definition, for as long as the scope it is
   * called in stays open: a plugin calls it in its layer's scope, so its
   * listeners go with the layer. The listener is registered before `on`
   * returns, so it misses nothing published after. In the background by
   * default: a failure there is published as `core.listener.failed`, under
   * the listener's `name`. With `{ wait: true }` the publisher waits, and
   * the failure is the publisher's; a listener whose scope closed while a
   * publish was under way is not run. The handler is given what the
   * definition's kind is delivered as (`DeliveryOf`): a stored record for a
   * stored definition, a live event for a live one. An event of the other
   * kind under the same name is not the definition's, and is not delivered.
   */
  readonly on: <Definition extends EventDefinition<Schema.Json>, E>(
    event: Definition,
    handler: (event: DeliveryOf<Definition>) => Effect.Effect<void, E>,
    options: ListenOptions,
  ) => Effect.Effect<void, never, Scope.Scope>
  /** Every event, live, from the moment the stream is run. */
  readonly events: Stream.Stream<KernelEvent>
}>()("@xandreed/core/Core") {}
