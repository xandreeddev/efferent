import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer, request } from "node:http"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Context, Effect, Layer, Option, Redacted, Schema, Stream } from "effect"
import { LanguageModel, Prompt, Tool, Toolkit } from "effect/ai"
import { SqlClient } from "effect/sql"
import { PgClient } from "@effect/sql-pg"
import { assistantMessage, Core, inspectionOf, isSessionBusy, JournalStorage, journalStorageConformance, kernel, ModelSpend, modelSpendMemory, scopedModelSpend, sessionRefusalReasonOf, Sessions, sessionsConformance, userMessage, withSpendCap } from "@xandreed/core"
import { afterOf, agent, AgentEngine, agentEngineConformance, appendUserMedia, composeSystemPrompt, Curator, curatorConformance, defineAgent, definePromptPart, defineTool, Feed, FeedEvent, feed, feedConformance, inMemoryStepCheckpoints, inspectAgent, inspectPlan, isSpendRefusal as sdkIsSpendRefusal, kernelEngine, modelCurator, planTurn, planWithBudget, promiseForeignStepBackend, promiseStepEngine, promptParts, reactLoop, resetSourcesOf, runPlan, serveSse, simulateAgent, StepBackend, stepBackendConformance, StepCheckpointStore, stepCheckpointStoreConformance, withMedia } from "@xandreed/sdk"
import { sseNodePeer } from "@xandreed/sdk/node"
import { aroundTools, callTool, childrenPageOf, COST_ATTRIBUTE, COST_BASIS_ATTRIBUTE, Embedder, embedderConformance, Files, inMemoryMedia, MediaStore, mediaStoreConformance, filesConformance, filesSearch, flatMemory, flatMemoryWith, Inbox, inbox, inMemoryFiles, inMemoryVectors, inProcessJournal, knowledgeSession, Memory, memoryConformance, modelAnswer, ownedKnowledgeSession, OwnerId, recallKnowledgeByMeaning, recallOwnedKnowledgeByMeaning, recordedEmbedder, recoverTurns, scriptedModel, Search, searchConformance, sessions, Shell, shellConformance, VectorStore, vectorStoreConformance, webStorageJournal, Summarizer, summaryMemory } from "@xandreed/sdk"
import { erasableInProcessJournal, inMemoryPassages, inMemoryVectorSpaces, JournalErasure, journalErasureConformance, PassageStore, passageStoreConformance, SessionIndex, sessionIndexConformance, VectorSpaces, vectorSpacesConformance } from "@xandreed/sdk"
import { anthropicModel, directoryJournal, directoryMedia, diskFiles, erasableDirectoryJournal, erasablePostgresJournal, erasableSqliteJournal, flushTelemetry, isSpendRefusal, OpenAiCompatibleRequest, openAiCompatibleEmbedder, openAiCompatibleModel, otlpTelemetry, postgresJournal, postgresJournalErasure, postgresPassages, postgresSessionIndex, postgresVectors, processShell, sqliteJournal } from "@xandreed/sdk/node"

const system = "You are a kit."
const budgetTokens = 200
/** Long tool results sent as pointers, for the flat memory that points. */
const pointers = { overTokens: 60, previewTokens: 10 }
/** A summarizer that answers in a few words, for the summary memory's kit. */
const shortSummaries = Layer.succeed(Summarizer, Summarizer.of({ summarize: ({ messages }) => Effect.succeed(`${messages.length} messages about long things`) }))
const onCore = (core) => Layer.succeed(Core, core)
/** Build a plugin's layer over the services given and take the contract it provides. */
const built = (key, layer, over) =>
  Effect.map(Effect.orDie(Layer.build(Layer.provide(layer, over))), (services) => Context.get(services, key))

/** What a browser's `localStorage` is to the web storage journal: strings by key. */
const memoryStore = () => {
  const values = new Map()
  return {
    get length() { return values.size },
    key: (index) => Array.from(values.keys())[index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value) },
    removeItem: (key) => { values.delete(key) },
  }
}
const webOver = (store) => built(JournalStorage, webStorageJournal(store, { prefix: "consumer:" }), Layer.empty)
/** The session plugin over a store as the kit's `around` gives it back, and that store: what the sessions kit asks for. */
const sessionsOver = (core, around, store, options) => Effect.flatMap(built(JournalStorage, store, Layer.empty), (storage) =>
  Effect.map(built(Sessions, sessions(options), Layer.merge(onCore(core), Layer.succeed(JournalStorage, around(storage)))), (all) => ({ sessions: all, storage })))
/** A store that can erase, as the erasure kit asks for it: its storage and its erasure, of one build. */
const erasureOver = (store) => Effect.map(Effect.orDie(Layer.build(store)), (services) => ({ storage: Context.get(services, JournalStorage), erasure: Context.get(services, JournalErasure) }))
const indexOver = (store) => Effect.map(Effect.orDie(Layer.build(store)), (services) => ({ storage: Context.get(services, JournalStorage), index: Context.get(services, SessionIndex) }))

/** Where the durable journals of this run are kept: one folder, removed when the process exits. */
const scratch = mkdtempSync(join(tmpdir(), "kernel-consumer-"))
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }))
let made = 0
/** A path under the scratch folder no store has used. */
const fresh = (file) => join(scratch, `store-${++made}`, file)
/** The two durable journals of the Node entry, each over a path: a directory of files, and a SQLite file (`bun:sqlite` on Bun, `node:sqlite` on Node). */
const durable = {
  directory: { file: "journal", layer: (path) => directoryJournal({ directory: path }) },
  sqlite: { file: "journal.db", layer: (path) => sqliteJournal({ path }) },
}
const durableOver = (kind, path) => built(JournalStorage, durable[kind].layer(path), Layer.empty)
/** The storage kit's subject over a durable journal: a fresh path per check, and two handles of this process on one path. */
const durableSubject = (kind) => ({
  open: Effect.suspend(() => durableOver(kind, fresh(durable[kind].file))),
  pair: Effect.suspend(() => { const path = fresh(durable[kind].file); return Effect.all([durableOver(kind, path), durableOver(kind, path)], { concurrency: 1 }) }),
})

/**
 * The Postgres journal (ADR 0038) over the database `EFFERENT_TEST_POSTGRES_URL` names (CI's service; without it,
 * none of this runs): a schema of this process's per check, each on a pool of its own, dropped once the kits ran.
 */
