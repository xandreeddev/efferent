# Review desk

Run the private web host from the repository root with Node 24 and Bun.

```sh
bun install --frozen-lockfile
bun run agents
```

Open [the desk](http://127.0.0.1:4317/review). The example runs without
credentials. The host listens on loopback. Change the port with
`EFFERENT_AGENTS_PORT`.

The browser uses an HTTP-only cookie to return to its session. The host
keeps up to 32 sessions in memory for up to four hours. Reload a stale tab
before submitting another review. Restarting the process clears sessions.
Keep copies of the reports you import.

## Explore a report

The interface, example and host warnings follow the selected language.
Imported claims, source notes, code and quoted evidence retain their
original wording. Changing languages keeps the current report and filters.

- **Load example** runs the reviewer in memory on a shipping threshold
  change. Scripted answers drive the real finder, source reads, reporting
  tools, independent check and quote verification.
- **Check a diff** accepts a Git or unified patch up to 256 KiB. Local
  rules check added lines for complete conflict blocks and focused
  JavaScript or TypeScript tests. The scope table lists skips. A patch
  without matches can still have bugs.
- **Import report** reads a current `review.json` up to 2 MiB. The desk
  checks the consistency of recorded evidence. An imported file has no
  proof of origin. Earlier reviewer versions could count a failed read
  as an opened file. The desk labels partial coverage and unresolved
  claims. A confirmation shows the verifier's quote. Conflicting checks
  leave a claim unsettled. The preview shows up to 60 findings ordered
  by severity, 300 paths and 20 source notes. With multiple results, use
  **Severity**, **Verification** and **Path** to filter the visible set.
  Keep the original report for the full record.

### Optional live review

Only enable paid review on a trusted machine where everyone with access to
the server may use your repository credentials and model budget. For live
review, install Git and GitHub CLI, authenticate `gh`, and provide
`VERCEL_API_KEY` in the server environment. For example, with the key already exported, run

```sh
EFFERENT_REVIEW_MODEL=claude EFFERENT_REVIEW_MAX_USD=0.80 bun run agents
```

Choose `claude` or `deepseek`. **Run review** asks for the repository and
pull number before sending repository context through the Vercel AI
Gateway. Each run has a separate ledger budget above zero and at most
10 USD. Actual charges can differ from the ledger's token estimates.
A review reads the current head. It cannot post comments, execute the
pull request's commands or enable repository skills. Live caches and
reports persist in `~/.efferent-review/web` and may contain private code.

## Checks

From the repository root, run `bun test packages/review packages/agents`
for the reviewer, session and HTTP tests. Run
`bun run --cwd packages/agents e2e` to try the desk at desktop, tablet
and phone widths. Set `CHROMIUM_PATH` to an installed browser or run
`bun x playwright install chromium` from `packages/agents` first.

`bun run agents:eval` runs the ten `review-desk` cases in `eval.config.ts`
with an isolated session per trial. Each gate requires all trials to pass.
Inspect `report.json` in the run under `packages/agents/.eval-results/runs/`.
The suite checks locations, severity, evidence, verification, disclosure of
limits and replay for the example, saved reports and local patches. A
negative control must reject a false confirmation.

To replay the reviewer's recorded findings against known defects, run the following
in `packages/evals-cli` with a fresh output directory for each run.

```sh
node --import tsx src/main.ts run replay --config ../review/eval.config.ts --split tuning --directory ../../.artifacts/replay-tuning
node --import tsx src/main.ts run replay --config ../review/eval.config.ts --split tuning-544 --directory ../../.artifacts/replay-544
```

In the replay results, `found` counts known defects matched to a recorded
claim. `onChange` keeps matches on changed lines. `inFullReport` counts
matches that still represent a group after merging. `shown` counts those
in the first six. For a live CLI review, add `--all-findings` to see every
reported, unsettled and unchecked claim. The JSON file already includes
them all. The replay uses recorded groups with verification off, so the
counts cannot predict how many defects a new live review will catch.
