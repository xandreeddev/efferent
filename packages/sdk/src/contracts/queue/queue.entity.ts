import { Schema } from "effect"
import { SessionId, storedEvent } from "@xandreed/core"

/**
 * The id of a stored input (ADR 0042), the host's: a command's id, a request's, whatever names one input once, so a
 * retry of the same input is known for what it is. 1 to 200 characters, trimmed.
 *
 * @public
 */
export const QueueId = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200)).pipe(Schema.brand("QueueId"))
export type QueueId = typeof QueueId.Type

/**
 * How a stored input reaches the turns: `steer`, taken by the open turn between its steps, as soon as no tool call of
 * its waits for a result; `next`, the first record of a turn that opens after it. A steer no turn took before its turn
 * ended waits, and is taken as the next turn's.
 *
 * @public
 */
export const Delivery = Schema.Literals(["steer", "next"])
export type Delivery = typeof Delivery.Type

/**
 * An input as a host queues it: the person's words, how they reach the turns, and the session they came from, when
 * another session sent them (a background task's report, ADR 0018). A user message holds text alone, so an input does
 * too.
 *
 * @public
 */
export const QueueInput = Schema.Struct({
  text: Schema.String,
  delivery: Delivery,
  from: Schema.optionalKey(SessionId),
})
export type QueueInput = typeof QueueInput.Type

/**
 * The data of `plugin.queue.queued`: the input's id and the input.
 *
 * @public
 */
export const QueuedData = Schema.Struct({
  id: QueueId,
  text: Schema.String,
  delivery: Delivery,
  from: Schema.optionalKey(SessionId),
})
export type QueuedData = typeof QueuedData.Type

/**
 * `plugin.queue.queued` (ADR 0042): an input stored for a session's turns, by a note (`Sessions.note`), beside an
 * open turn or between turns. Tagged `ui`: no memory sends it, and it is not the conversation's, so a note of it is
 * taken while a turn is open. Not skippable: what waits is rebuilt from it. The turn that takes it stores the
 * person's message, a `conversation.user.message` whose `queued` names the input: that record is the receipt.
 *
 * @public
 */
export const queuedEvent = storedEvent("queue", "queued", { data: QueuedData, skippable: false, tags: ["ui"] })

/**
 * An input that waits: queued, and taken by no turn yet. `seq` is the place of its `plugin.queue.queued`.
 *
 * @public
 */
export interface WaitingInput {
  readonly id: QueueId
  readonly input: QueueInput
  readonly seq: number
}

/**
 * How many inputs may wait in a session at once when a host says nothing (`enqueued`'s `capacity`).
 *
 * @public
 */
export const QUEUE_CAPACITY = 64

/**
 * What queueing an input came to: stored now (`fresh`), or already queued with the same content by an earlier try,
 * waiting or taken, so nothing was stored.
 *
 * @public
 */
export interface QueueReceipt {
  readonly id: QueueId
  readonly fresh: boolean
}

/**
 * An input queued again under an id another input holds, with other content: the id names one input.
 *
 * @public
 */
export class QueueConflict extends Schema.TaggedError<QueueConflict>()("QueueConflict", {
  id: QueueId,
  message: Schema.String,
}) {}

/**
 * An input refused because as many inputs wait as the session takes (`capacity`): nothing is stored.
 *
 * @public
 */
export class QueueFull extends Schema.TaggedError<QueueFull>()("QueueFull", {
  capacity: Schema.Int,
  message: Schema.String,
}) {}