const postgresUrl = process.env.EFFERENT_TEST_POSTGRES_URL ?? ""
const postgresSchemas = []
const freshSchema = () => { const schema = `efferent_consumer_${process.pid}_${postgresSchemas.length + 1}`; postgresSchemas.push(schema); return schema }
const pgClient = () => PgClient.layer({ url: Redacted.make(postgresUrl), maxConnections: 2 })
const postgresOver = (schema) => built(JournalStorage, postgresJournal({ schema }), pgClient())
const postgresKits = postgresUrl === "" ? {} : {
  postgresStorage: journalStorageConformance({
    open: Effect.suspend(() => postgresOver(freshSchema())),
    pair: Effect.suspend(() => { const schema = freshSchema(); return Effect.all([postgresOver(schema), postgresOver(schema)], { concurrency: 1 }) }),
  }),
  sessionsOverPostgres: sessionsConformance({ admits: true, claims: true, open: (core, around, options) => sessionsOver(core, around, Layer.provide(postgresJournal({ schema: freshSchema() }), pgClient()), options) }),
  // Erasure, vectors and passages in Postgres (ADRs 0046 and 0047), pgvector's extension the database's.
  postgresErasure: journalErasureConformance({ open: Effect.suspend(() => { const schema = freshSchema(); return erasureOver(Layer.provide(postgresJournalErasure({ schema }).pipe(Layer.provideMerge(postgresJournal({ schema }))), pgClient())) }) }),
  postgresSessionIndex: sessionIndexConformance({ open: Effect.suspend(() => { const schema = freshSchema(); return indexOver(Layer.provide(postgresSessionIndex({ schema }).pipe(Layer.provideMerge(postgresJournal({ schema }))), pgClient())) }) }),
  erasablePostgres: journalErasureConformance({ open: Effect.suspend(() => erasureOver(Layer.provide(erasablePostgresJournal({ schema: freshSchema() }), pgClient()))) }),
  postgresVectors: vectorStoreConformance({ open: Effect.suspend(() => built(VectorStore, postgresVectors({ schema: freshSchema() }), pgClient())) }),
  postgresVectorSpaces: vectorSpacesConformance({ open: Effect.suspend(() => built(VectorSpaces, postgresVectors({ schema: freshSchema() }), pgClient())) }),
  postgresPassages: passageStoreConformance({ open: Effect.suspend(() => built(PassageStore, postgresPassages({ schema: freshSchema() }), pgClient())) }),
}

/** A fresh folder under the scratch folder, by its real path (what `pwd -P` prints). */
const folder = () => { const path = fresh("workspace"); mkdirSync(path, { recursive: true }); return realpathSync(path) }
/** The workspace's ports of the Node entry (ADR 0028): a folder of the disk, the search over it, and a shell. */
const shellEnv = { KIT_GIVEN: "given value", PATH: "/usr/bin:/bin" }
const shellFolder = folder()
const workspaceKits = {
  diskFiles: filesConformance({ open: Effect.suspend(() => built(Files, diskFiles({ root: folder() }), Layer.empty)) }),
  diskSearch: searchConformance({
    open: (files) => Effect.suspend(() => {
      const root = folder()
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), text)
      }
      return built(Search, filesSearch(), diskFiles({ root }))
    }),
  }),
  processShell: shellConformance({ open: built(Shell, processShell({ cwd: shellFolder, env: shellEnv, outputBytes: 1000 }), Layer.empty), folder: shellFolder, env: shellEnv, outputBytes: 1000 }),
}

/** The stock feed over the stock journal, sessions and kernel, polling quickly. */
const feedStack = () => feed({ pollMs: 10, maxPollMs: 40, heartbeatMs: 120 }).pipe(
  Layer.provideMerge(sessions()),
  Layer.provideMerge(inProcessJournal()),
  Layer.provideMerge(kernel()),
)

const kits = {
  storage: journalStorageConformance({ open: built(JournalStorage, inProcessJournal(), Layer.empty) }),
  // A store that outlives its handle is also asked what a second handle on the same storage reads.
  webStorage: journalStorageConformance({
    open: Effect.suspend(() => webOver(memoryStore())),
    pair: Effect.suspend(() => { const store = memoryStore(); return Effect.all([webOver(store), webOver(store)], { concurrency: 1 }) }),
  }),
  sessions: sessionsConformance({ admits: true, claims: true, open: (core, around, options) => sessionsOver(core, around, inProcessJournal(), options) }),
  sessionsOverWebStorage: sessionsConformance({ admits: true, claims: true, open: (core, around, options) => sessionsOver(core, around, webStorageJournal(memoryStore(), { prefix: "consumer:" }), options) }),
  memory: memoryConformance({ name: "summary", budgetTokens, open: (core) => built(Memory, Layer.provide(summaryMemory({ budgetTokens }), shortSummaries), onCore(core)) }),
  flatMemory: memoryConformance({ name: "flat", open: (core) => built(Memory, flatMemory, onCore(core)) }),
  pointingMemory: memoryConformance({ name: "flat", pointers, open: (core) => built(Memory, flatMemoryWith({ pointers }), onCore(core)) }),
  files: filesConformance({ open: built(Files, inMemoryFiles(), Layer.empty) }),
  embedder: embedderConformance({
    texts: ["a cat", "a stock price", "a lemon cake"],
    open: built(Embedder, recordedEmbedder({
      model: "consumer",
      vectors: { query: { "a cat": [1, 0, 0], "a stock price": [0, 1, 0], "a lemon cake": [0, 0, 1] }, passage: { "a cat": [1, 0, 0.5], "a stock price": [0, 1, 0.5], "a lemon cake": [0, 0.5, 1] } },
    }), Layer.empty),
  }),
  vectors: vectorStoreConformance({ open: built(VectorStore, inMemoryVectors(), Layer.empty) }),
  // Spaces of vectors, passages and erasure (ADRs 0046 and 0047), in memory.
  vectorSpaces: vectorSpacesConformance({ open: built(VectorSpaces, inMemoryVectorSpaces(), Layer.empty) }),
  passages: passageStoreConformance({ open: built(PassageStore, inMemoryPassages(), Layer.empty) }),
  erasure: journalErasureConformance({ open: erasureOver(erasableInProcessJournal()) }),
  sessionIndex: sessionIndexConformance({ open: indexOver(erasableInProcessJournal()) }),
  // The media stores (ADR 0034): in memory, and a folder of the Node entry, each at a small bound.
  mediaInMemory: mediaStoreConformance({ open: built(MediaStore, inMemoryMedia({ maxBytes: 4096 }), Layer.empty) }),
  mediaDirectory: mediaStoreConformance({ open: Effect.suspend(() => built(MediaStore, directoryMedia({ directory: fresh("media"), maxBytes: 4096 }), Layer.empty)) }),
  directoryStorage: journalStorageConformance(durableSubject("directory")),
  sqliteStorage: journalStorageConformance(durableSubject("sqlite")),
  directoryErasure: journalErasureConformance({ open: Effect.suspend(() => erasureOver(erasableDirectoryJournal({ directory: fresh("erasable-dir") }))) }),
  directorySessionIndex: sessionIndexConformance({ open: Effect.suspend(() => indexOver(erasableDirectoryJournal({ directory: fresh("index-dir") }))) }),
  sqliteErasure: journalErasureConformance({ open: Effect.suspend(() => erasureOver(erasableSqliteJournal({ path: fresh("erasable.db") }))) }),
  sqliteSessionIndex: sessionIndexConformance({ open: Effect.suspend(() => indexOver(erasableSqliteJournal({ path: fresh("index.db") }))) }),
  sessionsOverDirectory: sessionsConformance({ admits: true, claims: true, open: (core, around, options) => sessionsOver(core, around, durable.directory.layer(fresh("journal")), options) }),
  sessionsOverSqlite: sessionsConformance({ admits: true, claims: true, open: (core, around, options) => sessionsOver(core, around, durable.sqlite.layer(fresh("journal.db")), options) }),
  ...postgresKits,
  ...workspaceKits,
  // A session's records for a browser (ADR 0039): the stock feed over the stock journal, sessions and kernel.
  feed: feedConformance({
    open: Effect.map(Effect.orDie(Layer.build(feedStack())), (services) => ({ feed: Context.get(services, Feed), sessions: Context.get(services, Sessions) })),
    waitMs: 2000,
  }),
}
/** Run a kit's checks one after another: how many ran, and what each failure said. */
const run = (checks) => Effect.runPromise(Effect.forEach(checks, (check) => Effect.map(Effect.result(check.run), (result) =>
  result._tag === "Failure" ? [`${check.id}: ${result.failure.message}`] : []), { concurrency: 1 }).pipe(
  Effect.map((failed) => ({ checks: checks.length, failed: failed.flat() })),
  Effect.timeout("60 seconds"),
))

