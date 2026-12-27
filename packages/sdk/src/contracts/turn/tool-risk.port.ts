import { Context } from "effect"
import type { ToolRiskLevel } from "./tool-risk.entity.js"

/**
 * Annotation declaring a tool's side-effect and governance classification (`"read" | "write" | "critical"`).
 *
 * Attach it via `defineTool(name, { ..., risk: "critical" })` or `Tool.make(...).annotate(ToolRisk, "critical")`.
 * Capabilities, `.aroundTool` interceptors (`ctx.toolRisk`), causal wave schedulers, and enterprise `enforced` floors
 * read it off the resolved tool's annotations without coupling the tool to a concrete approval or scheduling policy.
 *
 * @public
 */
export class ToolRisk extends Context.Service<ToolRisk, ToolRiskLevel>()("@xandreed/sdk/ToolRisk") {}
