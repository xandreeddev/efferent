import { Effect, Layer } from "effect"
import type { Schema } from "effect"
import { Toolkit } from "effect/ai"
import type { Tool } from "effect/ai"
import { bindSingleFreerEntry } from "../../contracts/engine/freer.entity.functions.js"
import type {
  BoundErasedTool,
  DefinedFreerTool,
  FreerToolsMap,
  FreerToolsReq,
} from "../../contracts/engine/freer.entity.js"

/**
 * Effect AI `Toolkit` + handler `Layer` bundle constructed from portable `defineTool(...)` tools (`freerToolkit(...)`),
 * allowing `defineTool` definitions to plug directly into `skills(base.toolkit, ...)` or `defineSkill({ tools: ... })`.
 *
 * @public
 */
export interface FreerToolkitBundle<
  List extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>,
> {
  readonly toolkit: Toolkit.Toolkit<FreerToolsMap<List>>
  readonly handlers: Layer.Layer<
    Tool.HandlersFor<FreerToolsMap<List>>,
    never,
    FreerToolsReq<List>
  >
}

/**
 * Lift one or more `defineTool(...)` definitions into an Effect AI `{ toolkit, handlers }` pair so they compose
 * directly with `skills(base.toolkit, ...)` and `defineSkill({ ..., tools })` while keeping every yielded port
 * requirement in `handlers`'s `R` channel.
 *
 * @public
 */
export function freerToolkit<
  const List extends ReadonlyArray<DefinedFreerTool<string, any, any, any, any>>,
>(...tools: List): FreerToolkitBundle<List>
export function freerToolkit(
  ...tools: ReadonlyArray<DefinedFreerTool<string, Schema.Top, Schema.Top, Schema.Top, never>>
): {
  readonly toolkit: Toolkit.Toolkit<Record<string, BoundErasedTool>>
  readonly handlers: Layer.Layer<Tool.HandlersFor<Record<string, BoundErasedTool>>>
} {
  const erased: ReadonlyArray<BoundErasedTool> = tools.map((entry): BoundErasedTool => entry.tool as BoundErasedTool)
  const toolkit = Toolkit.make(...erased)
  const handlers = Layer.unwrap(
    Effect.map(Effect.context<never>(), (ambient) => {
      const handlersObj: Record<
        string,
        (params: unknown, context: { readonly toolCallId?: string }) => Effect.Effect<unknown, unknown>
      > = {}
      for (const entry of tools) {
        handlersObj[entry.name] = bindSingleFreerEntry(entry, ambient)
      }
      return toolkit.toLayer(handlersObj as Toolkit.HandlersFrom<typeof toolkit.tools>)
    }),
  )
  return { toolkit, handlers }
}