const ran = {}
for (const [name, checks] of Object.entries(kits)) {
  ran[name] = await run(checks)
  assert.deepEqual(ran[name].failed, [], `the ${name} kit failed on its stock plugin`)
  assert.ok(ran[name].checks >= 5, `the ${name} kit ran ${ran[name].checks} checks`)
}
if (postgresUrl !== "") {
  await Effect.runPromise(Effect.scoped(Effect.flatMap(Layer.build(pgClient()), (services) => {
    const sql = Context.get(services, SqlClient.SqlClient)
    return Effect.forEach(postgresSchemas, (schema) => sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`, { concurrency: 1 })
  })))
}

/** A host's own turn: open it, store the message, ask memory for the context, call the model, store the answer. */
const turnOf = (conversation, message) => Effect.scoped(Effect.gen(function* () {
  const session = yield* (yield* Sessions).open(conversation)
  yield* session.append(userMessage(message))
  const history = yield* (yield* Memory).context(session)
  const model = yield* LanguageModel.LanguageModel
  const answer = yield* model.streamText({ prompt: Prompt.make([{ role: "system", content: system }, ...history]) }).pipe(
    Stream.tap((part) => (part.type === "error" ? Effect.fail(part.error) : Effect.void)),
    Stream.filter((part) => part.type === "text-delta"),
    Stream.map((part) => part.delta),
    Stream.mkString,
  )
  yield* session.append(assistantMessage(answer))
  return answer
}))

/** The stock parts over a model, composed as a host composes them. */
const agentOf = (model) => flatMemory.pipe(
  Layer.provideMerge(sessions()),
  Layer.provideMerge(inProcessJournal()),
  Layer.provideMerge(kernel()),
  Layer.provideMerge(model),
)

const turn = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const { model, calls } = yield* scriptedModel([{ _tag: "Answers", pieces: ["Hel", "lo!"] }])
  return yield* Effect.gen(function* () {
    const sessionsOf = yield* Sessions
    const session = yield* sessionsOf.create({ owner: "consumer" })
    const reply = yield* turnOf(session, "Hello")
    const journal = yield* sessionsOf.read(session)
    const inspection = yield* Effect.fromResult(inspectionOf(journal))
    const invalid = yield* Effect.flip(sessionsOf.create({ owner: "" }))
    return { reply, invalid, state: inspection.state._tag, names: inspection.events.map((event) => event.name), stored: JSON.stringify(journal.events), calls: yield* calls }
  }).pipe(Effect.provide(agentOf(model)))
})).pipe(Effect.timeout("20 seconds")))
assert.equal(turn.reply, "Hello!")
assert.equal(turn.invalid._tag, "InvalidSession")
assert.equal(turn.state, "Free")
assert.deepEqual(turn.names, [
  "core.session.turn.started",
  "conversation.user.message",
  "conversation.assistant.message",
  "core.session.turn.ended",
])
assert.ok(!turn.stored.includes(system), "the journal holds the system text")
assert.deepEqual(turn.calls, [[{ role: "system", text: system }, { role: "user", text: "Hello" }]])

const queued = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const { model } = yield* scriptedModel([{ _tag: "Answers", pieces: ["One."] }, { _tag: "Answers", pieces: ["Two."] }])
  return yield* Effect.gen(function* () {
    const session = yield* (yield* Sessions).create({ owner: "consumer" })
    const entries = yield* Effect.forEach(["First", "Second"], (message) => Effect.flatMap(Inbox, (queue) => queue.enqueue(session, message)), { concurrency: 1 })
    const replies = yield* Effect.forEach(entries, (entry) => entry.reply, { concurrency: 2 })
    return { tickets: entries.map((entry) => entry.ticket), replies }
  }).pipe(Effect.provide(inbox(turnOf).pipe(Layer.provideMerge(agentOf(model)))))
})).pipe(Effect.timeout("20 seconds")))
assert.deepEqual(queued, { tickets: [1, 2], replies: ["One.", "Two."] })

/** A host's turn with tools: Effect AI's Toolkit, offered to the model; each call run by the turn and stored with its result. */
const Add = Tool.make("add", { description: "Add two numbers.", parameters: Schema.Struct({ a: Schema.Number, b: Schema.Number }), success: Schema.Number })
const tools = Toolkit.make(Add)
const toolsLive = tools.toLayer({ add: ({ a, b }) => Effect.succeed(a + b) })
const toolTurnOf = (conversation, message) => Effect.scoped(Effect.gen(function* () {
  const session = yield* (yield* Sessions).open(conversation)
  const toolkit = yield* tools
  yield* session.append(userMessage(message))
  for (let step = 1; step <= 3; step++) {
    const history = yield* (yield* Memory).context(session)
    // The kernel's two functions for a turn's work: one reads the model's answer and stores it, the other runs a call and stores its result.
    const answer = yield* modelAnswer((yield* LanguageModel.LanguageModel).streamText({
      prompt: Prompt.make([{ role: "system", content: system }, ...history]), toolkit: tools, disableToolCallResolution: true, toolCallValidation: "deferred",
    }), session)
    if (answer.toolCalls.length === 0) return answer.text
    for (const call of answer.toolCalls) {
      yield* callTool(toolkit, call, session)
    }
  }
  return "stopped"
}))
const toolTurn = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const { model, calls } = yield* scriptedModel([
    { _tag: "Calls", pieces: [], calls: [{ name: "add", params: { a: 2, b: 3 } }] },
    { _tag: "Answers", pieces: ["It is 5."] },
  ])
  return yield* Effect.gen(function* () {
    const sessionsOf = yield* Sessions
    const session = yield* sessionsOf.create({ owner: "consumer" })
    const reply = yield* toolTurnOf(session, "What is 2 + 3?")
    const journal = yield* sessionsOf.read(session)
    return { reply, names: journal.events.map((event) => event.name), calls: yield* calls }
  }).pipe(Effect.provide(Layer.merge(agentOf(model), toolsLive)))
})).pipe(Effect.timeout("20 seconds")))
assert.equal(toolTurn.reply, "It is 5.")
assert.deepEqual(toolTurn.names, [
  "core.session.turn.started",
  "conversation.user.message",
  "conversation.assistant.message",
  "conversation.tool.result",
  "conversation.assistant.message",
  "core.session.turn.ended",
])
assert.deepEqual(toolTurn.calls[1], [
  { role: "system", text: system },
  { role: "user", text: "What is 2 + 3?" },
  { role: "assistant", text: "add({\"a\":2,\"b\":3})" },
  { role: "tool", text: "→ 5" },
])

/** A journal in a storage that outlives the stack that wrote it: the next stack lists it, closes the turn left open, and goes on. */
const kept = memoryStore()
const durableOf = () => sessions().pipe(Layer.provideMerge(webStorageJournal(kept, { prefix: "consumer:" })), Layer.provideMerge(kernel()))
const left = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const sessionsOf = yield* Sessions
  const session = yield* sessionsOf.create({ owner: "consumer" })
  yield* sessionsOf.turn(session, (open) => open.append(userMessage("Kept.")))
  // A writer that is gone: the start of a turn in the storage, and no end.
  kept.setItem(`consumer:${session}:4`, kept.getItem(`consumer:${session}:1`).replace('"seq":1', '"seq":4').replace(/"turn":1/g, '"turn":2'))
  return session
}).pipe(Effect.provide(durableOf()))).pipe(Effect.timeout("20 seconds")))
const resumed = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const sessionsOf = yield* Sessions
  const listed = yield* sessionsOf.list
  const busy = yield* Effect.flip(sessionsOf.turn(left, () => Effect.void))
  const closed = yield* sessionsOf.recover(left)
  const turn = yield* sessionsOf.turn(left, (open) => Effect.succeed(open.turn))
  const journal = yield* sessionsOf.read(left)
  return { listed: listed.map((header) => header.id), busy: busy.reason, closed: closed._tag === "Some" ? closed.value : 0, turn, outcomes: journal.events.filter((event) => event.name === "core.session.turn.ended").map((event) => event.data.outcome._tag) }
}).pipe(Effect.provide(durableOf()))).pipe(Effect.timeout("20 seconds")))
assert.deepEqual(resumed, { listed: [left], busy: "SessionBusy", closed: 2, turn: 3, outcomes: ["Completed", "Abandoned", "Completed"] })

/**
 * A process over a durable journal, run by this runtime from the packed packages: it creates a session, opens a
 * turn, stores a message and waits inside the turn; or, refused the store, says why and waits. Its first line says
 * which.
 */
const holderScript = (kind, path) => `
import { Effect, Layer } from "effect"
import { kernel, Sessions, userMessage } from "@xandreed/core"
import { sessions } from "@xandreed/sdk"
import { anthropicModel, directoryJournal, isSpendRefusal, openAiCompatibleModel, sqliteJournal } from "@xandreed/sdk/node"
const store = ${kind === "sqlite" ? "sqliteJournal({ path: " + JSON.stringify(path) + " })" : "directoryJournal({ directory: " + JSON.stringify(path) + " })"}
const say = (value) => Effect.sync(() => { process.stdout.write(JSON.stringify(value) + "\\n") })
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const all = yield* Sessions
  const session = yield* all.create({ owner: "holder" })
  yield* all.turn(session, (open) => Effect.andThen(open.append(userMessage("Are you there?")), Effect.andThen(say({ session }), Effect.never)))
}).pipe(
  Effect.provide(sessions().pipe(Layer.provideMerge(store), Layer.provideMerge(kernel()))),
  Effect.catchTag("JournalOpenFailed", (failed) => Effect.andThen(say({ refused: failed.reason }), Effect.never)),
)))
`
const spawnHolder = (kind, path) => new Promise((resolve, reject) => {
  const script = holderScript(kind, path)
  const child = spawn(process.execPath, typeof Bun === "undefined" ? ["--input-type=module", "-e", script] : ["-e", script], { cwd: process.cwd(), stdio: ["ignore", "pipe", "inherit"] })
  let out = ""
  child.stdout.on("data", (chunk) => {
    out += chunk
    if (out.includes("\n")) resolve({ child, line: JSON.parse(out.slice(0, out.indexOf("\n"))) })
  })
  child.once("exit", (code) => reject(new Error(`the holder process exited with ${code} before it said what it holds`)))
})
/** Kill a process as a crash does: no finalizer of its runs. */
const kill = (child) => new Promise((resolve) => { child.once("exit", resolve); child.kill("SIGKILL") })

/**
 * A process killed inside a turn, on each durable journal: the next process takes the store over (its holder is
 * gone), closes the turn as abandoned with `recoverTurns`, and takes a new turn; while it holds the store, a third
 * process is refused.
 */
const crashes = {}
for (const kind of Object.keys(durable)) {
  const path = fresh(durable[kind].file)
  const { child, line } = await spawnHolder(kind, path)
  assert.ok(typeof line.session === "string", `the ${kind} holder said ${JSON.stringify(line)}`)
  await kill(child)
  crashes[kind] = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { closed, unreadable } = yield* recoverTurns
    const sessionsOf = yield* Sessions
    const turn = yield* sessionsOf.turn(line.session, (open) => Effect.succeed(open.turn))
    const second = yield* Effect.promise(() => spawnHolder(kind, path))
    yield* Effect.promise(() => kill(second.child))
    const journal = yield* sessionsOf.read(line.session)
    return { closed: closed.map((one) => [one.session === line.session, one.turn]), unreadable, turn, refused: second.line.refused, outcomes: journal.events.filter((event) => event.name === "core.session.turn.ended").map((event) => event.data.outcome._tag) }
  }).pipe(Effect.provide(sessions().pipe(Layer.provideMerge(durable[kind].layer(path)), Layer.provideMerge(kernel()))))).pipe(Effect.timeout("30 seconds")))
  assert.deepEqual(crashes[kind], { closed: [[true, 1]], unreadable: [], turn: 2, refused: "Held", outcomes: ["Abandoned", "Completed"] }, `the ${kind} journal after a crash`)
}

class Notes extends Context.Service()("consumer/Notes") {}
const notes = Layer.succeed(Notes, { of: (text) => `noted: ${text}` })
const composed = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const seen = []
  const reads = Layer.effectDiscard(Effect.map(Notes, (provided) => { seen.push(provided.of("built")) }))
  yield* Layer.build(reads.pipe(Layer.provideMerge(notes)))
  return { seen }
})).pipe(Effect.timeout("20 seconds")))
assert.deepEqual(composed.seen, ["noted: built"])

/**
 * The Node entry's model providers, one streamed call each over a local HTTP server that answers as the provider's
 * stream does, each charging a ledger: settled at the usage reported, a call over the ledger's cap refused before it
 * is sent, and a call to a closed port released; and one call of the OpenAI-compatible provider answered whole, its
 * own body field sent.
 */
const sseOf = (events) => events.map((event) => `${event.type === undefined ? "" : `event: ${event.type}\n`}data: ${JSON.stringify(event)}\n\n`).join("")
const served = []
const server = createServer((request, response) => {
  let body = ""
  request.on("data", (chunk) => { body += chunk })
  request.on("end", () => {
    served.push(request.url)
    // An answer asked for whole: the chat completion as one object, with the call's own field said back.
    const asked = request.url.startsWith("/v1/chat/completions") ? JSON.parse(body) : {}
    if (request.url.startsWith("/v1/chat/completions") && asked.stream !== true) {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: `Hello, ${asked.prompt_cache_key}!` }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } }))
      return
    }
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(request.url.startsWith("/v1/chat/completions")
      ? `${sseOf([{ choices: [{ delta: { content: "Hello" } }] }, { choices: [{ delta: { content: "!" }, finish_reason: "stop" }] }, { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }])}data: [DONE]\n\n`
      : sseOf([
        { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello!" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
        { type: "message_stop" },
      ]))
  })
})
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
const base = `http://127.0.0.1:${server.address().port}`
const spendOf = (model, caps = {}) => ({ prices: { [model]: { input: 1, output: 5 } }, caps })
const callOver = (layer) => Effect.runPromise(Effect.gen(function* () {
  const result = yield* Effect.result(Stream.runCollect(LanguageModel.streamText({ prompt: "Hi" })))
  const totals = yield* (yield* ModelSpend).totals
  return result._tag === "Failure"
    ? { refused: isSpendRefusal(result.failure), totals }
    : { text: result.success.filter((part) => part.type === "text-delta").map((part) => part.delta).join(""), totals }
}).pipe(Effect.provide(Layer.provideMerge(layer, modelSpendMemory)), Effect.timeout("20 seconds")))
/** One call answered whole, with a body field of its own (`OpenAiCompatibleRequest`), charging a ledger. */
const wholeOver = (layer) => Effect.runPromise(Effect.gen(function* () {
  const response = yield* LanguageModel.generateText({ prompt: "Hi" }).pipe(Effect.provideService(OpenAiCompatibleRequest, { body: { prompt_cache_key: "kit" } }))
  return { text: response.text, totals: yield* (yield* ModelSpend).totals }
}).pipe(Effect.provide(Layer.provideMerge(layer, modelSpendMemory)), Effect.timeout("20 seconds")))
const providers = {
  openAiCompatible: await callOver(openAiCompatibleModel({ model: "m", baseUrl: `${base}/v1`, apiKey: Redacted.make("k"), maxOutputTokens: 100, spend: spendOf("m") })),
  openAiCompatibleWhole: await wholeOver(openAiCompatibleModel({ model: "m", baseUrl: `${base}/v1`, apiKey: Redacted.make("k"), maxOutputTokens: 100, spend: spendOf("m") })),
  anthropic: await callOver(anthropicModel({ model: "claude", baseUrl: base, apiKey: Redacted.make("k"), maxOutputTokens: 100, spend: spendOf("claude") })),
  overCap: await callOver(openAiCompatibleModel({ model: "m", baseUrl: `${base}/v1`, maxOutputTokens: 100, spend: spendOf("m", { total: 0.0001 }) })),
}
server.close()
// A port that was opened and closed: the connection is refused before the request leaves, and the hold is released.
const closed = createServer()
await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve))
const closedPort = closed.address().port
await new Promise((resolve) => closed.close(resolve))
providers.connectionRefused = await callOver(openAiCompatibleModel({ model: "m", baseUrl: `http://127.0.0.1:${closedPort}/v1`, maxOutputTokens: 100, spend: spendOf("m") }))
assert.deepEqual(providers, {
  openAiCompatible: { text: "Hello!", totals: { settled: (10 * 1 + 2 * 5) / 1_000_000, reserved: 0 } },
  openAiCompatibleWhole: { text: "Hello, kit!", totals: { settled: (10 * 1 + 2 * 5) / 1_000_000, reserved: 0 } },
  anthropic: { text: "Hello!", totals: { settled: (10 * 1 + 2 * 5) / 1_000_000, reserved: 0 } },
  overCap: { refused: true, totals: { settled: 0, reserved: 0 } },
  connectionRefused: { refused: false, totals: { settled: 0, reserved: 0 } },
})
assert.deepEqual(served, ["/v1/chat/completions", "/v1/chat/completions", "/v1/messages"])

