# @xandreed/agents

Private Node 24 loopback web host for Review desk. Layer `agents` in
`foundry.config.ts` imports `@xandreed/review`, `@xandreed/sdk`,
`@xandreed/core`, `effect` and `node:`; only its `agents-evals` layer consumes
`@xandreed/evals`. Neither is published to npm.

## Rules

- Keep review logic in `packages/review`. Use the `Reviewer` port for a
  scripted example, local patch, imported report or live review.
  This host adds no model-facing text.
- Bind to loopback (`127.0.0.1` / `localhost`). Validate the host, origin,
  `Sec-Fetch-*` navigation headers, browser session cookie and request size
  before processing a submission (`Connection: close` on `413`). Keep active
  turn counts in a `Ref` and supervise request fibers under `FiberSet` in
  `serve`'s scope so shutdown interrupts and drains in-flight turns before
  `ScopedCache` and `hostKernel` close. Check revision inside the turn, and keep
  live review disabled unless the operator chooses a model and a budget and
  supplies credentials on the server.
- Render from the stored session after a write and on reload. Append
  the views before the screen record that commits the page. A failed
  run must not replace the previous report.
- Treat imported text as untrusted. Render evidence and original notes
  literally in both languages (`en` and `sv`). Keep truncated scope, missing
  coverage and uncertain verification visible. Local checks have limited scope.

## Public surface

Private (`src/index.ts`, imported by `src/main.ts`, tests and `src/evals/`):
`startPage`, `currentPage`, `inspect`, `localReviews`, `Reviewer`,
`ReviewAction`, `ReviewSettings`, `RequestRefused`.

## Model-facing text

None.

## Erasure files

None (`JournalErasure` retires expired browser sessions in memory via
`erasableInProcessJournal`).

## Layout

| File | Role |
|---|---|
| `src/main.ts` | local command-line entry reading `PORT` / review credentials from `process.env` and running `serve` |
| `src/http.adapter.ts` | loopback HTTP server, cookie-keyed `ScopedCache` browser sessions, `FiberSet` request supervision and static `web/` asset routes |
| `src/agents.usecase.ts` | `startPage`, `currentPage` and `inspect` turn workflows storing view records and screen snapshots |
| `src/reviewer.port.ts`, `src/reviewer.adapter.ts` | `Reviewer` port and `localReviews` adapter over `@xandreed/review` (`runReviewDemo`, `inspectDiff`, `decodeReviewSummary`, `runSafeReview`) |
| `src/desk.entity.ts`, `src/revision.entity.ts`, `src/screen.entity.ts`, `src/screen.entity.functions.ts` | `ReviewAction`, `ReviewSettings`, `Revision`, `RequestRefused` and screen projection helpers |
| `src/locale.entity.ts`, `src/locale.entity.functions.ts`, `src/review-locale.entity.functions.ts` | `Locale` (`en`, `sv`), `Accept-Language` resolution and localized UI copy |
| `src/evals/*` | `agents-eval.adapter.ts`, `exercise-agents.usecase.ts`, `scenarios.adapter.ts`, `scenarios.entity.ts` and `scenarios.entity.functions.ts` (`@xandreed/evals` suite over Review desk) |

## Tests

- `src/agents.usecase.test.ts`, `src/http.adapter.test.ts`, `src/review-locale.entity.functions.test.ts`, and `src/evals/agents-eval.adapter.test.ts`.
- Run `bun test packages/agents`, `bun run agents:eval` and `bun run --cwd packages/agents e2e` from the repository root. Tests and evals use local inputs and scripted reviews without live credentials. See [README.md](README.md) for browser setup and recorded replay checks.
