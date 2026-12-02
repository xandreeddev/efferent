import { Effect, Option } from "effect"
import { Sessions } from "@xandreed/core"
import type { OpenSession, SessionId } from "@xandreed/core"
import { enqueued, steerable, takenDraft, waitingOf } from "./queue.entity.functions.js"
import type { QueueId, QueueInput, WaitingInput } from "./queue.entity.js"

/**
 * Queue an input for a session (ADR 0042): a note (`Sessions.note`), so it is stored whether a turn is open or not,
 * by any `Sessions` over the store, and decided where it is stored (`enqueued`). A retry of the same input under its
 * id stores nothing, so a caller that got `Contended`, or lost the answer, asks again. Unlike `Inbox` (which holds
 * messages in one process's memory and returns a per-message `reply` Effect), `enqueue` persists inputs in the journal
 * across processes and supports mid-turn `steer` delivery (`takeSteers`) alongside `next`-turn delivery (`takeNext`).
 *
 * @public
 */
export const enqueue = Effect.fn("queue.enqueue")(function* (session: SessionId, id: QueueId, input: QueueInput, options: { readonly capacity?: number } = {}) {
  const sessions = yield* Sessions
  const noted = yield* sessions.note(session, enqueued(id, input, options))
  return noted.result
})

/**
 * Take every waiting steer in the open turn, oldest first (ADR 0042), between its steps: each a `transact`, so an
 * input queued while they are taken is taken too, and none is taken twice. None is taken while a tool call of the
 * turn's last answer waits for its result (`steerable`). The inputs taken, in the order stored.
 *
 * @public
 */
export const takeSteers = Effect.fn("queue.take_steers")(function* (session: OpenSession) {
  const taken: Array<WaitingInput> = []
  for (;;) {
    const one = yield* session.transact((events) => {
      const steer = steerable(events) ? waitingOf(events).find((input) => input.input.delivery === "steer") : undefined
      return Effect.succeed({ draft: Option.map(Option.fromNullishOr(steer), takenDraft), result: Option.fromNullishOr(steer) })
    })
    if (Option.isNone(one.result)) return taken
    taken.push(one.result.value)
  }
})

/**
 * Take the oldest waiting input, of either delivery, as the open turn's message (ADR 0042): what a turn opened to
 * answer what waits stores first. None when nothing waits, and none while a tool call of the turn's last answer waits
 * for its result (`steerable`), so even one asked for mid-turn never lands between a call and its result.
 *
 * @public
 */
export const takeNext = Effect.fn("queue.take_next")(function* (session: OpenSession) {
  const one = yield* session.transact((events) => {
    const next = steerable(events) ? Option.fromNullishOr(waitingOf(events)[0]) : Option.none()
    return Effect.succeed({ draft: Option.map(next, takenDraft), result: next })
  })
  return one.result
})