/**
 * The Node entry's embedder over a local HTTP server that answers as the `/embeddings` wire does (a vector per text by
 * its index, the usage): the embedder kit, each request charging a ledger; and a call over the ledger's cap refused
 * before it is sent, its `EmbedFailed` read by `isSpendRefusal`.
 */
const LETTERS = "abcdefghijklmnopqrstuvwxyz :"
const embeddingsServed = []
const embeddingsServer = createServer((request, response) => {
  let body = ""
  request.on("data", (chunk) => { body += chunk })
  request.on("end", () => {
    const { input } = JSON.parse(body)
    embeddingsServed.push(input.length)
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({
      data: input.map((text, index) => ({ index, embedding: Array.from(LETTERS, (letter) => 2 * Array.from(text).filter((one) => one === letter).length) })),
      usage: { prompt_tokens: input.join("").length },
    }))
  })
})
await new Promise((resolve) => embeddingsServer.listen(0, "127.0.0.1", resolve))
const embedderOver = (caps = {}) => openAiCompatibleEmbedder({
  model: "e", baseUrl: `http://127.0.0.1:${embeddingsServer.address().port}/v1`, prefixes: { query: "query: ", passage: "passage: " }, batch: 2,
  spend: { prices: { e: { input: 1, output: 0 } }, caps },
})
const embedderLedger = Effect.runSync(Effect.map(Layer.build(modelSpendMemory).pipe(Effect.scoped), (services) => Context.get(services, ModelSpend)))
const embedderKit = await run(embedderConformance({
  texts: ["a cat", "a stock price", "a lemon cake"],
  open: built(Embedder, embedderOver(), Layer.succeed(ModelSpend, embedderLedger)),
}))
const embedderRefused = await Effect.runPromise(Effect.gen(function* () {
  const failure = yield* Effect.flip(Effect.flatMap(Embedder, (embedder) => embedder.embed(["a cat"], "query")))
  return { tag: failure._tag, refused: isSpendRefusal(failure), totals: yield* (yield* ModelSpend).totals }
}).pipe(Effect.provide(Layer.provideMerge(embedderOver({ total: 0.000000001 }), modelSpendMemory)), Effect.timeout("20 seconds")))
await new Promise((resolve) => embeddingsServer.close(resolve))
const embedderTotals = Effect.runSync(embedderLedger.totals)
assert.deepEqual(embedderKit.failed, [], "the embedder kit failed on the OpenAI-compatible embedder")
assert.ok(embedderKit.checks >= 5)
ran.openAiCompatibleEmbedder = embedderKit
assert.ok(embedderTotals.settled > 0 && embedderTotals.reserved === 0, `the embedder's ledger after the kit: ${JSON.stringify(embedderTotals)}`)
assert.deepEqual(embedderRefused, { tag: "EmbedFailed", refused: true, totals: { settled: 0, reserved: 0 } })
// The kit's batches of three texts went out two and one; the refused call sent nothing.
assert.ok(embeddingsServed.length > 0 && embeddingsServed.every((count) => count <= 2))

