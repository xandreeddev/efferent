import { Clock, Effect, Option, Ref, Semaphore } from "effect"
import { isStoredDraft, live, Seq, SessionId, TurnNumber } from "@xandreed/core"
import type { Decide, LiveEvent, OpenSession, StoredDraft, StoredEvent } from "@xandreed/core"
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
 *
 * @public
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

/**
 * Options for an ephemeral in-memory `RunningTurn` buffer (`memoryTurn`), used when running Efferent tools (including
 * tools that read or write `CurrentTurn`, such as `showView`, `approve`, `ReadResult`, `fileTools`) inside a standalone
 * test or a foreign agent engine without opening a `Sessions` store.
 *
 * @public
 */
export interface MemoryTurnOptions {
  readonly id?: SessionId
  readonly turn?: TurnNumber
  readonly initial?: ReadonlyArray<StoredEvent>
  readonly onLive?: (event: LiveEvent) => Effect.Effect<void>
}

/**
 * An in-memory `RunningTurn` buffer and its accumulated records (`memoryTurn`).
 *
 * @public
 */
export interface MemoryTurn {
  readonly id: SessionId
  readonly turn: TurnNumber
  readonly running: RunningTurn
  readonly records: Effect.Effect<ReadonlyArray<StoredEvent>>
  readonly append: (draft: StoredDraft) => Effect.Effect<StoredEvent>
}

/**
 * Open a lightweight in-memory `RunningTurn` buffer so any tool declaring `CurrentTurn` (`showView`, `approve`,
 * `ReadResult`, `fileTools`, custom host events) runs identically outside `Sessions.open`, with its appended records
 * readable afterward via `records`, `viewsOf`, `grantsOf` and `loadedOf`.
 *
 * @public
 */
export const memoryTurn = Effect.fnUntraced(function* (options: MemoryTurnOptions = {}): Effect.fn.Return<MemoryTurn> {
  const id = options.id ?? SessionId.make("memory-turn")
  const turn = options.turn ?? TurnNumber.make(1)
  const store = yield* Ref.make<ReadonlyArray<StoredEvent>>(options.initial ?? [])
  const writeLock = yield* Semaphore.make(1)
  const append = (draft: StoredDraft): Effect.Effect<StoredEvent> => {
    if (!isStoredDraft(draft)) {
      return Effect.die(new Error("this value is not a record `stored(definition, data)` made from a definition `storedEvent` made"))
    }
    return Effect.flatMap(Clock.currentTimeMillis, (at) =>
      Ref.modify(store, (events) => {
        const event: StoredEvent = {
          seq: Seq.make(events.length + 1),
          at,
          turn,
          ...draft,
        }
        return [event, [...events, event]] as const
      }))
  }
  const running: RunningTurn = {
    id,
    turn,
    journal: Ref.get(store),
    append,
    transact: (decide) =>
      writeLock.withPermits(1)(
        Effect.gen(function* () {
          for (;;) {
            const current = yield* Ref.get(store)
            const decided = yield* decide(current)
            if (Option.isNone(decided.draft)) {
              return { result: decided.result, stored: Option.none<StoredEvent>() }
            }
            const draft = decided.draft.value
            if (!isStoredDraft(draft)) {
              return yield* Effect.die(
                new Error("this value is not a record `stored(definition, data)` made from a definition `storedEvent` made"),
              )
            }
            const at = yield* Clock.currentTimeMillis
            const committed = yield* Ref.modify(
              store,
              (events): readonly [Option.Option<StoredEvent>, ReadonlyArray<StoredEvent>] => {
                if (events.length !== current.length) {
                  return [Option.none(), events]
                }
                const event: StoredEvent = {
                  seq: Seq.make(events.length + 1),
                  at,
                  turn,
                  ...draft,
                }
                return [Option.some(event), [...events, event]]
              },
            )
            if (Option.isSome(committed)) {
              return { result: decided.result, stored: committed }
            }
          }
        }),
      ),
    publish: (definition, data) => options.onLive === undefined ? Effect.void : options.onLive(live(definition, { id, turn }, data)),
    closed: Effect.never,
  }
  return {
    id,
    turn,
    running,
    records: Ref.get(store),
    append,
  }
})
