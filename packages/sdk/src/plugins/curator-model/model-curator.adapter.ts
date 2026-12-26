import { Effect, Layer, Match, Predicate, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import { CurationFailed } from "../../contracts/knowledge/curator.entity.js"
import { Curator } from "../../contracts/knowledge/curator.port.js"

const failureMessageOf = (error: unknown): string =>
  Predicate.hasProperty(error, "message") && Predicate.isString(error.message) && error.message.length > 0
    ? error.message
    : Predicate.hasProperty(error, "description") && Predicate.isString(error.description) && error.description.length > 0
      ? error.description
      : Predicate.isString(error) && error.length > 0
        ? error
        : "the curator's model call failed"

/**
 * Stock `Curator` layer over Effect AI's `LanguageModel`: streams the reply to each extraction or review prompt (so it
 * runs identically over `openAiCompatibleModel`, `anthropicModel`, `scriptedModel` and browser `LanguageModel`s), trims
 * the reply, and maps blank answers, stream error parts, model errors or provider defects to `CurationFailed`
 * (`curatorConformance`). Provide whichever `LanguageModel` layer (and `ModelSpend` budget) should serve curation.
 *
 * @public
 */
export const modelCurator = (): Layer.Layer<Curator, never, LanguageModel.LanguageModel> =>
  Layer.effect(Curator, Effect.map(LanguageModel.LanguageModel, (model) => Curator.of({
    curate: Effect.fn("model_curator.curate")(function* ({ prompt, job }) {
      yield* Effect.annotateCurrentSpan({
        "efferent.curation.purpose": job.purpose,
        "efferent.curation.attempt": job.attempt,
      })
      const raw = yield* model.streamText({ prompt: [{ role: "user", content: prompt }] }).pipe(
        Stream.runFoldEffect((): string => "", (acc, part) => Match.value(part).pipe(
          Match.discriminator("type")("text-delta", ({ delta }) => Effect.succeed(acc + delta)),
          Match.discriminator("type")("error", ({ error }) => Effect.fail(new CurationFailed({ message: failureMessageOf(error), cause: error }))),
          Match.orElse(() => Effect.succeed(acc)),
        )),
        Effect.mapError((error) => Predicate.isTagged(error, "CurationFailed") ? error : new CurationFailed({ message: failureMessageOf(error), cause: error })),
        Effect.catchDefect((defect) => Effect.fail(new CurationFailed({ message: failureMessageOf(defect), cause: defect }))),
      )
      const text = raw.trim()
      if (text.length === 0) {
        return yield* Effect.fail(new CurationFailed({ message: "the curator model answered with empty text" }))
      }
      return text
    }),
  })))