/**
 * One host turn with a tool call, exported over OTLP/HTTP to a local collector (`otlpTelemetry`, the Node entry's):
 * the turn's span with the tool call's under it, no tool's parameters while content is off, and the turn's metrics.
 */
const posts = []
const collectorServer = createServer((request, response) => {
  let body = ""
  request.on("data", (chunk) => { body += chunk })
  request.on("end", () => {
    posts.push({ path: request.url, body })
    response.writeHead(200, { "content-type": "application/json" })
    response.end("{}")
  })
})
await new Promise((resolve) => collectorServer.listen(0, "127.0.0.1", resolve))
const exportedTurn = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const { model } = yield* scriptedModel([
    { _tag: "Calls", pieces: [], calls: [{ name: "add", params: { a: 2, b: 3 } }] },
    { _tag: "Answers", pieces: ["It is 5."] },
  ])
  return yield* Effect.gen(function* () {
    const sessionsOf = yield* Sessions
    const session = yield* sessionsOf.create({ owner: "consumer" })
    const reply = yield* sessionsOf.turn(session, (open) => Effect.gen(function* () {
      const toolkit = yield* tools
      yield* open.append(userMessage("What is 2 + 3?"))
      for (let step = 1; step <= 3; step++) {
        const history = yield* (yield* Memory).context(open)
        const answer = yield* modelAnswer((yield* LanguageModel.LanguageModel).streamText({
          prompt: Prompt.make([{ role: "system", content: system }, ...history]), toolkit: tools, disableToolCallResolution: true, toolCallValidation: "deferred",
        }), open)
        if (answer.toolCalls.length === 0) return answer.text
        for (const call of answer.toolCalls) yield* callTool(toolkit, call, open)
      }
      return "stopped"
    }))
    yield* flushTelemetry
    return reply
  }).pipe(
    Effect.provide(Layer.merge(agentOf(model), toolsLive)),
    Effect.provide(otlpTelemetry({ baseUrl: `http://127.0.0.1:${collectorServer.address().port}`, protocol: "http/json", exportInterval: "1 hour" })),
  )
})).pipe(Effect.timeout("20 seconds")))
await new Promise((resolve) => collectorServer.close(resolve))
const exportedSpans = posts.filter((post) => post.path === "/v1/traces").flatMap((post) =>
  JSON.parse(post.body).resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans)))
