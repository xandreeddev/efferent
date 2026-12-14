import { Array as Arr } from "effect"
import type { GateSuiteConfig } from "@xandreed/foundry/domain/Rules.js"
import {
  effectArchitecturePack,
  effectPack,
  qualityPack,
} from "@xandreed/foundry/gates/rules/packs.js"

/** The rule registry is what THIS module exports — no implicit builtins. */
export const rulePacks = [effectPack, qualityPack, effectArchitecturePack]

/**
 * The canonical repo profile: the developer scripts and CI discover the
 * same contract, so nothing runs against weaker defaults than CI.
 *
 * The old line (sdk-core / sdk-adapters / cli / web / evals) is DELETED —
 * every package below was born under these rules with a ZERO-entry baseline,
 * so any finding anywhere is fresh and fails outright. The committed baseline
 * file exists only as the ratchet mechanism's anchor and stays empty.
 *
 * Boundaries: a cross-package import names the package (`@xandreed/core`),
 * and reaches the layer that holds the package's entry: dependency DIRECTION
 * is each layer's `canImport`, which names only the packages beneath it. The
 * subpath must be one the package's `exports` lists (a `-tests` layer may
 * also reach a `testing` module), and a relative import never leaves its
 * package. `externals` lists the third-party modules alone, exactly those
 * the layer's files import (by an import clause or `import("…")`): one that
 * none imports fails, so a list only shrinks. `effect` admits Effect's core
 * modules; each `effect/<module>` barrel (effect/ai was @effect/ai in v3;
 * effect/testing holds the test services) is named by itself, and no layer
 * takes the raw `effect/` or `@effect/` prefix. So a provider package
 * (`@effect/ai-anthropic`) is the sdk kernel's Anthropic provider's alone
 * (ADR 0026), Bun the kernel's SQLite journal's alone (`bun:sqlite`, imported
 * only when it is built on Bun), and the test libraries (`bun:test`,
 * `fast-check`, `effect/testing`) the `-tests` layers' alone.
 */
const CHECKED = [
  "packages/core/src/**",
  "packages/evals/src/**",
  "packages/evals-cli/src/**",
  "packages/evals-langfuse/src/**",
  "packages/evals-langsmith/src/**",
  "packages/sdk/src/**",
  "packages/review/src/**",
  "packages/agents/src/**",
  // The factory judges itself by the same profile (the dogfood).
  "packages/foundry/src/**",
]

/**
 * Test code as the build leaves it out (scripts/build-check.ts): test and
 * bench files, `testing` modules and `testing/` folders. It is never built
 * or published, so the rules that guard what crosses a boundary (casts, the
 * environment, time, randomness, decoding) do not apply to it.
 */
const TEST_SCAFFOLDING: Arr.NonEmptyReadonlyArray<string> = [
  "**/*.test.ts",
  "**/*.test.tsx",
  "**/*.bench.ts",
  "**/testing.ts",
  "**/*.testing.ts",
  "**/testing.port.ts",
  "**/testing/**",
]

/**
 * The process edges that read `process.env` themselves: an entry point's
 * `main.ts`. Everything else reads a variable through `Config`, so a
 * ConfigProvider can supply it.
 */
const ENVIRONMENT_EDGES = ["**/main.ts"]

// Keep these direct dependencies explicit. An import of "core" reaches the
// kernel. Every other name is one SDK contract folder or shared helper.
const sdkImports = (...dependencies: ReadonlyArray<string>) =>
  dependencies.map((name) => name === "core" ? "core-kernel" : `sdk-kernel-contract-${name}`)

const sdkFolder = (
  kind: "contract" | "plugin",
  folder: string,
  dependencies: ReadonlyArray<string>,
  externals: ReadonlyArray<string> = ["effect"],
) => ({
  name: `sdk-kernel-${kind}-${folder}`,
  path: `packages/sdk/src/${kind}s/${folder}/**`,
  canImport: sdkImports(...dependencies),
  externals: [...externals],
})

