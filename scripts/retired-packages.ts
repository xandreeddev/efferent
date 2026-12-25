#!/usr/bin/env bun
/** Build and pack the one-time 0.23.0 deprecation-notice archives for the 18 retired pre-0.23.0 npm packages. */
import { createHash } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { Order, Result, Schema } from "effect"
import { landingCommand, landingSource } from "./npm-landing.js"
import type { LandingCommand, LandingSource } from "./npm-landing.js"

export const RETIRED_NOTICE_VERSION = "0.23.0"
export const RETIRED_MIGRATION_URL = "https://xandreeddev.github.io/efferent/docs/no-longer-published/"

export interface RetiredPackageSpec {
  readonly name: string
  readonly replacement: string
}

export const RETIRED_PACKAGES: ReadonlyArray<RetiredPackageSpec> = [
  {
    name: "@xandreed/runtime",
    replacement:
      "Compose plain Effect layers with Layer.provideMerge, or define disconnected agents with agent(...).init(...).loop(...) and interpretAgent in @xandreed/sdk.",
  },
  {
    name: "@xandreed/process-host",
    replacement:
      "Build process hosts directly over @xandreed/core and @xandreed/sdk/node.",
  },
  {
    name: "@xandreed/plugin-agent-loop",
    replacement:
      "Use agent(...).init(...).loop(...) with interpretAgent and StepBackend (or write a loop over modelAnswer and callTool) in @xandreed/sdk.",
  },
  {
    name: "@xandreed/plugin-memory-window",
    replacement:
      "Use summaryMemory over Summarizer (for budgeted conversations) or flatMemory in @xandreed/sdk.",
  },
  {
    name: "@xandreed/plugin-memory-summary",
    replacement:
      "Use summaryMemory over Summarizer in @xandreed/sdk.",
  },
  {
    name: "@xandreed/plugin-memory-digest",
    replacement:
      "Use pointer-clipping memories (pointed, flatMemoryWith, summaryMemory({ pointers })) with readResultTool / ReadResult in @xandreed/sdk.",
  },
  {
    name: "@xandreed/plugin-memory",
    replacement:
      "Use curate and withKnowledge (curated memory), withFacts and freerFactTools / factTools in @xandreed/sdk, and openAiCompatibleEmbedder in @xandreed/sdk/node.",
  },
  {
    name: "@xandreed/plugin-rag",
    replacement:
      "Use withKnowledgeByMeaning, withOwnedKnowledgeByMeaning, recallKnowledgeByMeaning, and PassageStore (indexPassages, findPassages, inMemoryPassages, postgresPassages) in @xandreed/sdk and @xandreed/sdk/node.",
  },
  {
    name: "@xandreed/plugin-knowledge-postgres",
    replacement:
      "Use postgresVectors, postgresPassages, postgresJournal, and erasablePostgresJournal in @xandreed/sdk/node.",
  },
  {
    name: "@xandreed/plugin-tool-discovery",
    replacement:
      "Use defineFreerSkill and freerSkills (or defineSkill, skills, and LoadSkill) in @xandreed/sdk.",
  },
  {
    name: "@xandreed/plugin-models",
    replacement:
      "Use openAiCompatibleModel and anthropicModel (charging ModelSpend) in @xandreed/sdk/node.",
  },
  {
    name: "@xandreed/plugin-session-files",
    replacement:
      "Use directoryJournal, erasableDirectoryJournal, and directoryMedia in @xandreed/sdk/node.",
  },
  {
    name: "@xandreed/plugin-session-sqlite",
    replacement:
      "Use sqliteJournal and erasableSqliteJournal in @xandreed/sdk/node.",
  },
  {
    name: "@xandreed/plugin-sessions",
    replacement:
      "Use sessions, recoverTurns, SessionIndex, enqueue / takeSteers, and inbox in @xandreed/sdk.",
  },
  {
    name: "@xandreed/plugin-tasks",
    replacement:
      "Use tasks(run) with freerTaskTools (startTaskTool, cancelTaskTool) or taskTools in @xandreed/sdk.",
  },
  {
    name: "@xandreed/plugin-render",
    replacement:
      "Use showView, viewsOf, progressEvent, and Feed (feed, serveSse) in @xandreed/sdk, plus sseNodePeer in @xandreed/sdk/node.",
  },
  {
    name: "@xandreed/plugin-workspace",
    replacement:
      "Use diskFiles and processShell in @xandreed/sdk/node with filesSearch, freerFileTools, freerShellTools, and freerSearchTools in @xandreed/sdk.",
  },
  {
    name: "@xandreed/plugin-telemetry",
    replacement:
      "Use otlpTelemetry and otlpTelemetryFromEnv in @xandreed/sdk/node.",
  },
]