const exportedMetrics = posts.filter((post) => post.path === "/v1/metrics").flatMap((post) =>
  JSON.parse(post.body).resourceMetrics.flatMap((resource) => resource.scopeMetrics.flatMap((scope) => scope.metrics.map((metric) => metric.name))))
const turnSpan = exportedSpans.find((span) => span.name === "session.turn")
const toolSpan = exportedSpans.find((span) => span.name === "tool.call")
assert.equal(exportedTurn, "It is 5.")
assert.ok(turnSpan !== undefined && toolSpan !== undefined)
assert.equal(toolSpan.parentSpanId, turnSpan.spanId)
assert.deepEqual(toolSpan.attributes.filter((entry) => entry.key === "parameters"), [])
// The tool call is counted. The scripted model charges no ledger, so its calls are not: the charge counts a model call
// (ADR 0030), and this registry's model calls are the providers' above.
assert.ok(exportedMetrics.includes("efferent.tool.calls"))

// A session's records served over SSE from a `node:http` server (ADR 0039): a client that names its last record gets
// what came after it, then ready; another owner is answered 403 with nothing of the feed written; a client that
// leaves stops the serving, which Node and Bun tell by different events.
const fed = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const services = yield* Effect.orDie(Layer.build(feedStack()))
  const feedOf = Context.get(services, Feed)
  const sessionsOf = Context.get(services, Sessions)
  const session = yield* sessionsOf.create({ owner: "consumer" })
  yield* sessionsOf.turn(session, (open) => open.append(userMessage("Hello")))
  const project = (record) => Effect.succeed(Option.some({ event: FeedEvent.make(record.name), data: { seq: record.seq } }))
  const stopped = []
  const feedServer = createServer((request, response) => {
    const after = Option.getOrElse(afterOf(request.headers["last-event-id"]), () => 0)
    Effect.runFork(Effect.flatMap(sseNodePeer(response), (peer) => serveSse(feedOf.frames(session, String(request.headers["x-user"]), after, project), peer)).pipe(
      // A refused feed was answered 403 by serveSse itself; what failed is the host's to log.
      Effect.catch((failure) => Effect.logDebug("the feed ended", failure)),
      Effect.ensuring(Effect.sync(() => { stopped.push(request.headers["x-user"]) })),
    ))
  })
  yield* Effect.acquireRelease(Effect.callback((resume) => { feedServer.listen(0, "127.0.0.1", () => resume(Effect.void)) }), () => Effect.sync(() => { feedServer.closeAllConnections(); feedServer.close() }))
  const read = (user, lastEventId) => Effect.callback((resume) => {
    const sent = request({ host: "127.0.0.1", port: feedServer.address().port, path: "/", headers: { "x-user": user, "last-event-id": lastEventId } }, (response) => {
      let text = ""
      let done = false
      const finish = () => {
        if (done) return
        done = true
        sent.destroy()
        resume(Effect.succeed({ status: response.statusCode, text }))
      }
      response.on("data", (chunk) => {
        text += chunk.toString("utf8")
        if (text.includes("event: ready")) finish()
      })
      response.on("end", finish)
    })
    sent.on("error", () => undefined)
    sent.end()
  })
  const caughtUp = yield* read("consumer", "2")
  const refused = yield* read("someone", "0")
  // The client that left is told apart once its connection is gone: wait, bounded, for its serving to stop.
  yield* Effect.sleep("50 millis").pipe(Effect.repeat({ until: () => stopped.includes("consumer"), times: 40 }))
  return { caughtUp, refused, stopped: stopped.includes("consumer") }
})).pipe(Effect.timeout("20 seconds")))
assert.equal(fed.caughtUp.status, 200)
assert.equal(fed.caughtUp.text, "retry: 1000\n\nid: 3\nevent: core.session.turn.ended\ndata: {\"seq\":3}\n\nevent: ready\ndata: {}\n\n")
assert.equal(fed.refused.status, 403)
assert.equal(fed.refused.text, "")
assert.ok(fed.stopped, "the serving of a client that left did not stop")

