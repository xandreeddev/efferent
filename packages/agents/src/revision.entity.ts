import { Schema } from "effect"

/** The public step belongs to one session. Only the unrelated HttpOnly cookie grants access. */
export const revision = Schema.Trimmed.check(Schema.isBetweenLength(1, 200))