// Contracts in dependency order. A contract may only reach earlier contracts
// and core. Plugins can reach their contracts, never another plugin.
const SDK_BROWSER = [
  sdkFolder("contract", "embedder", ["core", "conformance"]),
  sdkFolder("contract", "feed", ["core", "conformance"]),
  sdkFolder("contract", "inbox", ["core"]),
  sdkFolder("contract", "media", ["core", "conformance"]),
  sdkFolder("contract", "memory", ["core", "conformance"], ["effect", "effect/ai"]),
  sdkFolder("contract", "render", ["core"]),
  sdkFolder("contract", "session-index", ["core", "conformance"]),
  sdkFolder("contract", "shell", ["core", "conformance"]),
  sdkFolder("contract", "summary", ["core", "conformance"]),
  sdkFolder("contract", "erasure", ["core", "conformance", "media"]),
  sdkFolder("contract", "facts", ["core", "memory"]),
  sdkFolder("contract", "files", ["core", "conformance", "memory"]),
  sdkFolder("contract", "queue", ["core", "memory"]),
  sdkFolder("contract", "skill", ["core", "memory"], ["effect", "effect/ai"]),
  sdkFolder("contract", "task", ["core", "memory"]),
  sdkFolder("contract", "turn", ["core", "memory"], ["effect", "effect/ai"]),
  sdkFolder("contract", "approval", ["core", "turn"]),
  sdkFolder("contract", "passages", ["core", "conformance", "embedder", "erasure"]),
  sdkFolder("contract", "search", ["core", "conformance", "files"]),
  sdkFolder("contract", "vector-store", ["core", "conformance", "embedder", "erasure", "session-index"]),
  sdkFolder("contract", "knowledge", ["core", "conformance", "embedder", "erasure", "media", "memory", "turn", "vector-store"]),

  sdkFolder("plugin", "approval-auto", ["approval"]),
  sdkFolder("plugin", "embedder-recorded", ["embedder"]),
  sdkFolder("plugin", "facts", ["core", "facts", "memory", "turn"], ["effect", "effect/ai"]),
  sdkFolder("plugin", "feed", ["core", "feed"]),
  sdkFolder("plugin", "files-in-memory", ["files"]),
  sdkFolder("plugin", "inbox", ["core", "inbox", "turn"]),
  sdkFolder("plugin", "journal-in-process", ["core", "erasure", "session-index"]),
  sdkFolder("plugin", "journal-web-storage", ["core"]),
  sdkFolder("plugin", "knowledge", ["core", "embedder", "erasure", "knowledge", "media", "memory", "vector-store"]),
  sdkFolder("plugin", "media-in-memory", ["media"]),
  sdkFolder("plugin", "memory-flat", ["core", "memory"]),
  sdkFolder("plugin", "memory-summary", ["core", "checkpoint", "memory", "summary", "turn"]),
  sdkFolder("plugin", "model-scripted", [], ["effect", "effect/ai"]),
  sdkFolder("plugin", "passages-in-memory", ["embedder", "erasure", "passages"]),
  sdkFolder("plugin", "search-files", ["files", "search"]),
  sdkFolder("plugin", "session", ["core", "checkpoint", "turn"]),
  sdkFolder("plugin", "shell-scripted", ["shell"]),
  sdkFolder("plugin", "skills", ["core", "memory", "skill", "turn"], ["effect", "effect/ai"]),
  sdkFolder("plugin", "tasks", ["core", "task", "turn"], ["effect", "effect/ai"]),
  sdkFolder("plugin", "tool-files", ["files", "turn"], ["effect", "effect/ai"]),
  sdkFolder("plugin", "tool-read-result", ["memory", "turn"], ["effect", "effect/ai"]),
  sdkFolder("plugin", "tool-search", ["files", "search"], ["effect", "effect/ai"]),
  sdkFolder("plugin", "tool-shell", ["shell"], ["effect", "effect/ai"]),
  sdkFolder("plugin", "vectors-in-memory", ["embedder", "erasure", "vector-store"]),
]
const SDK_BROWSER_IMPORTS = SDK_BROWSER.map((layer) => layer.name)