// Child session pages, model cost attribute constants, and standalone recall by meaning (ADR 0051).
assert.equal(COST_ATTRIBUTE, "efferent.model.cost")
assert.equal(COST_BASIS_ATTRIBUTE, "efferent.cost.basis")
assert.equal(typeof sdkIsSpendRefusal, "function")
assert.equal(isSessionBusy({ _tag: "SessionRefused", reason: "SessionBusy" }), true)
assert.equal(Option.getOrNull(sessionRefusalReasonOf({ _tag: "SessionRefused", reason: "Contended" })), "Contended")
assert.deepEqual(resetSourcesOf([]), [])

// Scoped spend sub-budget (scopedModelSpend / withSpendCap), stock modelCurator, conversation media (withMedia), and portable AgentEngine (ADR 0053).
const scopedTotals = await Effect.runPromise(Effect.gen(function* () {
  yield* Effect.gen(function* () {
    const spend = yield* ModelSpend
    const hold = yield* spend.reserve({ amount: 0.01, caps: {} })
    yield* spend.settle(hold, 0.008)
  }).pipe(Effect.provide(scopedModelSpend({ total: 0.05 })))
  return yield* (yield* ModelSpend).totals
}).pipe(Effect.provide(withSpendCap(0.25)(modelSpendMemory))))
assert.deepEqual(scopedTotals, { settled: 0.008, reserved: 0 })

const stockCuratorKit = await run(curatorConformance({
  open: Effect.gen(function* () {
    const { model } = yield* scriptedModel([
      { _tag: "Answers", pieces: ['{"entities":[],"aliases":[],"memories":[],"restates":[],"forget":[]}'] },
      { _tag: "Answers", pieces: ['{"entities":[],"aliases":[],"memories":[],"restates":[],"forget":[]}'] },
    ])
    return yield* built(Curator, modelCurator(), model)
  }),
}))
assert.deepEqual(stockCuratorKit.failed, [], "curatorConformance failed on modelCurator")

const mediaPrompt = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const session = yield* (yield* Sessions).create({ owner: "consumer" })
  const hash = yield* (yield* MediaStore).put(new Uint8Array([137, 80, 78, 71]))
  const ctx = yield* (yield* Sessions).turn(session, (open) => Effect.gen(function* () {
    yield* appendUserMedia(open, "Inspect this PNG", [{ hash, mediaType: "image/png", fileName: "dot.png" }])
    return yield* (yield* Memory).context(open)
  }))
  return ctx
}).pipe(Effect.provide(
  withMedia(flatMemory).pipe(
    Layer.provideMerge(inMemoryMedia()),
    Layer.provideMerge(sessions()),
    Layer.provideMerge(inProcessJournal()),
    Layer.provideMerge(kernel()),
  ),
))))
assert.equal(mediaPrompt.length, 1)

const engineKit = await run(agentEngineConformance({
  open: (script, kitLoopOptions) => Effect.gen(function* () {
    const observedRows = []
    const model = yield* LanguageModel.make({
      generateText: () => Effect.die("stream only"),
      streamText: (opts) => Stream.suspend(() => {
        const idx = Math.min(observedRows.length, Math.max(0, script.length - 1))
        const step = script[idx] ?? {}
        const toolsCallable = opts.toolChoice !== "none"
        observedRows.push({
          offeredTools: opts.tools.map((t) => t.name),
          promptText: opts.prompt.content.map((m) => `${m.role}: ${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`).join("\n"),
          toolsCallable,
        })
        const calls = toolsCallable ? (step.calls ?? []) : []
        return Stream.fromIterable([
          { type: "text-start", id: "t" },
          ...(step.pieces ?? []).map((delta) => ({ type: "text-delta", id: "t", delta })),
          { type: "text-end", id: "t" },
          ...calls.map((c, i) => ({ type: "tool-call", id: `c-${observedRows.length}-${i}`, name: c.name, params: c.params })),
          { type: "finish", reason: calls.length > 0 ? "tool-calls" : "stop", usage: { inputTokens: { total: 5, uncached: 5, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 2, text: 2, reasoning: 0 } } },
        ])
      }),
    })
    const engine = yield* built(
      AgentEngine,
      kernelEngine(kitLoopOptions),
      Layer.mergeAll(flatMemory, Layer.succeed(LanguageModel.LanguageModel, model)).pipe(
        Layer.provideMerge(sessions()),
        Layer.provideMerge(inProcessJournal()),
        Layer.provideMerge(kernel()),
      ),
    )
    return { engine, observed: Effect.sync(() => [...observedRows]) }
  }),
}))
assert.deepEqual(engineKit.failed, [], "agentEngineConformance failed on kernelEngine")
assert.equal(engineKit.checks, 8)
ran.agentEngine = engineKit
const promiseEngineKit = await run(agentEngineConformance({
  open: (script, kitLoopOptions) => Effect.gen(function* () {
    const observedRows = []
    const engine = yield* built(
      AgentEngine,
      promiseStepEngine(async (req) => {
        const idx = Math.min(observedRows.length, Math.max(0, script.length - 1))
        const step = script[idx] ?? {}
        const promptLines = [
          ...(req.system === undefined ? [] : [`system: ${req.system}`]),
          ...req.records.map((e) => `${e.name}: ${JSON.stringify(e.message ?? e.data)}`),
          ...(req.tailNote === undefined ? [] : [`user: ${req.tailNote}`]),
        ]
        observedRows.push({
          offeredTools: req.tools.map((t) => t.name),
          promptText: promptLines.join("\n"),
          toolsCallable: req.toolsCallable,
        })
        const calls = req.toolsCallable ? (step.calls ?? []) : []
        const text = (step.pieces ?? []).join("")
        if (req.onText !== undefined) {
          for (const piece of step.pieces ?? []) await req.onText(piece)
        }
        return {
          text,
          toolCalls: calls.map((c, i) => ({ id: `p-${observedRows.length}-${i}`, name: c.name, params: c.params })),
          usage: { inputTokens: 5, outputTokens: 2 },
        }
      }, kitLoopOptions),
      Layer.empty,
    )
    return { engine, observed: Effect.sync(() => [...observedRows]) }
  }),
}))
assert.deepEqual(promiseEngineKit.failed, [], "agentEngineConformance failed on promiseStepEngine")
assert.equal(promiseEngineKit.checks, 8)
ran.promiseStepEngine = promiseEngineKit
const sampleParts = promptParts(definePromptPart({ id: "sample", summary: "Sample part.", instructions: "Follow sample." }))
assert.ok(Option.isSome(composeSystemPrompt({ system: "Hello", promptCatalogue: Option.some(sampleParts.catalogue) })))
const consumerAgent = defineAgent({ name: "consumer-adder", tools })
const consumerPlan = planWithBudget(0.05, planTurn(consumerAgent, { message: "Add 2 and 3." }, { promptParts: sampleParts, maxSteps: 3 }))
const consumerProfile = inspectPlan(consumerPlan)
assert.equal(consumerProfile.turnCount, 1)
assert.equal(Option.getOrNull(consumerProfile.maxStepsBound), 3)
assert.equal(Option.getOrNull(consumerProfile.rootBudgetUsd), 0.05)
const consumerPlanResult = await Effect.runPromise(
  runPlan(consumerPlan).pipe(
    Effect.provide(Layer.mergeAll(
      promiseStepEngine(async () => ({ text: "5" }), { maxSteps: 3 }),
      toolsLive,
      modelSpendMemory,
    )),
  ),
)
assert.equal(consumerPlanResult.text, "5")

