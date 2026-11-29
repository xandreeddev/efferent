import { Schema } from "effect"
import type { LiveDefinition, StoredDefinition } from "./event.entity.js"
import { coreLiveEvent, coreStoredEvent } from "./event.entity.functions.js"
import { EventName, TurnNumber } from "./ids.entity.js"
import type { Vocabulary } from "./journal.entity.js"

/*
 * Core's own events: those of the session contract, which every agent has
 * whatever its workflow, and `core.listener.failed`. They are named
 * `core.`, after the owner of the contract that defines them. A plugin's
 * events are defined in its own folder with `storedEvent` and `liveEvent`.
 */

/**
 * The data of `core.session.turn.started`: the turn that opened, and, for a turn opened under a claim (ADR 0044), how
 * long in milliseconds the claim holds its session from this record's `at`, by the store's clock (`holdFor`). An
 * optional key, written only under a claim: a start without it never expires, and a reader that does not know it reads
 * the start as any other.
 *
 * @public
 */
export const TurnStartedData = Schema.Struct({ turn: TurnNumber, holdFor: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))) })
export type TurnStartedData = typeof TurnStartedData.Type

/** `core.session.turn.started`: a turn opened on the session. Stored. */
export const turnStartedEvent: StoredDefinition<TurnStartedData> = coreStoredEvent("core.session.turn.started", { data: TurnStartedData, skippable: false, tags: ["turn"] })

/**
 * How a turn ended: completed, failed with the reason, interrupted (by its
 * own scope, or, marked `cancelled`, by `Sessions.cancel`, whoever held
 * it: ADR 0041), or abandoned: closed by `Sessions.recover`, not by the
 * writer that opened it, which was gone. The reply is not here: a turn's
 * workflow records it. `cancelled` is an optional key, written only when
 * true: a reader that does not know it reads an interrupted turn. So is
 * `expired` on `Abandoned`, written by a turn closed because its claim ran
 * out (ADR 0044), never by a recovery: a reader that does not know it reads
 * an abandoned turn.
 *
 * @public
 */
export const TurnOutcome = Schema.Union([
  Schema.TaggedStruct("Completed", {}),
  Schema.TaggedStruct("Failed", { reason: Schema.String }),
  Schema.TaggedStruct("Interrupted", { cancelled: Schema.optionalKey(Schema.Literal(true)) }),
  Schema.TaggedStruct("Abandoned", { expired: Schema.optionalKey(Schema.Literal(true)) }),
])
export type TurnOutcome = typeof TurnOutcome.Type

/**
 * The data of `core.session.turn.ended`: the turn that closed, and how.
 *
 * @public
 */
export const TurnEndedData = Schema.Struct({ turn: TurnNumber, outcome: TurnOutcome })
export type TurnEndedData = typeof TurnEndedData.Type

/** `core.session.turn.ended`: the turn closed, with its outcome. Stored. */
export const turnEndedEvent: StoredDefinition<TurnEndedData> = coreStoredEvent("core.session.turn.ended", { data: TurnEndedData, skippable: false, tags: ["turn"] })

/**
 * The data of `core.listener.failed`: which listener, on which event, and why.
 *
 * @public
 */
export const ListenerFailedData = Schema.Struct({ listener: Schema.String, event: EventName, reason: Schema.String })
export type ListenerFailedData = typeof ListenerFailedData.Type

/** `core.listener.failed`: a listener failed where nothing could fail for it. Live only. */
export const listenerFailedEvent: LiveDefinition<ListenerFailedData> = coreLiveEvent("core.listener.failed", { data: ListenerFailedData, tags: ["trace"] })

/**
 * What every vocabulary answers for: core's own records, those
 * under `core.`. A plugin's vocabulary adds its own prefix (`vocabularyOf`), over
 * this one or over another plugin's vocabulary it extends.
 *
 * @public
 */
export const KERNEL_VOCABULARY: Vocabulary = {
  reads: ["core."],
  knows: [turnStartedEvent.name, turnEndedEvent.name],
}
