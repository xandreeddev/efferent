#!/usr/bin/env bun
/** Dry-run packing by default; live CI publication uploads the one-time 0.23.0 deprecation notice idempotently. */
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { Result, Schema } from "effect"
import { landingCommand, landingSource, landingVersion } from "./npm-landing.js"
import type { LandingCommand } from "./npm-landing.js"
import { ciAuthentication, confirmSchedule, registry } from "./publish-plan.js"
import {
  decodeRetiredJson,
  packRetiredPackages,
  RETIRED_NOTICE_VERSION,
  retiredArguments,
} from "./retired-packages.js"
import type { RetiredPack } from "./retired-packages.js"

const Metadata = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  deprecated: Schema.optionalKey(Schema.String),
  gitHead: Schema.optionalKey(Schema.String),
  dist: Schema.optionalKey(Schema.Struct({ integrity: Schema.optionalKey(Schema.String) })),
})
type Metadata = typeof Metadata.Type

export interface RetiredPublishOptions {
  readonly root: string
  readonly live: boolean
  readonly ci: boolean
}

export interface RetiredPublishDependencies {
  readonly run?: LandingCommand
  readonly env?: NodeJS.ProcessEnv
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>
  readonly sleep?: (milliseconds: number) => Promise<unknown>
  readonly confirmation?: { readonly attempts: number; readonly intervalMs: number }
}

export interface RetiredPackageOutcome {
  readonly name: string
  readonly version: string
  readonly published: boolean
  readonly skipped: boolean
}

const exactRetiredUpload = (metadata: Metadata, pack: RetiredPack) =>
  metadata.name === pack.name &&
  metadata.version === pack.version &&
  metadata.gitHead === pack.sha &&
  metadata.dist?.integrity === pack.integrity

const newerVersion = (left: string, right: string) =>
  left
    .split(".")
    .map(Number)
    .some(
      (part, index, parts) =>
        part > Number(right.split(".")[index]) &&
        parts.slice(0, index).every((before, at) => before === Number(right.split(".")[at])),
    )

