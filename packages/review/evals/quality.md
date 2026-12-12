# Scoring full reviews on held-out pull requests

The `review-quality` configuration reads private files supplied by the operator.
It needs no provider key and opens neither the mined cases nor the tuning
replay. A replay score measures what happens to previously recorded findings.
Use full reviews and independent judgments to estimate what a reader would see.

## Freeze the evaluation

1. Before looking at results, record a protocol version, the candidate builds,
   model and review settings, the number of independent runs per pull request,
   the rubric and the decision criteria. Keep an exclusion list of **every**
   pull request used for tuning, including prompt development and calibration.
   Exclude all commits of each such pull request. Five mined held-out defects
   share pull requests with tuning.
2. Select a separate roster with both defective and clean pull requests.
   Have independent reviewers inventory the defects on the pinned commits
   before seeing candidate output. Record missed defects too. Keep this
   inventory and the rubric version private and separate from tuning.
3. Collect the original `review.json` files from full pull request runs for
   each candidate on the same roster, at identical head and base commits.
   Retain runs with no findings. Track failed runs separately and follow the
   prespecified failure policy. An incomplete report or a report with no
   finished finder prevents scoring. Never substitute a replay of selected
   groups or select the best run.

Keep all evidence outside the checkout. The operator is responsible for
the completeness of the roster, independence of the runs, accuracy of the
tuning exclusion list and provenance of the reports.

## Prepare a blind review

Use the [wire schemas](../src/evals/quality.entity.ts) for the two input
files. In `batch.json`, set `protocol` to the protocol version and
`repetitions` to a positive integer. Put the tuning exclusions in `tuning`
as objects with `repo` and `number`. Each entry of `candidates` has a unique
`id`, a build `version` and a `reports` array of complete JSON objects.
Use distinct run names per pull request across all candidates. The command
checks the roster, commit pairs, repetition counts and each candidate's
model, prompt, tools, limits, effort, finder, vote and verification settings.

From the repository root, set `evidence` to the absolute path of a fresh
private directory containing `batch.json`. Run with Node 24.

```sh
cd packages/evals-cli
config=../review/src/evals/quality.adapter.ts
node --import tsx src/main.ts validate --config "$config"
node --import tsx src/main.ts blind --config "$config" \
  --batch "$evidence/batch.json" > "$evidence/blind.json"
```

Give the independent adjudicators only `blind.json`, the pinned changes,
the inventory and the rubric. Each entry in `reviews` has an opaque `review`
identifier, the pull request and commit pair, and an array of `findings`.
Each finding has an opaque `finding` identifier, location, severity, kind
and claim. The projection omits candidate metadata, internal checks and
costs. Check whether claim text itself could identify a candidate before
sharing it. Keep the original reports private.

## Record judgments and score

The independent adjudicators supply `judgments.json` with these fields.

| Field | Contents |
| --- | --- |
| `batch` | Exact batch digest from `blind.json` |
| `dataset`, `version`, `rubric` | Dataset name, inventory version and rubric version |
| `independent`, `blinded` | Both must be `true`. These attestations require human verification. |
| `pulls` | One entry per pull request with `repo`, `number`, `sha`, `base` and `defects`. Each defect has a unique `id` within the pull and a `severity` of `high`, `medium` or `low`. Use an empty array for each reviewed clean control. |
| `verdicts` | One entry per visible claim with its `finding` identifier, the matched `defect` ID or JSON `null` for a false claim, and a nonempty `reason`. Match the defect mechanism. Nearby lines alone are insufficient. |

Resolve disputes independently and version any inventory correction before
unblinding. Use the same batch in the same shell.

```sh
node --import tsx src/main.ts score --config "$config" \
  --batch "$evidence/batch.json" --judgments "$evidence/judgments.json" \
  > "$evidence/score.json"
```

The scorer checks coverage, commits, verdicts and the batch digest before
producing scores. The result identifies the protocol, batch, adjudication,
dataset, rubric and candidate configurations. It contains no claim text.

## Read the results

- **Precision** counts credited claims over all visible claims, including
  duplicates. Visibility follows the report's three lists in order, at most
  six each from reported, unsettled and unchecked findings. Only the first
  match to a defect in a given review earns credit.
- **Recall** counts matched reference defects over all reference defects
  across reviews. The severity breakdown uses claimed severity for precision
  and reference severity for recall.
- **False positives per clean review** counts displayed claims on clean
  controls divided by the number of clean reviews. The result also reports
  duplicate claims, total and mean USD cost, and median and p95 wall time
  in milliseconds.

Each ratio includes its numerator, denominator and count of contributing
pull requests. A zero denominator gives a null value. The 95% percentile
interval uses 1,000 deterministic bootstrap draws of pull requests with
positive denominators, keeping every repetition of a pull request together.
With fewer than two contributing pull requests both bounds are null.
Interpret small samples cautiously. These are per-candidate intervals,
and the command makes no publication decision.
