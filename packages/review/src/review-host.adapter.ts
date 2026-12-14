import { join } from "node:path"
import { Layer } from "effect"
import type { Redacted } from "effect"
import { modelSpendMemory } from "@xandreed/core"
import { gitCheckout } from "./checkout-git.adapter.js"
import { findingsInMemory } from "./findings.adapter.js"
import { ghForge } from "./forge-gh.adapter.js"
import { hostShell } from "./host-shell.adapter.js"
import type { RepoName } from "./pull-request.entity.js"
import { directoryLogs } from "./review-logs.adapter.js"
import { reviewModel } from "./review-model.adapter.js"
import type { ReviewModel } from "./review-model.entity.js"
import { withEffort } from "./review-model.entity.functions.js"
import { kernelTurns } from "./review-turn.adapter.js"
import type { ReviewOptions } from "./review.entity.js"

/** The forge through gh, the clone through git, and the records. No Validations or Shell to run the change. */
export const reviewLayers = (
  repo: RepoName,
  roots: { readonly cache: string; readonly records: string },
  host: { readonly cwd: string; readonly env: Readonly<Record<string, string>> },
) => {
  const shell = hostShell({ cwd: host.cwd, env: { ...host.env, GIT_TERMINAL_PROMPT: "0" } })
  return Layer.mergeAll(ghForge, gitCheckout({ cacheRoot: roots.cache }), directoryLogs(join(roots.records, ...repo.split("/")))).pipe(Layer.provide(shell))
}

/** The CLI and library use the same charged providers, per-model read limit and per-run ledgers. */
export const gatewayTurns = (model: ReviewModel, apiKey: Redacted.Redacted<string>, options: ReviewOptions) =>
  kernelTurns({
    model: reviewModel(withEffort(model, options.effort.find), apiKey, options.budget.total),
    verifyModel: reviewModel(withEffort(model, options.effort.check), apiKey, options.budget.total),
    ...(model.readTokens === undefined ? {} : { readTokens: model.readTokens }),
  }).pipe(Layer.provideMerge(Layer.mergeAll(findingsInMemory, modelSpendMemory)))