export const decodeRetiredJson = <A, I>(schema: Schema.Codec<A, I>, text: string): A =>
  Result.match(Schema.decodeUnknownResult(Schema.fromJsonString(schema))(text), {
    onSuccess: (value) => value,
    onFailure: () => {
      throw new Error("Invalid retired npm package metadata")
    },
  })

export const retiredDeprecationNotice = (spec: RetiredPackageSpec): string =>
  `${spec.name} was retired in 0.23.0. ${spec.replacement} Migration guide: ${RETIRED_MIGRATION_URL}`

export const retiredSlug = (name: string): string =>
  name.replace(/^@xandreed\//, "")

export const retiredExpectedTarballFilename = (name: string): string =>
  `xandreed-${retiredSlug(name)}-${RETIRED_NOTICE_VERSION}.tgz`

export const retiredManifest = (spec: RetiredPackageSpec, source: LandingSource) => ({
  name: spec.name,
  version: RETIRED_NOTICE_VERSION,
  description: `DEPRECATED — retired in 0.23.0 and replaced by @xandreed/core and @xandreed/sdk. See ${RETIRED_MIGRATION_URL}`,
  deprecated: retiredDeprecationNotice(spec),
  type: "module",
  main: "./index.js",
  types: "./index.d.ts",
  exports: {
    ".": {
      types: "./index.d.ts",
      default: "./index.js",
    },
  },
  license: "MIT",
  gitHead: source.sha,
  repository: { type: "git", url: "git+https://github.com/xandreeddev/efferent.git" },
  homepage: RETIRED_MIGRATION_URL,
  files: ["README.md", "LICENSE", "index.js", "index.d.ts"],
})

export const retiredReadme = (spec: RetiredPackageSpec, source: LandingSource): string =>
  [
    `# ${spec.name} (Deprecated)`,
    "",
    `> **Deprecated — retired in 0.23.0.** \`${spec.name}\` belonged to Efferent's pre-0.23.0 plugin engine. Version \`0.22.0\` remains untouched on npm for existing \`^0.22.0\` pins; new and upgraded projects use \`@xandreed/core\` and \`@xandreed/sdk\`.`,
    "",
    "```sh",
    "npm install effect @xandreed/core @xandreed/sdk",
    "```",
    "",
    "## What to use instead",
    "",
    spec.replacement,
    "",
    "## Migration links",
    "",
    `- [Packages that are no longer published](${RETIRED_MIGRATION_URL})`,
    "- [Getting started](https://xandreeddev.github.io/efferent/docs/getting-started/)",
    "- [Interactive learn track](https://xandreeddev.github.io/efferent/learn/)",
    `- [Source commit ${source.sha.slice(0, 11)}](https://github.com/xandreeddev/efferent/tree/${source.sha})`,
    "",
  ].join("\n")

export const retiredEntryJs = (spec: RetiredPackageSpec): string =>
  `throw new Error(${JSON.stringify(retiredDeprecationNotice(spec))});\n`

export const retiredEntryDts = (spec: RetiredPackageSpec): string =>
  `/**\n * @deprecated ${retiredDeprecationNotice(spec)}\n */\nexport declare const RETIRED_PACKAGE: unique symbol\n`

const Packed = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    version: Schema.String,
    filename: Schema.String,
    integrity: Schema.String,
    files: Schema.Array(Schema.Struct({ path: Schema.String })),
  }),
)

const EXPECTED_FILES = ["LICENSE", "README.md", "index.d.ts", "index.js", "package.json"]

