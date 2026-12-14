import { homedir } from "node:os"
import { join } from "node:path"
import { Effect, Layer, Schema } from "effect"
import { ReviewSettings } from "./desk.entity.js"
import { hostKernel, serve } from "./http.adapter.js"
import { localReviews } from "./reviewer.adapter.js"

const env = process.env
const port = Number(env.EFFERENT_AGENTS_PORT ?? 4317)
const live = env.EFFERENT_REVIEW_MODEL !== undefined
const config = {
  enabled: live,
  model: env.EFFERENT_REVIEW_MODEL ?? "deepseek",
  maxCost: Number(env.EFFERENT_REVIEW_MAX_USD ?? (live ? 0 : 0.8)),
}

if (!Schema.is(ReviewSettings)(config) || (live && !env.VERCEL_API_KEY?.trim()) ||
    !Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("Choose a valid port. Live review needs EFFERENT_REVIEW_MODEL (claude or deepseek), VERCEL_API_KEY and EFFERENT_REVIEW_MAX_USD above zero and at most 10.")
  process.exitCode = 1
} else {
  const services = Layer.merge(hostKernel, localReviews(config, join(homedir(), ".efferent-review", "web"), env))
  const program = Effect.gen(function* () {
    const bound = yield* serve(port)
    console.log("Review  http://127.0.0.1:" + bound + "/review")
    yield* Effect.callback<void>((resume) => {
      const stop = () => resume(Effect.void)
      process.once("SIGINT", stop)
      process.once("SIGTERM", stop)
      return Effect.sync(() => {
        process.off("SIGINT", stop)
        process.off("SIGTERM", stop)
      })
    })
  }).pipe(Effect.scoped, Effect.provide(services))
  await Effect.runPromise(program.pipe(Effect.catch(() => Effect.sync(() => {
    console.error("Could not start Review desk. Check that the port is free.")
    process.exitCode = 1
  }))))
}
