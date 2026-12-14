import { storedEvent } from "@xandreed/core"
import { Schema } from "effect"
import { Desk } from "./desk.entity.js"

/** The final record in a step identifies which turn's views belong together. */
export const screenEvent = storedEvent("agents", "screen", { data: Desk, skippable: false, tags: ["agents.state"] })

export class RequestRefused extends Schema.TaggedError<RequestRefused>()("RequestRefused", {
  status: Schema.Literals([400, 403, 409, 413, 422, 502, 503]),
  message: Schema.String,
}) {}
