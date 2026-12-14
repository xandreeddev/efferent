import { Schema } from "effect"

export const Locale = Schema.Literals(["sv", "en"])
export type Locale = typeof Locale.Type
