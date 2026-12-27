# Efferent — composable agent framework on Effect 4.0.7, for Node and Bun

Rules for changing this repository. Contract: `README.md`, `docs/kernel.md`.
Human process: `CONTRIBUTING.md`. A package's own rules:
`packages/<name>/AGENTS.md`. `CLAUDE.md` links here. Skills, in
`.agents/skills/<name>/SKILL.md` (linked from `.claude/skills`):
`commit-style`, `add-port`, `write-model-text`, `effect-idioms`,
`domain-entity`, `change-event`, `release`, `trusted-publishing`,
`kernel-architecture`, `add-lesson`. Architecture decisions: `docs/adr/`.

## Task map

| Task | Read first |
|---|---|
| Write a commit, or a squash-merged PR's title and body | skill `commit-style` |
| Add a package | `foundry.config.ts` (the registration lists `quality/package-registered` names) |
| Add or change a port, an adapter or a conformance kit | skill `add-port`, `packages/core/AGENTS.md` |
| Add or change text the model reads | skill `write-model-text` |
| Write Effect code, or tsc rejects an Effect 3 name | skill `effect-idioms` |
| Add or change an entity or a stored field | skill `domain-entity` |
| Add or change an event, a journal kind or a stored payload | skill `change-event` |
| Bump the version, publish or tag (only on explicit sign-off) | skill `release`, `docs/adr/0036-the-old-engine-goes-and-the-kernel-takes-the-package-roots.md` |
| Activate or verify npm trusted publishing, or resume a partial publication | skill `trusted-publishing`, skill `release` |
| Add or change a lesson of the learn track (`/learn`) | skill `add-lesson`, `packages/website/AGENTS.md` |
| Change a gate rule, a layer or the registration lists | `foundry.config.ts`, `packages/foundry/AGENTS.md` |
| Add or change a kernel contract, a stock kernel plugin, memory or a host's turn, the kernel's spans, metrics or their export, or a way for plugins to extend each other | skill `kernel-architecture`, `docs/adr/0054-an-enterprise-agent-sdk-builder-and-staged-flow-algebra.md`, `docs/adr/0053-an-agent-s-definition-is-apart-from-the-engine-that-runs-it.md`, `docs/adr/0052-consistent-reads-for-journals-and-passages.md`, `docs/adr/0051-child-sessions-model-call-telemetry-and-standalone-recall-by-meaning.md`, `docs/adr/0050-composition-and-erasure-parity-across-the-kernel.md`, `docs/adr/0049-what-a-host-of-many-owners-needs-of-the-kernel.md`, `docs/adr/0048-an-erasure-holds-by-identity-generation-and-lock.md`, `docs/adr/0047-vectors-and-passages-can-be-kept-in-postgres-per-owner.md`, `docs/adr/0046-what-an-agent-knows-is-kept-per-owner-and-can-be-erased.md`, `docs/adr/0045-a-host-admits-a-turn-around-its-start.md`, `docs/adr/0044-a-turn-s-claim-expires.md`, `docs/adr/0043-a-store-tells-the-time-it-stamps-with.md`, `docs/adr/0042-a-session-keeps-a-stored-queue-of-input.md`, `docs/adr/0041-a-turn-is-cancelled-through-its-journal.md`, `docs/adr/0040-a-session-takes-notes-beside-its-turns.md`, `docs/adr/0039-a-browser-follows-a-session-s-records-over-a-feed.md`, `docs/adr/0038-a-journal-can-be-kept-in-postgres.md`, `docs/adr/0037-the-window-memory-goes.md`, `docs/adr/0034-media-is-kept-by-its-hash.md`, `docs/adr/0032-a-remote-embedder-charges-the-ledger-as-a-model-does.md`, `docs/adr/0030-a-kernel-host-s-telemetry-is-effect-s-exported-around-its-program.md`, `docs/adr/0028-the-workspace-s-ports-are-the-app-s-to-plug-in.md`, `docs/adr/0026-a-model-provider-charges-the-ledger-it-is-given.md`, `docs/adr/0025-what-is-recalled-can-also-be-found-by-meaning.md`, `docs/adr/0024-the-kernel-s-node-ports-live-on-an-entry-of-their-own.md`, `docs/adr/0023-what-is-recalled-is-chosen-from-the-conversation.md`, `docs/adr/0022-memory-is-kept-by-a-curator.md`, `docs/adr/0021-what-is-recalled-by-meaning-is-an-index-of-the-journal.md`, `docs/adr/0020-a-model-call-s-cost-is-held-before-it-is-sent.md`, `docs/adr/0019-what-an-agent-knows-can-be-connected.md`, `docs/adr/0018-a-background-task-reports-in-a-turn-of-its-own.md`, `docs/adr/0017-a-workspace-is-the-world-the-agent-acts-on.md`, `docs/adr/0016-a-branch-is-a-copy-cut-at-a-closed-turn.md`, `docs/adr/0015-a-model-call-is-planned-and-an-answer-is-made-once.md`, `docs/adr/0014-what-an-agent-knows-is-a-journal-of-its-own.md`, `docs/adr/0013-a-skill-is-loaded-by-a-tool-call.md`, `docs/adr/0012-a-tool-asks-through-a-contract.md`, `docs/adr/0011-a-long-result-is-sent-as-a-pointer.md`, `docs/adr/0010-a-store-is-a-part.md`, `docs/adr/0009-what-the-ui-shows-is-a-record.md`, `docs/adr/0008-a-memory-keeps-its-summary.md`, `docs/adr/0007-a-tool-reaches-its-turn.md`, `docs/adr/0006-a-sub-agent-is-a-session.md`, `docs/adr/0005-context-for-one-request.md`, `docs/adr/0004-tool-traffic-is-conversation.md`, `docs/adr/0003-journal-holds-the-conversation.md`, `docs/adr/0002-core-owns-state-plugins-own-workflows.md`, `docs/adr/0001-kernel-plugin-composition.md` |

