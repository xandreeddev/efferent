import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Order, Schema } from "effect"
import { landingCommand } from "./npm-landing.js"
import type { LandingCommand } from "./npm-landing.js"
import { publishRetiredPackages } from "./publish-retired-packages.js"
import {
  decodeRetiredJson,
  packRetiredPackages,
  RETIRED_MIGRATION_URL,
  RETIRED_NOTICE_VERSION,
  RETIRED_PACKAGES,
  retiredArguments,
  retiredDeprecationNotice,
  retiredEntryJs,
  retiredExpectedTarballFilename,
  retiredManifest,
  retiredReadme,
} from "./retired-packages.js"

const sha = "9b898c1bb0740d8ba71cd8429cc5b408c46755cb"
const workflowSha = "15d6dc518d5aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const version = "0.30.0"
const ci = {
  ...process.env,
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: "xandreeddev/efferent",
  GITHUB_SHA: workflowSha,
  NODE_AUTH_TOKEN: "",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.invalid/request",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-oidc",
}

const fixture = async (use: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "efferent-retired-"))
  try {
    await mkdir(join(root, "packages/core"), { recursive: true })
    await writeFile(join(root, "packages/core/package.json"), JSON.stringify({ name: "@xandreed/core", version }))
    await writeFile(join(root, "README.md"), "# Efferent\n")
    await writeFile(join(root, "LICENSE"), "MIT fixture license\n")
    await use(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const reply = (stdout = "", code = 0, stderr = "") => ({ code, stdout, stderr })
const git: LandingCommand = async (command) => (command[1] === "rev-parse" ? reply(sha) : reply(""))

test("RETIRED_PACKAGES inventories all 18 retired pre-0.23.0 npm packages with deprecated manifest fields and runtime notice", () => {
  expect(RETIRED_PACKAGES.length).toBe(18)
  const names = RETIRED_PACKAGES.map((p) => p.name)
  expect(new Set(names).size).toBe(18)
  expect(names).toContain("@xandreed/runtime")
  expect(names).toContain("@xandreed/process-host")
  expect(names).toContain("@xandreed/plugin-agent-loop")
  expect(names).toContain("@xandreed/plugin-telemetry")

  const first = RETIRED_PACKAGES[0]!
  const manifest = retiredManifest(first, { root: "unused", sha, version })
  expect(manifest.name).toBe("@xandreed/runtime")
  expect(manifest.version).toBe("0.23.0")
  expect(manifest.deprecated).toBe(retiredDeprecationNotice(first))
  expect(manifest.deprecated).toContain(RETIRED_MIGRATION_URL)
  expect(manifest.description.startsWith("DEPRECATED")).toBe(true)
  expect(manifest.gitHead).toBe(sha)
  expect(["dependencies", "peerDependencies", "bin", "scripts"].some((k) => Object.hasOwn(manifest, k))).toBe(false)

  const readme = retiredReadme(first, { root: "unused", sha, version })
  expect(readme).toContain("Deprecated — retired in 0.23.0")
  expect(readme).toContain("npm install effect @xandreed/core @xandreed/sdk")
  expect(retiredEntryJs(first)).toContain("throw new Error(")
})

test("actual npm pack produces deterministic 0.23.0 deprecation archives for all 18 retired packages", () =>
  fixture(async (root) => {
    await writeFile(join(root, "user.npmrc"), "")
    await writeFile(join(root, "global.npmrc"), "")
    const run: LandingCommand = (command, cwd, env) =>
      command[0] === "git"
        ? git(command, cwd, env)
        : landingCommand(command, cwd, {
          ...Object.fromEntries(Object.entries(env).filter(([key]) => !/^npm_config_/i.test(key))),
          NPM_CONFIG_USERCONFIG: join(root, "user.npmrc"),
          NPM_CONFIG_GLOBALCONFIG: join(root, "global.npmrc"),
          NPM_CONFIG_OFFLINE: "true",
          NPM_CONFIG_CACHE: join(root, ".artifacts/npm-cache"),
        })
    const batch = await packRetiredPackages(root, run)
    expect(batch.noticeVersion).toBe("0.23.0")
    expect(batch.packages.length).toBe(18)
    const sample = batch.packages[0]!
    expect((await readdir(sample.directory)).sort(Order.String)).toEqual([
      "LICENSE",
      "README.md",
      "index.d.ts",
      "index.js",
      "package.json",
    ])
    const parsedManifest = decodeRetiredJson(
      Schema.Struct({ version: Schema.String, deprecated: Schema.String, gitHead: Schema.String }),
      await readFile(join(sample.directory, "package.json"), "utf8"),
    )
    expect(parsedManifest).toEqual({
      version: "0.23.0",
      deprecated: sample.deprecated,
      gitHead: sha,
    })
  }), 30000)

interface Scenario {
  readonly existingPackages?: "none" | "all-published-earlier" | "wrong-integrity-same-sha"
  readonly latestVersion?: string
  readonly coreSha?: string
  readonly token?: string
  readonly account?: string
}

const makeScenario = (root: string, options: Scenario = {}) => {
  const calls: Array<{ command: ReadonlyArray<string>; env: NodeJS.ProcessEnv }> = []
  const bytes = Buffer.from("deterministic mocked retired notice tarball")
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`
  const uploaded = new Set<string>()

  const run: LandingCommand = async (command, _cwd, env) => {
    calls.push({ command, env })
    if (command[0] === "git") return command[1] === "rev-parse" ? reply(sha) : reply("")
    if (command[1] === "whoami") return reply(options.account ?? "xandreed")
    if (command[1] === "pack") {
      const dir = command[2]!
      const pkgJson = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as { name: string }
      const filename = retiredExpectedTarballFilename(pkgJson.name)
      await writeFile(join(root, ".artifacts/npm-retired-pack", filename), bytes)
      return reply(
        JSON.stringify([
          {
            name: pkgJson.name,
            version: RETIRED_NOTICE_VERSION,
            filename,
            integrity,
            files: ["LICENSE", "README.md", "index.d.ts", "index.js", "package.json"].map((path) => ({ path })),
          },
        ]),
      )
    }
    if (command[1] === "publish") {
      if (env.GITHUB_SHA !== workflowSha) {
        return reply("", 1, "npm E422: gitCommit does not match signed SourceRepositoryDigest")
      }
      const tarball = command[2]!
      const matched = RETIRED_PACKAGES.find((p) => tarball.endsWith(retiredExpectedTarballFilename(p.name)))
      if (matched) uploaded.add(matched.name)
      return reply("")
    }
    if (command[1] === "deprecate") {
      return reply("")
    }
    throw new Error(`Unexpected fixture command: ${command.join(" ")}`)
  }

  const fetcher = async (url: string) => {
    if (url.includes("%2fcore/")) {
      return Response.json({ name: "@xandreed/core", version, gitHead: options.coreSha ?? sha })
    }
    const matched = RETIRED_PACKAGES.find((p) => url.includes(p.name.replace("/", "%2f") + "/"))
    if (!matched) return new Response("", { status: 404 })
    if (url.includes("/latest?")) {
      return Response.json({ name: matched.name, version: options.latestVersion ?? "0.22.0" })
    }
    if (uploaded.has(matched.name)) {
      return Response.json({
        name: matched.name,
        version: RETIRED_NOTICE_VERSION,
        deprecated: retiredDeprecationNotice(matched),
        gitHead: sha,
        dist: { integrity },
      })
    }
    if (options.existingPackages === "all-published-earlier") {
      return Response.json({
        name: matched.name,
        version: RETIRED_NOTICE_VERSION,
        deprecated: retiredDeprecationNotice(matched),
        gitHead: "0000000000000000000000000000000000000001",
        dist: { integrity: "sha512-earlier-release" },
      })
    }
    if (options.existingPackages === "wrong-integrity-same-sha") {
      return Response.json({
        name: matched.name,
        version: RETIRED_NOTICE_VERSION,
        gitHead: sha,
        dist: { integrity: "sha512-tampered" },
      })
    }
    return new Response("", { status: 404 })
  }

  const env = { ...ci, ...(options.token === undefined ? {} : { NODE_AUTH_TOKEN: options.token }) }
  return { calls, run, env, fetch: fetcher, sleep: async () => {}, confirmation: { attempts: 2, intervalMs: 0 } }
}

test("dry-run packs all 18 packages without touching the registry or uploading", () =>
  fixture(async (root) => {
    const setup = makeScenario(root)
    const out = await publishRetiredPackages(
      { root, live: false, ci: false },
      {
        ...setup,
        fetch: async () => {
          throw new Error("dry-run must not query npm")
        },
      },
    )
    expect(out.outcomes.length).toBe(18)
    expect(out.outcomes.every((o) => !o.published && !o.skipped)).toBe(true)
    expect(setup.calls.some(({ command }) => command[1] === "publish")).toBe(false)
  }))

test("live CI run publishes all 18 0.23.0 deprecation notices with provenance when 0.23.0 is absent", () =>
  fixture(async (root) => {
    const setup = makeScenario(root)
    const out = await publishRetiredPackages({ root, live: true, ci: true }, setup)
    expect(out.outcomes.length).toBe(18)
    expect(out.outcomes.every((o) => o.published && !o.skipped)).toBe(true)
    const publishes = setup.calls.filter(({ command }) => command[1] === "publish")
    expect(publishes.length).toBe(18)
    expect(publishes[0]?.env.GITHUB_SHA).toBe(workflowSha)
  }))

test("subsequent framework releases skip all 18 packages idempotently once 0.23.0 exists on npm", () =>
  fixture(async (root) => {
    const setup = makeScenario(root, { existingPackages: "all-published-earlier" })
    const out = await publishRetiredPackages({ root, live: true, ci: true }, setup)
    expect(out.outcomes.length).toBe(18)
    expect(out.outcomes.every((o) => !o.published && o.skipped)).toBe(true)
    expect(setup.calls.some(({ command }) => command[1] === "publish")).toBe(false)
  }))

test("live publication refuses local execution, mismatched core SHA, backwards latest tags, and tampered same-SHA integrity", () =>
  fixture(async (root) => {
    await expect(publishRetiredPackages({ root, live: true, ci: false }, makeScenario(root))).rejects.toThrow(
      "local live publication",
    )
    await expect(
      publishRetiredPackages({ root, live: true, ci: true }, makeScenario(root, { coreSha: workflowSha })),
    ).rejects.toThrow("published framework core")
    await expect(
      publishRetiredPackages({ root, live: true, ci: true }, makeScenario(root, { latestVersion: "0.24.0" })),
    ).rejects.toThrow("backwards")
    await expect(
      publishRetiredPackages(
        { root, live: true, ci: true },
        makeScenario(root, { existingPackages: "wrong-integrity-same-sha" }),
      ),
    ).rejects.toThrow("different tarball integrity")
  }))

test("retiredArguments parses --root, --ci, and --publish strictly", () => {
  expect(retiredArguments(["--root", "/tmp/source", "--ci", "--publish"], true)).toEqual({
    root: "/tmp/source",
    live: true,
    ci: true,
  })
  expect(() => retiredArguments(["--publish"], false)).toThrow()
  expect(() => retiredArguments(["--ci", "--ci"], true)).toThrow()
})