const checkpointKit = await run(stepCheckpointStoreConformance({
  open: built(StepCheckpointStore, inMemoryStepCheckpoints(), Layer.empty),
}))
assert.deepEqual(checkpointKit.failed, [], "stepCheckpointStoreConformance failed on inMemoryStepCheckpoints")
assert.equal(checkpointKit.checks, 4)
ran.stepCheckpoints = checkpointKit

const foreignStepKit = await run(stepBackendConformance({
  open: (script) => Effect.gen(function* () {
    const observedRows = []
    let cursor = 0
    const backend = yield* built(
      StepBackend,
      promiseForeignStepBackend(async (req) => {
        const idx = cursor
        cursor += 1
        const step = script[idx] ?? { pieces: [""] }
        observedRows.push({
          offeredTools: req.tools.map((t) => t.name),
          promptText: [
            req.system ?? "",
            ...req.messages.map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)),
            req.tailNote ?? "",
          ].join("\n"),
          toolsCallable: req.toolsCallable,
        })
        for (const piece of step.pieces ?? []) await req.onText(piece)
        const calls = req.toolsCallable && step.calls !== undefined ? step.calls : []
        return {
          text: (step.pieces ?? []).join(""),
          toolCalls: calls.map((c, i) => ({ id: `fsb-${idx}-${i}`, name: c.name, params: c.params })),
        }
      }),
      Layer.empty,
    )
    return { backend, observed: Effect.sync(() => [...observedRows]) }
  }),
}))
assert.deepEqual(foreignStepKit.failed, [], "stepBackendConformance failed on promiseForeignStepBackend")
assert.equal(foreignStepKit.checks, 7)
ran.stepBackend = foreignStepKit

const consumerDouble = defineTool("doubleVal", {
  description: "Double a number.",
  parameters: Schema.Struct({ n: Schema.Number }),
  success: Schema.Number,
  execute: function* ({ n }) {
    return n * 2
  },
})
const consumerSpec = agent("consumer-freer")
  .init({
    tools: [consumerDouble],
    prompts: { system: "Double numbers." },
    setup: function* () {
      return { calls: 0 }
    },
  })
  .aroundTool("doubleVal", function* (call, next, ctx) {
    if (call.params.n < 0) return ctx.refuse("Only non-negative numbers.")
    const out = yield* next()
    if (out._tag === "Executed") yield* ctx.state.update((s) => ({ calls: s.calls + 1 }))
    return out
  })
  .loop(reactLoop({ maxSteps: 3 }))
assert.equal(inspectAgent(consumerSpec).topologyKind, "react")
const simTrace = await Effect.runPromise(
  simulateAgent(consumerSpec, {
    message: "Double 21",
    rules: [
      { _tag: "CallTools", calls: [{ id: "s1", name: "doubleVal", params: { n: 21 } }] },
      { _tag: "Answer", text: "42" },
    ],
  }),
)
assert.equal(simTrace.result.text, "42")
assert.equal(simTrace.result.state.calls, 1)
const forkedSim = await Effect.runPromise(
  simTrace.forkAtStep(1, {
    injectToolFailure: { tool: "doubleVal", error: "SimulatedFault" },
    nextRules: [{ _tag: "Answer", text: "Recovered" }],
  }),
)
assert.equal(forkedSim.text, "Recovered")
assert.equal(forkedSim.state.calls, 0)
const childPage = childrenPageOf(
  [
    { id: "c-2", owner: "plugin.tasks", parent: "root", createdAt: 10 },
    { id: "c-1", owner: "consumer", parent: "root", createdAt: 10 },
    { id: "other", owner: "consumer", createdAt: 10 },
  ],
  "root",
  {},
  1,
)
assert.deepEqual(childPage.sessions.map((header) => header.id), ["c-1"])
assert.deepEqual(Option.getOrNull(childPage.next), { createdAt: 10, id: "c-1" })
const standaloneRecall = await Effect.runPromise(Effect.gen(function* () {
  const shared = yield* recallKnowledgeByMeaning({ last: "a cat", before: { user: "", answer: "" } })
  const owned = yield* recallOwnedKnowledgeByMeaning(OwnerId.make("consumer"), { last: "a cat", before: { user: "", answer: "" } })
  return { shared: shared.sent.length, owned: owned.sent.length, sharedSession: yield* knowledgeSession, ownedSession: yield* ownedKnowledgeSession(OwnerId.make("consumer")) }
}).pipe(
  Effect.provide(Layer.mergeAll(
    sessions().pipe(Layer.provideMerge(inProcessJournal()), Layer.provideMerge(kernel())),
    recordedEmbedder({ model: "consumer", vectors: { query: { "a cat": [1, 0] }, passage: {} } }),
    inMemoryVectors(),
    inMemoryVectorSpaces(),
  )),
))
assert.equal(standaloneRecall.shared, 0)
assert.equal(standaloneRecall.owned, 0)
assert.equal(standaloneRecall.sharedSession, "plugin.knowledge")
assert.ok(standaloneRecall.ownedSession.startsWith("plugin.knowledge/"))

console.log(`kernel ${JSON.stringify({
  runtime: typeof Bun === "undefined" ? "Node" : "Bun",
  storageKit: true,
  sessionsKit: true,
  memoryKit: true,
  hostTurn: true,
  inboxQueued: true,
  toolTurn: true,
  storeOutlives: true,
  durableKits: true,
  postgresKits: postgresUrl !== "",
  crashRecovered: true,
  layersComposed: true,
  modelProviders: true,
  remoteEmbedder: true,
  workspaceKits: true,
  exportedTurn: true,
  feedServed: true,
  checks: Object.fromEntries(Object.entries(ran).map(([name, kit]) => [name, kit.checks])),
})}`)