## Architecture

- `core` (`src`): the kernel's core: ids, messages, the event envelope, the conversation's records, the `JournalStorage` and `Sessions` contracts with their kits, `Core` (events), and the `ModelSpend` ledger. Effect alone; no loop, no memory, no IO.
- `sdk` → core (`src`): the workflow contracts (memory, tools and their turn, approvals, skills, facts, knowledge kept per owner, tasks, the inbox, files, shell, search, ranking by meaning, passages of documents, erasure, a store of bytes for the model, a session's records fed to a browser, 3-tier disconnected Free-Algebra agent specs, shareable `defineCapability` facets, staged `flow()` statecharts with dual-carrier `P.*` patterns, `createAgentSdk` governance floors and canonical `AgentIr`, progressive `promptParts`, `interpretAgent` and `StepBackend`) with their kits, and the stock plugins, each a plain Effect layer; `src/node`, the ports that need a runtime's modules (the durable journals, vectors and passages in Postgres, the model providers and a remote embedder that charge the ledger, a media folder, a disk workspace and a process shell, OTLP export, a feed's SSE peer over `node:http`). Core holds no loop; the host's program or an `AgentSpec` folded by `interpretAgent` over `StepBackend` runs the turn (`docs/kernel.md`).
- The kernel is each package's `src` and root entry: `@xandreed/core`, `@xandreed/sdk` and the sdk's Node entry `@xandreed/sdk/node` (ADR 0036).
- `evals` ← `evals-cli`, `evals-langfuse`, `evals-langsmith`: tasks, trials, graders, suites; the CLI and exporters run on Node 24. `evals` → core's kernel for the `ModelSpend` ledger a run shares across its trials, nothing else.
- `review` → sdk (and its Node entry), core: `efferent-review`, a pull request reviewer on Node 24 that prepares a pull request's diff, rules and CI, runs its commands in bubblewrap sandboxes when asked, and reviews it with a model in a host's loop on the kernel (`packages/review/AGENTS.md`); its eval, `packages/review/src/evals` (layer `review-evals`), is an app of `@xandreed/evals` that the reviewer itself never imports. Private until its evals pass: out of the build's `names`, `CURATED_ENTRIES` and the Changesets group.
- `agents` → review, sdk, core. A private Node 24 host for Review desk. Only its `agents-evals` layer consumes `@xandreed/evals`. See `packages/agents/AGENTS.md`.
- `foundry` runs the gates (development tooling); `website` is the docs site and the learn track. Neither is published.

The `boundaries` layers in `foundry.config.ts` enforce the direction. Each
SDK contract folder, plugin folder and Node port has its own layer. List a
new contract in `SDK_BROWSER` after the contracts it needs. Each layer
names its direct dependencies (`packages/sdk/AGENTS.md`). Each package's test
code (as the build leaves it out: `*.test.ts`, `*.bench.ts`, `testing.ts`,
`*.testing.ts`, `testing.port.ts`, `testing/`) is its `<name>-tests` layer,
before its own, which may also import the package and, where its tests
need it, more. A layer's `externals` name exactly the third-party modules
its files import: the test libraries (`bun:test`, `fast-check`,
`effect/testing`) only in `-tests` layers, a provider package
(`@effect/ai-anthropic`) only in the sdk kernel's Anthropic provider (ADR
0026), Bun (`bun:sqlite`) only in the sdk kernel's SQLite journal, which
imports it only when built on Bun (ADR 0024). Every package loads on Node 24
and Bun. Build output goes under `.artifacts`.

## Gate rules

`bun run typecheck` runs the repo profile (`foundry.config.ts`) over every
file under `packages/*/src`, tests included (tsc errors are `ts/<code>`), then
tsc over `scripts/`; `fixtures/` are outside it. The baseline stays empty.
`no-as-never`, `no-unknown-requirements` and the rules from `no-json-parse` to
`require-concurrency-option`, but `no-instanceof-tagged-error`, skip test
code (`*.test.ts`, `*.bench.ts`, `testing.ts`, `*.testing.ts`,
`testing.port.ts`, `testing/`); `no-error-code-compare` and
`no-provider-namespace` also skip kits (`*.conformance.ts`). A new rule
with findings enters one package at a time, through a list in
`foundry.config.ts` of the packages it runs in: to add a package, fix its
findings and add its line, never the baseline; once the list names every
package, the rule takes `CHECKED` and the list is deleted. An `allow` list
or a rule's `boundary` only shrinks: an entry that excuses nothing fails,
and a list that names nothing more is deleted with its `allow`
(`ROLELESS_FILES` was shrunk to empty and deleted).

| Rule | Bans | Fix |
|---|---|---|
| `effect/no-try-catch` | `try`/`catch`, `throw`, a non-Effect `.catch()` | `Effect.fail`/`Effect.die`, `Effect.catch`/`Effect.catchTag`; foreign promises via `Effect.tryPromise` |
| `effect/no-nullable-return` | an exported function returning `A \| undefined` or `A \| null` | `Option<A>` (`Option.fromNullishOr` at the edge) |
| `effect/match-over-tag-switch` | a `switch`, an else-if ladder, an if-return ladder (adjacent `if (x._tag === …) return …`) or a ternary chain on `_tag`, `.type`, `.role` or `.mode` | `Match.valueTags(x, { … })`, `Match.value(x).pipe(Match.tag(…), Match.exhaustive)`, `Match.discriminators("type")`, `Option.match`, `Result.match`, `Exit.match`; `Match.orElse` for a deliberate default |
| `effect/no-as-any` | `as any`, `as unknown as T` | decode with Schema, or fix the type |
| `effect/no-as-never` | `as never`, `as never as T` | fix the type; a file where type erasure is the design goes in a `boundary` of the rule's entry, with its reason in the PR |
| `effect/no-unknown-requirements` | an `Effect`, `Stream` or `Layer` type with `unknown` as its requirements | name the services in R (`never` for none) or keep R a type parameter |
| `effect/no-parallel-interface` | an interface shadowing a same-named schema | `type X = typeof X.Type` |
| `effect/no-json-parse` | `JSON.parse` | decode with `Schema.fromJsonString(S)` (`decodeUnknownEffect`, `decodeUnknownResult`, `decodeUnknownOption`); `S` is `Schema.Json` when the shape is open |
| `effect/no-sync-codec` | `decodeSync`, `decodeUnknownSync`, `encodeSync`, `encodeUnknownSync` | the Effect, Result or Option codec, its failure handled |
| `effect/no-unknown-json` | `Schema.Record(Schema.String, Schema.Unknown)`, `Schema.fromJsonString(Schema.Unknown)`, but as the argument of a `Schema.encode*` call | decode the shape that is read; `Schema.Json` or `Schema.JsonObject` for JSON that stays open |
| `effect/no-record-cast` | `as Record<string, unknown>`, `as Record<string, any>`, `as { … }` | decode with a Schema, narrow with `Predicate.hasProperty`, or fix the type at its source |
| `effect/no-provider-namespace` | in core (`PROVIDER_NEUTRAL`): an `anthropic`, `openai`, `google` or `router` key, written, typed, destructured or read | carry provider metadata and options opaque; code for one provider lives in a provider's folder of the kernel's Node entry (ADR 0026) |
| `effect/no-cause-pretty-data` | `Cause.pretty` anywhere but an `Effect.log*` argument | log the cause; data keeps `Cause.prettyErrors` messages or `reasonOf` |
| `effect/no-effect-promise` | `Effect.promise` | `Effect.tryPromise` with a typed error, logged or handled |
| `effect/no-promise-all` | `Promise.all`, `Promise.allSettled` | `Effect.forEach` or `Effect.all` with a stated `concurrency` |
| `effect/callback-buffer-size` | `Stream.callback` without a `bufferSize` | pass `{ bufferSize }` |
| `effect/bounded-pubsub` | `PubSub.unbounded`, or `bounded`, `sliding` or `dropping` with an infinite capacity | a finite capacity: `PubSub.sliding(n)` (a wake-up signal: `sliding(1)`, which never loses the last), `bounded(n)` or `dropping(n)` |
| `effect/no-process-env` | `process.env` outside a `main.ts` (`ENVIRONMENT_EDGES`) | `Config.String`, `Config.Redacted`, `Config.option`: the ConfigProvider supplies it |
| `effect/no-ambient-time-random` | `Date.now`, `new Date()` without arguments; `Math.random`, `randomUUID` outside `*.adapter.ts` files | `Clock.currentTimeMillis`, in adapters too; `Random` |
| `effect/no-locale-compare` | `.localeCompare` | `Order.String` |
| `effect/require-sort-comparator` | `.sort()` or `.toSorted()` without a comparator | `Arr.sort(xs, Order.String)`, or a comparator |
| `effect/no-instanceof-tagged-error` | `instanceof` a tagged class (`instanceof Error` is fine) | `Effect.catchTag`, `Predicate.isTagged`; not `Schema.is` of the class, which checks the class too |
| `effect/no-silent-ignore` | a bare `Effect.ignore` or `Effect.ignoreCause`, `Effect.catch(() => Effect.void)`, `Effect.catchCause(() => Effect.void)`, `Effect.orElseSucceed`, unless an `Effect.tapError`/`tapCause` that logs comes first in the pipe | `Effect.ignore({ log: "Warn", message: "…" })` (`"Debug"` for an expected miss), a logging tap before it, or `Effect.catchTag` for the one expected failure |
| `effect/no-option-unwrap` | `Option.getOrNull`, `Option.getOrUndefined` outside `*.adapter.ts` files and kits | `Option.match`, `Option.getOrElse` with a real default, an optional field spread from `Option.match`; unwrap in the adapter that writes the wire |
| `effect/no-stringified-cause` | `String(e)`, `${e}` or `"…" + e` of a failure inside a tagged error's fields | keep the failure as a value (a `cause` field) and say what failed |
| `effect/no-error-code-compare` | `x.code === "<literal>"` outside the file that declares the error and its `.functions.ts` (kits may compare) | a guard the owning module exports, or a tagged error matched with `Effect.catchTag` |
| `effect/no-code-property-guard` | `Predicate.hasProperty(x, "code")` (either form), `"code" in x` | `errorCodeOf(e)` for a Node or SQLite code (`Option.contains(errorCodeOf(e), "ENOENT")`: the kernel's Node entry and evals each keep one), `Effect.catchTag` for a tagged error |
| `effect/prefer-effect-fn` | an exported function or a service method that only returns `Effect.gen(…)` | `Effect.fn("area.op")(function* (…) { … })`; `Effect.fnUntraced` for a hot helper |
| `effect/require-concurrency-option` | `Effect.forEach` or `Effect.all` over more than one effect without `concurrency` | state it: `1` when order, a shared resource or the first failure matters; a number or a config value for independent I/O |
| `effect/branded-id-fields` | in every package's `*.entity.ts` files: an unbranded id field (`id`, `<x>Id`), also through `.check(…)`, a wrapper (`optionalKey`, `OptionFromNullOr`, `Array`, `withDecodingDefaultKey`, …) or a const of the same file | a brand at the id's definition; reuse it wherever that id is held |
| `quality/no-skipped-tests` | `.skip`, `.todo`, `.only`, `xit`, `xdescribe`, `xtest` | fix or delete the test; one that needs an environment uses `test.skipIf` |
| `quality/no-empty-catch` | an empty `catch` block | handle the failure as a value |
| `quality/exports-have-consumers` | every published entry (`CURATED_ENTRIES` lists each file, and the registration gate requires each package's root entry there): an export of a package entry that no other package, script or doc code block imports and that has no `@public` tag; `export *` in an entry; a `@deprecated` export that first-party code still imports | import it where it is used, tag documented host API `@public`, or stop exporting it; name each export; move a deprecated export's importers to its replacement |
| `architecture/no-raw-promise-core` | `await`, `async`, `Promise`, `.then`, `Effect.run*` (called, passed as a value or imported by name from `effect/Effect`) in entity and use-case files | Effect values; promises belong in an adapter |
| `architecture/no-runtime-imports-core` | `node:`, `bun` and host imports in entity and use-case files | a port, implemented in a `.adapter.ts` |
| `architecture/contracts-contain-no-behavior` | an exported function in a `.entity.ts` | the paired `.entity.functions.ts` file; a use case's flow goes in its `.usecase.ts` |
| `architecture/context-tags-live-in-ports` | `Context.Service` outside `.port.ts` files and `ports/` folders | move the contract to a port file |
| `architecture/layers-live-at-edges` | `Layer.*` in entity and use-case files | build the Layer in a `.adapter.ts` |
| `architecture/role-suffix-required` | a file under `packages/*/src` (foundry aside) whose name has none of the roles below | name it for its role |
| `boundaries/illegal-import` | an import into a layer that `canImport` does not list, relative or by package name (`@xandreed/<pkg>[/<sub>]` reaches the layer of the package's entry); a subpath the package's `exports` lacks (a `-tests` layer may reach a `testing` module); a `restricted` subpath not granted as `<layer>/<sub>`, to the layer of the package's own entry too; a relative import that leaves its package | invert the dependency or move the code; import what the package exports |
| `boundaries/illegal-external` | a bare import (an import clause, or `import("…")`: dynamic or a type) that names no workspace package, missing from the layer's `externals`, where `effect` admits Effect's core modules only and each barrel (`effect/ai`, `effect/http`, `effect/testing`…) is listed by name; an external a layer lists that none of its files imports (the list only shrinks) | depend downward, or name the barrel; a test library goes in the package's `-tests` layer; widening `externals` is a reviewed change; remove an entry nothing imports |
| `quality/package-registered` | a package missing from a list the gates or the build read | add it where the message says |
| `quality/baseline-empty` | any fingerprint in `.foundry/baseline.json` | fix the finding; never `--update-baseline --allow-grow` |
| `quality/no-private-text` | in any file git tracks: a home path (`/home/<name>/`, `/Users/<name>/`, `C:\Users\<name>\`) but a placeholder one, or a term of the git-ignored local denylist `.foundry/private-terms.txt` | a relative path or a placeholder home (`/home/user/`); remove the term |

Confined local mutation and loops are allowed in pure builders when inputs are
not mutated and no mutable state escapes. Use `Ref` for shared evolving state.
Gates check syntax and dependencies; semantic review must also check complexity,
cancellation, isolation and whether tests can reject incorrect behavior.

## File roles

"Base" is every rule above except the four that look only at entity and
use-case files: `no-raw-promise-core`, `no-runtime-imports-core`,
`layers-live-at-edges` and, for entity files alone,
`contracts-contain-no-behavior`.

| File | Holds | Gates that see it |
|---|---|---|
| `x.entity.ts` | schemas, brands, tagged errors, derived types; a use case's input and output types are entities | base + those four |
| `x.entity.functions.ts` | the pure behaviour of that entity | base + `no-raw-promise-core`, `no-runtime-imports-core`, `layers-live-at-edges` |
| `x.usecase.ts` | the main flow of a use case | as `x.entity.functions.ts` |
| `x.usecase.functions.ts` | the flow's supporting logic that is no entity's rule | as `x.entity.functions.ts` |
| `x.port.ts`, `ports/*` | `Context.Service` contracts | base |
| `x.adapter.ts` | a plugin's Layers, IO | base except `no-option-unwrap`; `no-ambient-time-random` flags the wall clock only |
| `x.conformance.ts` | a port's kit, exported and shipped | base except `no-option-unwrap`, `no-error-code-compare` and `no-provider-namespace` |
| `index.ts`, `main.ts` | the public surface, as explicit named exports; a command line's entry | base (`main.ts` may read `process.env`) |
| `x.test.ts`, `testing.ts`, `x.testing.ts` | tests beside their source; scaffolding the build does not ship | base except `no-as-never`, `no-unknown-requirements` and the rules from `no-json-parse` to `require-concurrency-option` but `no-instanceof-tagged-error` |
| any other name | none outside `packages/foundry/src` | `role-suffix-required` refuses any new file without one of the roles above |

## Ports, adapters and composition

- Ports are `Context.Service` classes in a `.port.ts` file or a `ports/`
  folder: core's kernel's in `packages/core/src`, a workflow
  contract's in its folder of `packages/sdk/src/contracts`.
  Methods return `Effect` or `Stream`; expected failures are
  `Schema.TaggedError`s, absence is `Option`.
- A plugin is a plain Effect `Layer` in a `.adapter.ts` file, its type
  saying what it needs; it builds only its own services. The host composes
  plugins with `Layer.provideMerge` or provides them to its program: there
  is no plugin graph and no `main.ts` but the `evals-cli`, `review` and
  `foundry` command lines. Foreign promises go through `Effect.tryPromise`; foreign
  errors map to the port's error in one function.
- Tool failures are data: a tool declares `failureMode: "return"`, and
  `callTool` stores a failure or a defect as a failed result.
- Errors are told apart by tag and fields (`Effect.catchTag`,
  `Predicate.isTagged`), never `instanceof` or `Schema.is` of the class. A
  wrapped failure stays a value in a `cause` field; no stack reaches a
  report or the model.

Naming (skill `effect-idioms` §7 has the span policy and names):

- Service methods and exported effectful functions at a service boundary are
  `Effect.fn("area.op")`, named like the spans `session.turn` and
  `tool.call`; hot internal helpers use `Effect.fnUntraced`.
- Service keys are `@xandreed/<package>/<Name>`, for the package that
  declares the port (`@xandreed/core/Sessions`, `@xandreed/sdk/Memory`; a
  port of the Node entry `@xandreed/sdk/node/<Name>`). They freeze at
  0.23.0, their first release: after it a key is never renamed, a port
  that moves included.

## Model-facing text

Text the model reads is a contract and part of cached prompt prefixes: in
the kernel, frame it with the memory contract's `hostNote`, `framed` and
`clipTo` from `@xandreed/sdk`; pin it exactly, and follow skill
`write-model-text`.
Each package's `AGENTS.md` inventories its model-facing text and cites the
tests that pin each row by title (`path.test.ts#<part of a test's title>`).
The tests run actual rendered-text or golden comparisons.
`scripts/model-text-pins.test.ts` checks that each citation names exactly one
`test`, `it` or `describe` of its file and that that block holds an exact
expectation (in its body or a helper of the file), with negative controls for
a missing title, a shared title and a deleted pin. This is inventory
validation: deleting one expectation among several of a cited test still
passes it, so give a row's pin a test of its own, and semantic review must
still verify complete coverage of each row; a citation alone proves none.

## Definition of done

`.github/workflows/ci.yml`, in order; tests run with `HTTP_PROXY` and
`HTTPS_PROXY` unset. Before the tests, CI runs `sudo sh scripts/ci-bubblewrap.sh`
(bubblewrap and unprivileged user namespaces for the reviewer's isolation
probe, which fails rather than skips in CI); on a workstation the probe needs
`bwrap` and user namespaces, or skips. Never run the script there.

```bash
bun install --frozen-lockfile
bun run typecheck
bun packages/foundry/src/main.ts check --config packages/foundry/foundry.config.ts
bun run foundry demo
bun test
bun run build:packages
bun run verify:packages
bun run docs:generate
test -z "$(git status --porcelain -- docs packages/website/src/content/docs)"
bun run --cwd packages/website check
```

These checks are key-free, so they do not show that real provider calls work.
Provider-backed evals need explicit model and credential configuration and
keep candidate, prompt, schema and protocol versions in their evidence.

## Commits and publishing

- Commits are authored as `Xand Reed <xandreed@proton.me>`: check
  `git config user.email` first.
- Commit messages and PR text carry no co-author trailers or assistant
  attribution.
- Keep personal details, local paths and other projects' names out of every
  file, commit, comment and screenshot; never copy code from another project.
- Every PR adds an entry under "Unreleased" in `CHANGELOG.md`.
- A worktree of this repository goes under `.worktrees/`, which git ignores,
  never beside the checkout:
  `git worktree add .worktrees/<name> -b <name> --no-track origin/main`, then
  `bun install --frozen-lockfile` inside it before anything else. Without
  its own `node_modules` it resolves packages from the checkout that holds
  it. `--no-track` keeps the branch from taking `main` as its upstream, which
  a `push.default` of `tracking` or `upstream` would push to; push with an
  explicit refspec (`git push origin HEAD:refs/heads/<name>`).
- Publishing to npm and pushing a `v*` tag (it deploys the docs site) happen
  only on explicit sign-off. Merging a generated `release <version>` PR
  signs off on CI publication after its main CI passes; an explicit
  `release.yml` dispatch signs off on that selected release or retry.