export const publishRetiredPackages = async (
  options: RetiredPublishOptions,
  dependencies: RetiredPublishDependencies = {},
) => {
  const env = dependencies.env ?? process.env
  const run = dependencies.run ?? landingCommand
  const fetcher = dependencies.fetch ?? globalThis.fetch
  const sleep = dependencies.sleep ?? Bun.sleep
  const schedule = dependencies.confirmation ?? {
    attempts: confirmSchedule.attempts,
    intervalMs: confirmSchedule.intervalMillis,
  }

  if (options.live && !options.ci) {
    throw new Error("Live retired-package deprecation publication requires --ci --publish; local live publication is refused")
  }

  let authKind: "oidc" | "token" = "oidc"
  if (options.live) {
    const authentication = ciAuthentication(env)
    if (Result.isFailure(authentication)) throw new Error(authentication.failure)
    authKind = authentication.success
    if (authKind === "token") {
      const whoami = await run(["npm", "whoami", "--registry", registry], options.root, env)
      if (whoami.code !== 0 || whoami.stdout.trim() !== "xandreed") {
        throw new Error("The npm retired-package token must belong to xandreed")
      }
    }
  }

  const batch = await packRetiredPackages(options.root, run, env)
  if (!options.live) {
    return {
      ...batch,
      outcomes: batch.packages.map(
        (pkg): RetiredPackageOutcome => ({
          name: pkg.name,
          version: pkg.version,
          published: false,
          skipped: false,
        }),
      ),
    }
  }

  const metadataAt = async (name: string, version: string): Promise<Metadata | undefined> => {
    const response = await fetcher(`${registry}/${name.replace("/", "%2f")}/${version}?cb=${Date.now()}`, {
      headers: { "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(5000),
    })
    if (response.status === 404) return undefined
    if (response.status !== 200) {
      throw new Error(`The npm registry answered ${response.status} for ${name}@${version}`)
    }
    return decodeRetiredJson(Metadata, await response.text())
  }

  const core = await metadataAt("@xandreed/core", batch.version)
  if (!core || core.name !== "@xandreed/core" || core.version !== batch.version || core.gitHead !== batch.sha) {
    throw new Error("The published framework core must match the verified release version and exact source commit")
  }

  const current = await landingSource(options.root, run, env)
  if (current.sha !== batch.sha || current.version !== batch.version) {
    throw new Error("The release source changed after packing retired notices")
  }

  const outcomes: Array<RetiredPackageOutcome> = []
  for (const pack of batch.packages) {
    const existing = await metadataAt(pack.name, RETIRED_NOTICE_VERSION)
    if (existing) {
      if (existing.name !== pack.name || existing.version !== RETIRED_NOTICE_VERSION) {
        throw new Error(`The existing registry metadata for ${pack.name}@${RETIRED_NOTICE_VERSION} is invalid`)
      }
      // Once 0.23.0 is published on npm, future framework releases (0.31.0+) skip idempotently;
      // within the same source SHA, also verify exact tarball integrity.
      if (existing.gitHead === pack.sha && existing.dist?.integrity !== pack.integrity) {
        throw new Error(`The existing ${pack.name}@${RETIRED_NOTICE_VERSION} has different tarball integrity for the same commit`)
      }
      outcomes.push({ name: pack.name, version: pack.version, published: false, skipped: true })
      continue
    }

    const latest = await metadataAt(pack.name, "latest")
    if (
      latest &&
      (latest.name !== pack.name ||
        !landingVersion(latest.version) ||
        newerVersion(latest.version, RETIRED_NOTICE_VERSION))
    ) {
      throw new Error(`Refusing to move ${pack.name} latest backwards from ${latest.version}`)
    }

    const integrity = `sha512-${createHash("sha512").update(await readFile(pack.tarball)).digest("base64")}`
    if (integrity !== pack.integrity) {
      throw new Error(`The retired tarball for ${pack.name} changed after validation`)
    }

    const uploaded = await run(
      [
        "npm",
        "publish",
        pack.tarball,
        "--provenance",
        "--access",
        "public",
        "--tag",
        "latest",
        "--registry",
        registry,
        "--ignore-scripts",
      ],
      batch.root,
      env,
    )
    if (uploaded.code !== 0) {
      console.error(
        `npm publish failed for ${pack.name} (exit ${uploaded.code}); checking whether the upload reached npm.\n${(
          uploaded.stderr.trim() || uploaded.stdout.trim()
        ).slice(0, 8000)}`,
      )
    }

    const deadline = Date.now() + confirmSchedule.attempts * confirmSchedule.intervalMillis
    let last =
      uploaded.code === 0
        ? `The uploaded ${pack.name}@${pack.version} is not visible`
        : `npm publish failed for ${pack.name} and its upload could not be confirmed`
    let confirmed = false

    for (let attempt = 0; attempt < schedule.attempts && Date.now() < deadline; attempt++) {
      if (attempt > 0) await sleep(Math.min(schedule.intervalMs, Math.max(0, deadline - Date.now())))
      try {
        const found = await metadataAt(pack.name, pack.version)
        if (found) {
          if (!exactRetiredUpload(found, pack)) {
            throw new Error(`The confirmed ${pack.name}@${pack.version} has different provenance or tarball integrity`)
          }
          confirmed = true
          break
        }
      } catch (error) {
        if (error instanceof Error && error.message.includes("different provenance")) throw error
        last = error instanceof Error ? error.message : "The registry confirmation failed"
      }
    }

    if (!confirmed) {
      throw new Error(`${last}; no exact retired-package publication was confirmed for ${pack.name}`)
    }

    if (authKind === "token") {
      const deprecated = await run(
        ["npm", "deprecate", `${pack.name}@<=${RETIRED_NOTICE_VERSION}`, pack.deprecated, "--registry", registry],
        batch.root,
        env,
      )
      if (deprecated.code !== 0) {
        console.error(`npm deprecate returned ${deprecated.code} for ${pack.name}: ${deprecated.stderr.trim()}`)
      }
    }

    outcomes.push({ name: pack.name, version: pack.version, published: true, skipped: false })
  }

  return {
    ...batch,
    outcomes,
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await publishRetiredPackages(retiredArguments(process.argv.slice(2), true)), null, 2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Retired-package deprecation publication failed")
    process.exit(1)
  }
}