/** What the sdk kernel's test code may import: every layer of the kernel, and core's. */
const SDK_KERNEL_TESTS = [
  "sdk-kernel",
  ...SDK_BROWSER_IMPORTS,
  ...sdkImports("conformance", "checkpoint"),
  "sdk-kernel-node",
  "sdk-kernel-node-writer",
  "sdk-kernel-node-journal-directory",
  "sdk-kernel-node-journal-sqlite",
  "sdk-kernel-node-journal-postgres",
  "sdk-kernel-node-vectors-postgres",
  "sdk-kernel-node-model-spend",
  "sdk-kernel-node-model-openai-compatible",
  "sdk-kernel-node-model-anthropic",
  "sdk-kernel-node-embedder-openai-compatible",
  "sdk-kernel-node-media-directory",
  "sdk-kernel-node-shell-process",
  "sdk-kernel-node-files-disk",
  "sdk-kernel-node-telemetry-otlp",
  "sdk-kernel-node-feed-sse",
  "core-kernel",
]

/** A package's source, by its directory name: one entry of a list below. */
const src = (name: string): string => `packages/${name}/src/**`

/**
 * A package's test layer, `<name>-tests`: its test code, one entry per
 * TEST_SCAFFOLDING glob (a glob takes no alternatives), placed before the
 * package's own layer, since the first match wins. The test libraries are
 * allowed here and in no source layer. It may import what the package's own
 * layer may, and the package; more only where its tests need it.
 */
const testLayer = (name: string, canImport: ReadonlyArray<string>, externals: ReadonlyArray<string>) =>
  Arr.map(TEST_SCAFFOLDING, (glob) => ({ name: `${name}-tests`, path: `packages/${name}/src/${glob}`, canImport: [...canImport], externals: [...externals] }))

/**
 * Every published entry, one file per line: each `exports` subpath of each
 * package the build publishes (`names` in scripts/build-packages.ts), whose
 * every export has a first-party consumer or a `@public` tag
 * (`quality/exports-have-consumers`). The rule fails on a listed file no
 * subpath points at, and the registration gate on a package whose root
 * entry is missing here; a subpath joins in the change that adds it to
 * `exports`. A hand list, not one derived from the manifests: the
 * registration gate reads its entries from the source.
 */
const CURATED_ENTRIES: ReadonlyArray<string> = [
  "packages/core/src/index.ts",
  "packages/evals-langfuse/src/index.ts",
  "packages/evals-langsmith/src/index.ts",
  "packages/evals/src/index.ts",
  "packages/evals/src/stats.ts",
  "packages/evals-cli/src/index.ts",
  "packages/sdk/src/index.ts",
  "packages/sdk/src/node/index.ts",
]

/**
 * What `effect/branded-id-fields` judges: every package's entity files,
 * where its stored and published schemas live.
 */
const ENTITY_FILES = CHECKED.map((glob) => `${glob}/*.entity.ts`)

/**
 * The provider-neutral package (`effect/no-provider-namespace`): core
 * carries a provider's metadata and options opaque, with no file excused.
 * Its tests and kits are left out.
 */
const PROVIDER_NEUTRAL = [src("core")]

/**
 * The files that had no role suffix when `architecture/role-suffix-required`
 * arrived. FROZEN: the list only shrinks. The gate fails on an entry that
 * names a file that is gone or now has a role, so a rename, a split into an
 * entity and functions pair or a deletion removes its entry in the same
 * change; a new file takes a role instead of joining. Foundry is out of
 * the rule: development tooling laid out by folder, whose own profile
 * (`packages/foundry/foundry.config.ts`) enforces those layers.
 */
const ROLELESS_FILES = [
  "packages/evals/src/cli.functions.ts",
  "packages/evals/src/contracts/evaluation-app.contract.functions.ts",
  "packages/evals/src/contracts/evaluation-app.contract.ts",
  "packages/evals/src/evaluators/semantic.ts",
  "packages/evals/src/graders/retrieval/contextual-precision.functions.ts",
  "packages/evals/src/graders/retrieval/contextual-recall.functions.ts",
  "packages/evals/src/graders/retrieval/contextual-relevancy.functions.ts",
  "packages/evals/src/graders/retrieval/ranking.functions.ts",
  "packages/evals/src/stats.ts",
]

