import { Array as Arr, Effect, Option } from "effect"
import { currentFormat, dataOf, newSession, resumeSessionState, Seq, turnStartedEvent } from "@xandreed/core"
import type { JournalStorage, SessionId, SessionState, StoredEvent } from "@xandreed/core"
import { checkpoints } from "../../contracts/checkpoint.usecase.js"

interface Position {
  readonly state: SessionState
  readonly deadline: Option.Option<number>
}

/** Only an open turn can keep its deadline across a read. A new start supplies its own hold. */
const deadlineOf = (prior: Position, state: SessionState, events: ReadonlyArray<StoredEvent>) => {
  if (state._tag !== "TurnOpen") return Option.none<number>()
  if (prior.state._tag === "TurnOpen" && prior.state.turn === state.turn) return prior.deadline
  const start = Arr.findLast(events, (event) => event.name === turnStartedEvent.name && event.turn === state.turn)
  return Option.flatMap(start, (started) => Option.flatMap(
    dataOf(turnStartedEvent, started),
    (data) => data.holdFor === undefined ? Option.none() : Option.some(started.at + data.holdFor),
  ))
}

/** Rebuild the phase and append position together. A conflicting append always starts another read. */
export const sessionStateReader = (storage: typeof JournalStorage.Service) => Effect.map(checkpoints<Position>(), (read) =>
  Effect.fnUntraced(function* (id: SessionId) {
    const { journal, prefix, remember } = yield* read(id, (from) => storage.read(id, from, { checkpoint: true }))
    const header = yield* Effect.fromResult(currentFormat(journal.header))
    const prior = Option.match(prefix, { onNone: () => ({ value: { state: newSession, deadline: Option.none<number>() }, through: Seq.make(0) }), onSome: (one) => one })
    const state = yield* Effect.fromResult(resumeSessionState(prior.value.state, journal.events))
    const place = journal.events.at(-1)?.seq ?? prior.through
    const deadline = deadlineOf(prior.value, state, journal.events)
    yield* remember(place, { state, deadline })
    return { header, state, place, deadline }
  }))
