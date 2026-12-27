import { Schema } from "effect"

/**
 * Side-effect and governance classification of a tool:
 * - `"read"`: side-effect-free observation safe to schedule concurrently in read waves.
 * - `"write"`: state-mutating action serialized behind read waves.
 * - `"critical"`: high-impact or irreversible action subject to mandatory approval floors in governed SDKs.
 *
 * @public
 */
export const ToolRiskLevel = Schema.Literals(["read", "write", "critical"])
export type ToolRiskLevel = typeof ToolRiskLevel.Type
