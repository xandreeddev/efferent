import { join } from "node:path"
import { Effect, Schema } from "effect"
import { Sessions } from "@xandreed/core"
import type { StoredDraft } from "@xandreed/core"
import { knowledgeSession } from "./index.js"
import { ended, entity, memory, noon, parts, source } from "./contracts/knowledge/knowledge.testing.js"

const Recording = Schema.Struct({
  model: Schema.String,
  note: Schema.String,
  vectors: Schema.Struct({
    query: Schema.Record(Schema.String, Schema.Array(Schema.Number)),
    passage: Schema.Record(Schema.String, Schema.Array(Schema.Number)),
  }),
})
export const recording = await Effect.runPromise(Effect.tryPromise(() => Bun.file(join(import.meta.dir, "../fixtures/knowledge-vectors.json")).text()).pipe(
  Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Recording))),
))

/**
 * What is kept: Ana Silva works at Acme in Lisbon, keeps a parrot and drinks tea; Bruno Reis lives in Porto, plays
 * chess and cannot eat peanuts; Carla Mendes taught piano and now runs a bakery.
 */
export const KEPT: ReadonlyArray<StoredDraft> = [
  source("s1", parts(["user", "Day one."]), { at: noon("2026-11-10") }),
  source("s2", parts(["user", "Day two."]), { at: noon("2026-11-12") }),
  entity("n2", "Ana Silva"),
  entity("n3", "Acme", "organization"),
  entity("n4", "Lisbon", "place"),
  entity("n5", "Pip", "pet"),
  entity("n6", "Bruno Reis"),
  entity("n7", "Porto", "place"),
  entity("n8", "Carla Mendes"),
  memory("m1", "Ana Silva works at Acme.", ["n2", "n3"]),
  memory("m2", "Acme is in Lisbon.", ["n3", "n4"]),
  memory("m3", "Ana Silva has parrot Pip.", ["n2", "n5"]),
  memory("m4", "Ana Silva drinks green tea every morning.", ["n2"]),
  memory("m5", "Bruno Reis lives in Porto.", ["n6", "n7"]),
  memory("m6", "Bruno Reis plays chess on Sundays.", ["n6"]),
  memory("m7", "Bruno Reis is allergic to peanuts.", ["n6"]),
  memory("m8", "Carla Mendes teaches piano.", ["n8"]),
  memory("m9", "Carla Mendes runs a bakery in Porto.", ["n8", "n7"], { from: "s2" }),
  ended("m8", "changed", { by: "m9", from: "s2" }),
]

/** Records appended to the knowledge session, in one turn, as a curation would have stored them. */
export const keep = (records: ReadonlyArray<StoredDraft>) => Effect.gen(function* () {
  const all = yield* Sessions
  const session = yield* knowledgeSession
  yield* all.turn(session, (open) => Effect.forEach(records, (record) => open.append(record), { concurrency: 1, discard: true }))
})
