import { Context, Effect, Layer, Schema } from "effect"
import type { LanguageModel } from "effect/ai"
import type { ModelSpend } from "@xandreed/core"
import { defineTool } from "@xandreed/sdk"
import { CurrentReviewed, freerHostTools, kernelTurns } from "@xandreed/review"

// A language server, started once by the host and kept for the whole review. The tool reaches it via ctx.port:
// freerHostTools binds CurrentReviewed for every turn and check, so the tool holds nothing that lives longer.
class LanguageServer extends Context.Service<LanguageServer, {
  readonly definitionOf: (repo: string, at: string, name: string) => Effect.Effect<string, string>
}>()("example/LanguageServer") {}

declare const model: Layer.Layer<LanguageModel.LanguageModel, never, ModelSpend>
declare const languageServer: Layer.Layer<LanguageServer>

// The host's tool: its description and parameters are the host's words, which the model reads. Its answer is one
// line, a file and a line number: a host's tool bounds its own answer, as the six do.
const findDefinition = defineTool("findDefinition", {
  description: "Find where a name is defined at the commit under review. Returns its file and line, or says none was found.",
  parameters: Schema.Struct({ name: Schema.String.annotate({ description: "The name to look up, such as reviewPullRequest." }) }),
  success: Schema.String,
  failure: Schema.String,
  risk: "read",
  execute: function* ({ name }, ctx) {
    const reviewed = yield* ctx.port(CurrentReviewed, Effect.succeed)
    return yield* ctx.port(LanguageServer, (server) => server.definitionOf(reviewed.repo, reviewed.at, name))
  },
})

// Every finder turn and check is offered the six tools, then findDefinition. freerHostTools lifts defineTool
// definitions into HostTools and leaves the language server the tool yields in kernelTurns's requirements.
export const turns = kernelTurns({ model, hostTools: freerHostTools(findDefinition) }).pipe(Layer.provide(languageServer))
