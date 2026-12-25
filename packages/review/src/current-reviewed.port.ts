import { Context } from "effect"
import type { Reviewed } from "./review-tools.entity.js"

/**
 * The `Reviewed` target of the current review turn or verification check (`repo`, `at`, `files`, `stage`, `run`),
 * provided automatically to `freerHostTools(...)` executions so `defineTool(...)` host tools can read what is under
 * review with `yield* ctx.port(CurrentReviewed, Effect.succeed)`.
 */
export class CurrentReviewed extends Context.Service<CurrentReviewed, Reviewed>()("@xandreed/review/CurrentReviewed") {}
