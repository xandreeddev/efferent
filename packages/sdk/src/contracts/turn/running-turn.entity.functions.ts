import { Effect } from "effect"
import type { Decide, OpenSession } from "@xandreed/core"
import type { RunningTurn } from "./current-turn.port.js"

/** A failure of a decision, kept apart from the session's own: the one a running turn's `transact` fails with. */
class Undecided<E> {
  constructor(readonly error: E) {}
}

/** `decide`'s failure as the call's, and a failure of the session (a refused or failed write) a defect. */
const transactIn = (session: OpenSession) => <A, E, R>(decide: Decide<A, E, R>) =>
  session.transact((events) => Effect.mapError(decide(events), (error) => new Undecided(error))).pipe(
    Effect.catch((failure) => failure instanceof Undecided ? Effect.fail<E>(failure.error) : Effect.die(failure)),
  )

/**
 * An open session as the work of its turn holds it (`CurrentTurn`): the same
 * session, a failed read or write a defect of the work. Whoever hands the
 * turn over answers for that defect.
 */
export const runningTurn = (session: OpenSession): RunningTurn => ({
  id: session.id,
  turn: session.turn,
  journal: Effect.orDie(session.journal),
  append: (event) => Effect.orDie(session.append(event)),
  transact: transactIn(session),
  publish: (definition, data) => Effect.orDie(session.publish(definition, data)),
  closed: session.closed,
})