export interface RetiredPack {
  readonly name: string
  readonly version: string
  readonly sha: string
  readonly deprecated: string
  readonly directory: string
  readonly tarball: string
  readonly integrity: string
}

export interface RetiredPackBatch extends LandingSource {
  readonly noticeVersion: string
  readonly packages: ReadonlyArray<RetiredPack>
}

export const packRetiredPackages = async (
  root: string,
  run: LandingCommand = landingCommand,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RetiredPackBatch> => {
  const source = await landingSource(root, run, env)
  const stagingRoot = join(source.root, ".artifacts/npm-retired")
  const archives = join(source.root, ".artifacts/npm-retired-pack")
  const license = await readFile(join(source.root, "LICENSE"), "utf8")
  await rm(stagingRoot, { recursive: true, force: true })
  await rm(archives, { recursive: true, force: true })
  await mkdir(stagingRoot, { recursive: true })
  await mkdir(archives, { recursive: true })

  const packages: Array<RetiredPack> = []
  for (const spec of RETIRED_PACKAGES) {
    const slug = retiredSlug(spec.name)
    const directory = join(stagingRoot, slug)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, "package.json"), `${JSON.stringify(retiredManifest(spec, source), null, 2)}\n`, { mode: 0o644 })
    await writeFile(join(directory, "README.md"), retiredReadme(spec, source), { mode: 0o644 })
    await writeFile(join(directory, "LICENSE"), license, { mode: 0o644 })
    await writeFile(join(directory, "index.js"), retiredEntryJs(spec), { mode: 0o644 })
    await writeFile(join(directory, "index.d.ts"), retiredEntryDts(spec), { mode: 0o644 })

    const result = await run(["npm", "pack", directory, "--json", "--ignore-scripts", "--pack-destination", archives], source.root, env)
    if (result.code !== 0) {
      throw new Error(`npm pack failed for retired package ${spec.name}: ${(result.stderr.trim() || result.stdout.trim()).slice(0, 8000)}`)
    }
    const records = decodeRetiredJson(Packed, result.stdout)
    const packed = records[0]
    const paths = packed?.files.map((file) => file.path).sort(Order.String) ?? []
    const expectedFilename = retiredExpectedTarballFilename(spec.name)
    if (
      records.length !== 1 ||
      !packed ||
      packed.name !== spec.name ||
      packed.version !== RETIRED_NOTICE_VERSION ||
      basename(packed.filename) !== packed.filename ||
      packed.filename !== expectedFilename ||
      JSON.stringify(paths) !== JSON.stringify(EXPECTED_FILES)
    ) {
      throw new Error(`The retired archive for ${spec.name} must contain exactly ${EXPECTED_FILES.join(", ")}`)
    }
    const tarball = join(archives, packed.filename)
    const integrity = `sha512-${createHash("sha512").update(await readFile(tarball)).digest("base64")}`
    if (packed.integrity !== integrity) {
      throw new Error(`The npm pack integrity does not match the retired tarball for ${spec.name}`)
    }
    packages.push({
      name: spec.name,
      version: RETIRED_NOTICE_VERSION,
      sha: source.sha,
      deprecated: retiredDeprecationNotice(spec),
      directory,
      tarball,
      integrity,
    })
  }

  return {
    ...source,
    noticeVersion: RETIRED_NOTICE_VERSION,
    packages,
  }
}

export const retiredArguments = (args: ReadonlyArray<string>, publisher: boolean) => {
  let root = resolve(import.meta.dir, "..")
  let selected = false
  let live = false
  let ci = false
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === "--root" && !selected && args[index + 1] && !args[index + 1]!.startsWith("--")) {
      root = resolve(args[++index]!)
      selected = true
    } else if (publisher && arg === "--publish" && !live) {
      live = true
    } else if (publisher && arg === "--ci" && !ci) {
      ci = true
    } else {
      throw new Error("Usage: retired packages [--root <source-checkout>] [--ci --publish]")
    }
  }
  return { root, live, ci }
}

if (import.meta.main) {
  try {
    const { root } = retiredArguments(process.argv.slice(2), false)
    console.log(JSON.stringify(await packRetiredPackages(root), null, 2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Retired package packing failed")
    process.exit(1)
  }
}
