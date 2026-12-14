# Review desk

This private Node 24 host depends on the public entries of review, core
and sdk. The `agents-evals` layer runs the host through `@xandreed/evals`.
The host never imports its evals. Keep both out of npm distribution.

- Keep review logic in `packages/review`. Use the `Reviewer` port for a
  scripted example, local patch, imported report or live review.
  This host adds no model-facing text.
- Bind to loopback. Validate the host, origin, browser session and
  request size before processing a submission. Check its revision
  inside the turn. Keep live review disabled unless the operator chooses
  a model and a budget and supplies credentials on the server.
- Render from the stored session after a write and on reload. Append
  the views before the screen record that commits the page. A failed
  run must not replace the previous report.
- Treat imported text as untrusted. Render evidence and original notes
  literally in both languages. Keep truncated scope, missing coverage
  and uncertain verification visible. Local checks have limited scope.

Run `bun test packages/agents`, `bun run agents:eval` and
`bun run --cwd packages/agents e2e` from the repository root. Tests and
evals use local inputs and scripted reviews without live credentials.
See [README.md](README.md) for browser setup and recorded replay checks.
