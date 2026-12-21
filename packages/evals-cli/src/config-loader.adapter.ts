import { pathToFileURL } from "node:url"
import { resolve } from "node:path"
import { Cause, Effect, Predicate } from "effect"
import { EvaluationError, parseEvaluationApp, reasonOf, type EvaluationApp } from "@xandreed/evals"

/** The module's default export, or what it returns for the arguments when it is a function. */
export const loadEvaluationAppSource = (path: string, args: ReadonlyArray<string>): Effect.Effect<{ readonly app: EvaluationApp; readonly dynamic: boolean }, EvaluationError> =>
  Effect.tryPromise({
    try: async (): Promise<{ readonly value: unknown; readonly dynamic: boolean }> => {
      const { tsImport } = await import("tsx/esm/api")
      const module: unknown = await tsImport(pathToFileURL(resolve(path)).href, import.meta.url)
      const exported = Predicate.hasProperty(module, "default") ? module.default : undefined
      const dynamic = Predicate.isFunction(exported)
      return { value: dynamic ? await exported(args) : exported, dynamic }
    },
    catch: (error) => new EvaluationError({ code: "invalid", message: `Cannot load evaluation configuration ${path}: ${reasonOf(Cause.die(error))}`, cause: error }),
  }).pipe(Effect.flatMap(({ value, dynamic }) => Effect.map(parseEvaluationApp(value), (app) => ({ app, dynamic }))))

/**
 * Caller chooses the module; its declaration must not acquire model or infrastructure clients. The default export goes through `parseEvaluationApp`.
 *
 * @public
 */
export const loadEvaluationApp = (path: string, args: ReadonlyArray<string> = []): Effect.Effect<EvaluationApp, EvaluationError> =>
  Effect.map(loadEvaluationAppSource(path, args), ({ app }) => app)
