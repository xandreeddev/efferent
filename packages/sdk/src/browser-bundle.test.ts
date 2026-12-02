import { expect, test } from "bun:test"
import { builtinModules } from "node:module"
import { Array as Arr, Order } from "effect"

/*
 * The kernel runs in a browser without shims. The bundler is asked to build
 * its entry for a browser, and every module specifier it resolves on the
 * way is recorded: none may name a runtime module, whether it is written
 * `node:fs`, `bun:sqlite` or bare (`fs`, `path`). The bundle's text is not
 * searched, since a bundler rewrites what it cannot resolve. The AI library
 * arrives through its barrel, so this covers what that pulls in.
 */

const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]))
/** Whether a specifier names a module only a runtime has. */
const isRuntimeModule = (specifier: string) =>
  specifier.startsWith("node:") || specifier.startsWith("bun:") || specifier === "bun" || builtins.has(specifier) || builtins.has(specifier.split("/")[0] ?? specifier)

/**
 * Build an entry for a browser in a clean Bun subprocess (Bun 1.3.0's in-process `Bun.build` inside `bun test` fails
 * reading `.ts`/`.js` files under test-runner hooks); what failed, how much came out, the runtime modules its graph
 * asked for, with who asked, and the modules of the Node entry (`./node`, ADR 0024) it reached.
 */
const bundle = async (entry: string): Promise<{
  readonly built: boolean
  readonly size: number
  readonly asked: ReadonlyArray<string>
  readonly reached: ReadonlyArray<string>
}> => {
  const script = `
    import { builtinModules } from "node:module"
    const builtins = new Set(builtinModules.flatMap((name) => [name, "node:" + name]))
    const isRuntimeModule = (specifier) =>
      specifier.startsWith("node:") || specifier.startsWith("bun:") || specifier === "bun" || builtins.has(specifier) || builtins.has(specifier.split("/")[0] ?? specifier)
    const NODE_ENTRY = "/src/node/"
    const asked = []
    const reached = []
    const built = await Bun.build({
      entrypoints: [${JSON.stringify(entry)}],
      target: "browser",
      format: "esm",
      throw: false,
      plugins: [{
        name: "record-specifiers",
        setup: (build) => {
          build.onResolve({ filter: /.*/ }, (args) => {
            if (isRuntimeModule(args.path)) asked.push(args.path + " <- " + args.importer.split("/").slice(-3).join("/"))
            const importer = String(args.importer ?? "")
            if (importer.includes(NODE_ENTRY)) reached.push(importer.slice(importer.indexOf(NODE_ENTRY) + NODE_ENTRY.length))
            return undefined
          })
        },
      }],
    })
    const sizes = await Promise.all(built.outputs.map((output) => output.text().then((text) => text.length)))
    console.log(JSON.stringify({ built: built.success, size: sizes.reduce((sum, size) => sum + size, 0), asked, reached }))
  `
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" })
  const text = await new Response(child.stdout).text()
  expect(await child.exited).toBe(0)
  const parsed = JSON.parse(text) as { built: boolean; size: number; asked: Array<string>; reached: Array<string> }
  return {
    built: parsed.built,
    size: parsed.size,
    asked: Arr.sort(Arr.dedupe(parsed.asked), Order.String),
    reached: Arr.sort(Arr.dedupe(parsed.reached), Order.String),
  }
}

/** The browser entry's bundle, built once and read by both checks of it. */
const browserEntry = bundle(`${import.meta.dir}/index.ts`)

test("a browser bundle of @xandreed/sdk resolves no runtime module: none by a node: or bun: name, none by a bare builtin name", async () => {
  const kernel = await browserEntry
  expect(kernel.asked).toEqual([])
  expect(kernel.built).toBe(true)
  expect(kernel.size).toBeGreaterThan(1000)
}, 60_000)

test("the same check catches an entry that imports one: the kernel's entry beside node:path", async () => {
  const control = await bundle(`${import.meta.dir}/../fixtures/kernel-node-import.ts`)
  expect(control.asked).toEqual(["node:path <- sdk/fixtures/kernel-node-import.ts"])
}, 60_000)

test("a browser bundle of @xandreed/sdk reaches no module of the Node entry", async () => {
  const kernel = await browserEntry
  expect(kernel.reached).toEqual([])
  expect(kernel.built).toBe(true)
}, 60_000)

test("the same check catches an entry that imports the Node entry: the kernel's entry beside it", async () => {
  const control = await bundle(`${import.meta.dir}/../fixtures/kernel-node-entry-import.ts`)
  expect(control.reached).toContain("index.ts")
  expect(control.reached).toContain("journal-directory/directory-journal.adapter.ts")
}, 60_000)

test("a runtime module is told by any of its names", () => {
  expect(["node:fs", "fs", "fs/promises", "node:fs/promises", "path", "bun:sqlite", "bun", "child_process"].map(isRuntimeModule)).toEqual([true, true, true, true, true, true, true, true])
  expect(["effect", "effect/ai", "./index.js", "@xandreed/core", "pathways-of-ours", "buffers-of-ours"].map(isRuntimeModule)).toEqual([false, false, false, false, false, false])
})
