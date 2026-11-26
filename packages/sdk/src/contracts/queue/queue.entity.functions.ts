import { Effect, Option } from "effect"
import { dataOf, messageOf, stored, turnStartedEvent, userMessage, userMessageEvent } from "@xandreed/core"
import type { Decide, StoredDraft, StoredEvent } from "@xandreed/core"
import { callAt, pairsOf } from "../memory/memory.entity.functions.js"
import { INPUT_LIMIT, QUEUE_CAPACITY, QueueConflict, queuedEvent, QueueFull, QueueRefused } from "./queue.entity.js"
import type { QueueId, QueueInput, QueueReceipt, WaitingInput } from "./queue.entity.js"

/** Every input queued in a journal, in the order stored, each id once (the first): a record that does not decode is passed over. */
const queuedIn = (events: ReadonlyArray<StoredEvent>): ReadonlyArray<WaitingInput> => {
  const seen = new Set<string>()
  return events.flatMap((event) => Option.match(dataOf(queuedEvent, event), {
    onNone: () => [],
    onSome: ({ id, ...input }) => {
      if (seen.has(id)) return []
      seen.add(id)
      return [{ id, input, seq: Number(event.seq) }]
    },
  }))
}

/** The ids of the inputs a turn took: those its user messages name in `queued`. */
const takenIn = (events: ReadonlyArray<StoredEvent>): ReadonlySet<string> =>
  new Set(events.flatMap((event) => Option.toArray(Option.flatMap(dataOf(userMessageEvent, event), (data) => Option.fromNullishOr(data.queued)))))

/**
 * The inputs that wait in a journal (ADR 0042): queued, and named by no user message's `queued`, in the order queued.
 * A queued record that does not decode is passed over, and so is a user message naming an id never queued.
 *
 * @public
 */
export const waitingOf = (events: ReadonlyArray<StoredEvent>): ReadonlyArray<WaitingInput> => {
  const taken = takenIn(events)
  return queuedIn(events).filter((input) => !taken.has(input.id))
}

const sameInput = (one: QueueInput, other: QueueInput) =>
  one.text === other.text && one.delivery === other.delivery && one.from === other.from

/**
 * Queue an input, as a `decide` for `Sessions.note` (ADR 0042): decided on the journal as it stands where the record
 * is stored. A text that is blank, or longer than `INPUT_LIMIT`, is `QueueRefused`. An id already queued, waiting or
 * taken, with the same input is a retry and stores nothing (`fresh: false`); with another input, `QueueConflict`. When
 * `capacity` inputs wait already (`QUEUE_CAPACITY` when left out), `QueueFull`. Otherwise the `plugin.queue.queued`
 * record.
 *
 * @public
 */
export const enqueued = (id: QueueId, input: QueueInput, options: { readonly capacity?: number } = {}): Decide<QueueReceipt, QueueConflict | QueueFull | QueueRefused, never> => (events) => {
  const capacity = options.capacity ?? QUEUE_CAPACITY
  if (!Number.isInteger(capacity) || capacity < 1) return Effect.die(new Error(`a queue's capacity is a whole number of 1 or more, not ${capacity}`))
  // The id first: a retry, or other content under an id stored already, is told whatever the stored text's length.
  const before = queuedIn(events).find((queued) => queued.id === id)
  if (before !== undefined) {
    return sameInput(before.input, input)
      ? Effect.succeed({ draft: Option.none(), result: { id, fresh: false } })
      : Effect.fail(new QueueConflict({ id, message: `the input ${id} is queued already with other content: an id names one input` }))
  }
  if (input.text.trim() === "") return Effect.fail(new QueueRefused({ id, message: `the input ${id} has no words: an input is the person's text, 1 to ${INPUT_LIMIT} characters` }))
  if (input.text.length > INPUT_LIMIT) {
    return Effect.fail(new QueueRefused({ id, message: `the input ${id} is ${input.text.length} characters long: an input is at most ${INPUT_LIMIT}` }))
  }
  if (waitingOf(events).length >= capacity) {
    return Effect.fail(new QueueFull({ capacity, message: `${capacity} inputs wait in this session already, as many as it takes` }))
  }
  return Effect.succeed({
    draft: Option.some(stored(queuedEvent, { id, text: input.text, delivery: input.delivery, ...(input.from === undefined ? {} : { from: input.from }) })),
    result: { id, fresh: true },
  })
}

/**
 * The record a turn stores to take an input: the person's message, as `userMessage` makes it, naming the input in
 * `queued`, and the session it came from in `from` when another session sent it. One record, the message and the
 * receipt.
 *
 * @public
 */
export const takenDraft = (waiting: WaitingInput): StoredDraft =>
  userMessage(waiting.input.text, { queued: waiting.id, ...(waiting.input.from === undefined ? {} : { from: waiting.input.from }) })

/**
 * Whether a steer may be taken now: no tool call the open turn's last answer asked for still waits for its result, so
 * the person's message never lands between a call and its result, which a provider refuses. Read over the records of
 * the open turn alone, since an earlier turn's call is not this turn's to answer.
 *
 * @public
 */
export const steerable = (events: ReadonlyArray<StoredEvent>): boolean => {
  const start = events.findLastIndex((event) => event.name === turnStartedEvent.name)
  const messages = events.slice(start + 1).flatMap((event) => Option.toArray(messageOf(event)))
  const last = messages.findLastIndex((message) => message._tag === "Assistant")
  const answer = messages[last]
  if (answer === undefined || answer._tag !== "Assistant") return true
  const pairs = pairsOf(messages)
  return answer.toolCalls.every((_, index) => pairs.has(callAt(last, index)))
}