/**
 * No file git tracks may name a person's home directory, or a term from
 * the local denylist (`quality/no-private-text`). Tests and fixtures that
 * need a home write one of the placeholder names below, never a real one;
 * no file is exempt. The denylist is optional and never committed: one
 * term per line (blank lines and `#` lines skipped), matched
 * case-insensitively as a whole word; without the file only paths are
 * checked, and the gate fails if git would not ignore it.
 */
const privateText: NonNullable<typeof GateSuiteConfig.Encoded["privateText"]> = {
  include: ["**"],
  exclude: ["**/*.png"],
  placeholders: ["user", "username", "me", "you", "someone", "example", "runner", "Shared"],
  denylist: ".foundry/private-terms.txt",
}

/**
 * A package is gated, built and published only once it is listed by hand:
 * in CHECKED, in a boundaries layer below, in the build's `names`, in the
 * base tsconfig's `paths` and its root entry in CURATED_ENTRIES. The
 * registration gate fails on every package one of them misses, naming the
 * list. The docs site is not a TypeScript package of the framework, and
 * foundry is development tooling. The reviewer and web host are private
 * applications. The gates cover them and the distribution omits them.
 */
const registration: NonNullable<typeof GateSuiteConfig.Encoded["registration"]> = {
  roots: ["packages"],
  exclude: ["packages/website"],
  registries: [
    { source: "rules", hint: 'add "{path}/src/**" to CHECKED in foundry.config.ts' },
    {
      source: "boundaries",
      hint: 'add a "{dir}" layer for "{path}/src/**" to boundaries.layers in foundry.config.ts, naming what it may import',
    },
    {
      source: "const",
      file: "scripts/build-packages.ts",
      name: "names",
      entry: "{dir}",
      // The reviewer is not published yet: it joins the release group once its evals pass.
      exclude: ["packages/foundry", "packages/review", "packages/agents"],
      hint: 'add "{dir}" to `names` in scripts/build-packages.ts; an unlisted package is never built, verified or published',
    },
    {
      source: "const",
      file: "foundry.config.ts",
      name: "CURATED_ENTRIES",
      entry: "{path}/src/index.ts",
      exclude: ["packages/foundry", "packages/review", "packages/agents"],
      hint: 'add "{path}/src/index.ts", and each subpath entry of its package.json `exports`, to CURATED_ENTRIES in foundry.config.ts: each export is then imported by another package, a script or a doc code block, or tagged @public',
    },
    { source: "json-keys", file: "tsconfig.base.json", keys: ["compilerOptions", "paths"], entry: "{name}" },
  ],
}

const config: typeof GateSuiteConfig.Encoded = {
  tsconfig: "tsconfig.json",
  typecheck: true,
  // `.foundry/baseline.json` is only the ratchet's anchor: it grandfathers
  // nothing, and `bun run typecheck` fails while it holds a fingerprint.
  baseline: "empty",
  registration,
  privateText,
  rules: [
    { rule: "effect/no-try-catch", include: CHECKED },
    { rule: "effect/no-nullable-return", include: CHECKED },
    { rule: "effect/match-over-tag-switch", include: CHECKED },
    { rule: "effect/no-as-any", include: CHECKED },
    { rule: "effect/no-as-never", include: CHECKED, exclude: TEST_SCAFFOLDING },
    { rule: "effect/no-parallel-interface", include: CHECKED },
    // What crosses a boundary is decoded, or comes from a service.
    { rule: "effect/no-json-parse", include: CHECKED, exclude: TEST_SCAFFOLDING },
    { rule: "effect/no-sync-codec", include: CHECKED, exclude: TEST_SCAFFOLDING },
    { rule: "effect/no-cause-pretty-data", include: CHECKED, exclude: TEST_SCAFFOLDING },
    { rule: "effect/no-effect-promise", include: CHECKED, exclude: TEST_SCAFFOLDING },
    { rule: "effect/no-promise-all", include: CHECKED, exclude: TEST_SCAFFOLDING },
    { rule: "effect/callback-buffer-size", include: CHECKED, exclude: TEST_SCAFFOLDING },
    { rule: "effect/bounded-pubsub", include: CHECKED, exclude: TEST_SCAFFOLDING },
    { rule: "effect/no-process-env", include: CHECKED, exclude: [...ENVIRONMENT_EDGES, ...TEST_SCAFFOLDING] },
    { rule: "effect/no-ambient-time-random", include: CHECKED, exclude: TEST_SCAFFOLDING },
    { rule: "effect/no-locale-compare", include: CHECKED, exclude: TEST_SCAFFOLDING },
    { rule: "effect/require-sort-comparator", include: CHECKED, exclude: TEST_SCAFFOLDING },
    // Tests too: one that checks an error by its class passes where a second copy of core fails.
    { rule: "effect/no-instanceof-tagged-error", include: CHECKED },
    // A failure is kept and logged, not dropped; absence stays an Option.
    { rule: "effect/no-silent-ignore", include: CHECKED, exclude: TEST_SCAFFOLDING },
    {
      rule: "effect/no-option-unwrap",
      include: CHECKED,
      exclude: ["**/*.adapter.ts", "**/*.conformance.ts", ...TEST_SCAFFOLDING],
    },
    { rule: "effect/no-stringified-cause", include: CHECKED, exclude: TEST_SCAFFOLDING },
    { rule: "effect/no-unknown-json", include: CHECKED, exclude: TEST_SCAFFOLDING },
    { rule: "effect/no-record-cast", include: CHECKED, exclude: TEST_SCAFFOLDING },
    // Provider metadata and options stay opaque where no provider is meant.
    {
      rule: "effect/no-provider-namespace",
      include: PROVIDER_NEUTRAL,
      exclude: ["**/*.conformance.ts", ...TEST_SCAFFOLDING],
    },
    // A kit asserts the codes its port publishes.
    { rule: "effect/no-error-code-compare", include: CHECKED, exclude: ["**/*.conformance.ts", ...TEST_SCAFFOLDING] },
    // A foreign code is read by `errorCodeOf`.
    { rule: "effect/no-code-property-guard", include: CHECKED, exclude: TEST_SCAFFOLDING },
    { rule: "effect/prefer-effect-fn", include: CHECKED, exclude: TEST_SCAFFOLDING },
    { rule: "effect/require-concurrency-option", include: CHECKED, exclude: TEST_SCAFFOLDING },
    // What an effect requires is in its type.
    { rule: "effect/no-unknown-requirements", include: CHECKED, exclude: TEST_SCAFFOLDING },
    { rule: "quality/no-skipped-tests", include: CHECKED },
    { rule: "quality/no-empty-catch", include: CHECKED },
    // Every published entry (the list above).
    { rule: "quality/exports-have-consumers", include: CURATED_ENTRIES },
    { rule: "architecture/no-raw-promise-core", include: CHECKED },
    { rule: "architecture/no-runtime-imports-core", include: CHECKED },
    { rule: "architecture/contracts-contain-no-behavior", include: CHECKED },
    { rule: "architecture/context-tags-live-in-ports", include: CHECKED },
    { rule: "architecture/layers-live-at-edges", include: CHECKED },
    { rule: "architecture/role-suffix-required", include: CHECKED, exclude: ["packages/foundry/**"], allow: ROLELESS_FILES },
    { rule: "effect/branded-id-fields", include: ENTITY_FILES },
  ],
  checks: [],
  boundaries: {
    layers: [
      // The CLI's and the exporters' tests use the evals fixture, a testing module evals does not export.
      ...testLayer("evals-cli", ["evals-cli", "evals", "core-kernel"], ["effect", "node:", "bun:test", "fast-check"]),
      { name: "evals-cli", path: src("evals-cli"), canImport: ["evals"], externals: ["effect", "node:", "tsx/esm/api"] },
      ...testLayer("evals-langfuse", ["evals-langfuse", "evals"], ["effect", "effect/testing", "bun:test"]),
      { name: "evals-langfuse", path: src("evals-langfuse"), canImport: ["evals"], externals: ["effect", "@langfuse/client", "node:"] },
      ...testLayer("evals-langsmith", ["evals-langsmith", "evals"], ["effect", "effect/testing", "bun:test"]),
      { name: "evals-langsmith", path: src("evals-langsmith"), canImport: ["evals"], externals: ["effect", "langsmith", "node:"] },
      // evals reaches core only for the ModelSpend ledger its runs share across their trials.
      // The eval tests also reach the kernel's Node entry (`@xandreed/sdk/node`, a devDependency, a restricted
      // subpath of `sdk-kernel`, the layer of the sdk's root entry): one runs a run's budget over a real model provider
      // of the kernel's (ADR 0026). The package's own code never imports the sdk.
      ...testLayer("evals", ["evals", "core-kernel", "sdk-kernel/node"], ["effect", "effect/ai", "effect/http", "node:", "bun:test"]),
      { name: "evals", path: src("evals"), canImport: ["core-kernel"], externals: ["effect", "effect/ai", "@noble/hashes/"] },
      // Core's kernel (`packages/core/src`, the package's root entry): one layer for all its roles, which imports
      // no runtime module. A package that imports `@xandreed/core` names `core-kernel`; the layer keeps its name.
      { name: "core-kernel-tests", path: "packages/core/src/**/*.test.ts", canImport: ["core-kernel"], externals: ["effect", "bun:test"] },
      { name: "core-kernel", path: "packages/core/src/**", canImport: [], externals: ["effect"] },
      // The reviewer's eval (`packages/review/src/evals`): an app of `@xandreed/evals` over the reviewer's own pure parts,
      // before the reviewer's layers so its files are its own. The reviewer itself never imports the eval package.
      { name: "review-evals-tests", path: "packages/review/src/evals/**/*.test.ts", canImport: ["review-evals", "review", "evals", "core-kernel"], externals: ["effect", "bun:test"] },
      { name: "review-evals", path: "packages/review/src/evals/**", canImport: ["review", "evals"], externals: ["effect", "node:"] },
      // The reviewer: a command line over the kernel's shell (`@xandreed/sdk/node`'s `processShell`) and Node's modules,
      // whose passes are a host's loop on the kernel: core's sessions and spend ledger, Effect AI's model and tools.
      ...testLayer("review", ["review", "sdk-kernel", "sdk-kernel/node", "core-kernel"], ["effect", "effect/ai", "effect/http", "node:", "bun:test"]),
      { name: "review", path: src("review"), canImport: ["core-kernel", "sdk-kernel", "sdk-kernel/node"], externals: ["effect", "effect/ai", "node:"] },
      { name: "agents-evals-tests", path: "packages/agents/src/evals/**/*.test.ts", canImport: ["agents-evals", "evals"], externals: ["effect", "bun:test"] },
      { name: "agents-evals", path: "packages/agents/src/evals/**", canImport: ["agents", "evals", "core-kernel"], externals: ["effect"] },
      ...testLayer("agents", ["agents", "review", "core-kernel", "sdk-kernel"], ["effect", "node:", "bun:test"]),
      { name: "agents", path: src("agents"), canImport: ["review", "core-kernel", "sdk-kernel"], externals: ["effect", "node:"] },
      ...testLayer("foundry", ["foundry"], ["effect", "effect/testing", "typescript", "node:", "bun:test"]),
      { name: "foundry", path: src("foundry"), canImport: [], externals: ["effect", "typescript", "node:"] },
      // The sdk's kernel (`packages/sdk/src`, the package's root entry; its
      // Node entry `./node`, a restricted subpath of `sdk-kernel`, so the
      // browser entry cannot reach it by the package's name). The layers keep
      // their `sdk-kernel-*` names. It imports core's kernel and nothing else of the workspace.
      // SDK_BROWSER declares a layer per contract and plugin folder (ADR 0002).
      // The entry can import those folders. Tests come first so a fixture
      // beside a contract, plugin or Node adapter stays in the test layer.
      ...Arr.map(TEST_SCAFFOLDING, (glob) => ({
        name: "sdk-kernel-tests",
        path: `packages/sdk/src/${glob}`,
        canImport: [...SDK_KERNEL_TESTS],
        externals: ["effect", "effect/ai", "effect/http", "effect/sql", "effect/reactivity", "effect/testing", "node:", "bun:sqlite", "bun:test", "@effect/sql-pg"],
      })),
      // The kernel's Node entry (`packages/sdk/src/node`, `./node`, ADR 0024): the ports that need a
      // runtime's modules, which Node 24 and Bun both provide. One layer per folder: the one-writer lock
      // (`writer/`), shared by the stores, and each port's folder, which imports core's kernel, the contracts and
      // the lock, never another port's folder; then the entry, which reaches them all. None is in `sdk-kernel`'s
      // `canImport`, so the browser entry cannot import one. `bun:sqlite` is imported only when the SQLite journal
      // is built on Bun (`node:sqlite` on Node), so the entry loads on both. A new port's folder gets its layer
      // here, its name in the entry's `canImport` and in `SDK_KERNEL_TESTS`.
      { name: "sdk-kernel-node-writer", path: "packages/sdk/src/node/writer/**", canImport: [], externals: ["effect", "node:"] },
      { name: "sdk-kernel-node-journal-directory", path: "packages/sdk/src/node/journal-directory/**", canImport: ["sdk-kernel-node-writer", ...sdkImports("core", "erasure", "session-index")], externals: ["effect", "node:"] },
      { name: "sdk-kernel-node-journal-sqlite", path: "packages/sdk/src/node/journal-sqlite/**", canImport: ["sdk-kernel-node-writer", ...sdkImports("core", "erasure", "session-index")], externals: ["effect", "node:", "bun:sqlite"] },
      // A journal in a Postgres schema (ADR 0038), over the `SqlClient` the host provides (`effect/sql`): it names no
      // driver, and takes no writer lock, since a Postgres store has many writers; it imports the lock's folder for
      // `JournalOpenFailed` alone. The tests run it over `@effect/sql-pg`.
      { name: "sdk-kernel-node-journal-postgres", path: "packages/sdk/src/node/journal-postgres/**", canImport: ["sdk-kernel-node-writer", ...sdkImports("core", "erasure", "session-index")], externals: ["effect", "effect/sql"] },
      // Vectors and passages in Postgres schemas of their own (ADR 0047), over the host's `SqlClient` and pgvector:
      // the `VectorSpaces`, `VectorStore` and `PassageStore` contracts. The tests run them over `@effect/sql-pg`.
      { name: "sdk-kernel-node-vectors-postgres", path: "packages/sdk/src/node/vectors-postgres/**", canImport: sdkImports("embedder", "erasure", "passages", "vector-store"), externals: ["effect", "effect/sql"] },
      // The model providers (ADR 0026): the spend charge both share (`model-spend/`, as the stores share the lock), and
      // a folder per provider. The Anthropic one is the only layer that names a provider
      // package (`@effect/ai-anthropic`); the OpenAI-compatible one speaks its wire itself.
      { name: "sdk-kernel-node-model-spend", path: "packages/sdk/src/node/model-spend/**", canImport: sdkImports("core", "turn"), externals: ["effect", "effect/ai", "effect/http"] },
      // `effect/encoding` for a user's file, sent as base64 in a `data:` URL.
      { name: "sdk-kernel-node-model-openai-compatible", path: "packages/sdk/src/node/model-openai-compatible/**", canImport: ["sdk-kernel-node-model-spend", "core-kernel"], externals: ["effect", "effect/ai", "effect/encoding", "effect/http"] },
      { name: "sdk-kernel-node-model-anthropic", path: "packages/sdk/src/node/model-anthropic/**", canImport: ["sdk-kernel-node-model-spend", "core-kernel"], externals: ["effect", "effect/ai", "effect/http", "@effect/ai-anthropic"] },
      // An embedder over the OpenAI-compatible `/embeddings` wire (ADR 0032): the contract it implements, and the charge the
      // model providers share, since its requests charge the ledger as theirs do.
      { name: "sdk-kernel-node-embedder-openai-compatible", path: "packages/sdk/src/node/embedder-openai-compatible/**", canImport: ["sdk-kernel-node-model-spend", ...sdkImports("core", "embedder", "turn")], externals: ["effect", "effect/ai", "effect/http"] },
      // The workspace's ports (ADR 0028): a shell over `node:child_process`, and files in a folder of the disk. Each imports the contract it implements
      // and nothing of another port's folder; it holds no store, so it takes no lock.
      { name: "sdk-kernel-node-shell-process", path: "packages/sdk/src/node/shell-process/**", canImport: sdkImports("shell"), externals: ["effect", "node:"] },
      // A media store in a folder (ADR 0034): the contract it implements, nothing of another port's folder, and no lock,
      // since a blob never changes once kept.
      { name: "sdk-kernel-node-media-directory", path: "packages/sdk/src/node/media-directory/**", canImport: sdkImports("media"), externals: ["effect", "node:"] },
      { name: "sdk-kernel-node-files-disk", path: "packages/sdk/src/node/files-disk/**", canImport: sdkImports("files"), externals: ["effect", "node:"] },
      // The export of a host's traces and metrics over OTLP/HTTP (ADR 0030): Effect's own exporters behind a span policy,
      // a layer around the host's program. It imports nothing of the kernel: the spans and metrics it sends are the
      // program's, whoever made them.
      { name: "sdk-kernel-node-telemetry-otlp", path: "packages/sdk/src/node/telemetry-otlp/**", canImport: [], externals: ["effect", "effect/ai", "effect/http", "effect/observability"] },
      // A feed's SSE peer over a `node:http` response (ADR 0039): the contract's peer it implements, and `node:zlib` to
      // compress what it writes.
      { name: "sdk-kernel-node-feed-sse", path: "packages/sdk/src/node/feed-sse/**", canImport: sdkImports("feed"), externals: ["effect", "node:"] },
      { name: "sdk-kernel-node", path: "packages/sdk/src/node/**", canImport: ["sdk-kernel-node-writer", "sdk-kernel-node-journal-directory", "sdk-kernel-node-journal-sqlite", "sdk-kernel-node-journal-postgres", "sdk-kernel-node-vectors-postgres", "sdk-kernel-node-model-spend", "sdk-kernel-node-model-openai-compatible", "sdk-kernel-node-model-anthropic", "sdk-kernel-node-embedder-openai-compatible", "sdk-kernel-node-media-directory", "sdk-kernel-node-shell-process", "sdk-kernel-node-files-disk", "sdk-kernel-node-telemetry-otlp", "sdk-kernel-node-feed-sse"], externals: [] },
      { name: "sdk-kernel-contract-conformance", path: "packages/sdk/src/contracts/conformance.entity.functions.ts", canImport: ["core-kernel"], externals: ["effect"] },
      { name: "sdk-kernel-contract-checkpoint", path: "packages/sdk/src/contracts/checkpoint.usecase.ts", canImport: ["core-kernel"], externals: ["effect"] },
      ...SDK_BROWSER,
      // Unregistered folders cannot inherit the entry's access to every plugin.
      { name: "sdk-kernel-contracts", path: "packages/sdk/src/contracts/**", canImport: [], externals: [] },
      { name: "sdk-kernel-plugins", path: "packages/sdk/src/plugins/**", canImport: [], externals: [] },
      { name: "sdk-kernel", path: "packages/sdk/src/**", canImport: SDK_BROWSER_IMPORTS, externals: [], restricted: ["node"] },
    ],
  },
}

export default config
