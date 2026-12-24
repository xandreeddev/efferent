import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { kernel, Sessions, TurnNumber, userMessage } from "@xandreed/core"
import {
  curate,
  curateAgain,
  Curator,
  erasableInProcessJournal,
  eraseOwnedConversation,
  eraseOwnedSources,
  inMemoryVectorSpaces,
  ownedKnowledgeId,
  ownedKnowledgeJournal,
  ownedKnowledgeSession,
  OwnerId,
  resetSourcesOf,
  sessions,
  SourceId,
  SpaceName,
  VectorSpaces,
} from "./index.js"

describe("owned knowledge erasure retries and resetSourcesOf", () => {
  test("retrying eraseOwnedSources or eraseOwnedConversation after completion does not re-drop the owner's vector space, and resetSourcesOf reports pending reset turns", async () => {
    const owner = OwnerId.make("operator-42")
    const replies: Readonly<Record<string, string>> = {
      s1: `{"entities":[{"key":"a","name":"Lisbon","kind":"place"}],"aliases":[],"memories":[{"kind":"fact","text":"The club meets in Lisbon.","about":["a"],"quote":"We meet in Lisbon","by":"user","on":null,"ends":[],"why":null}],"restates":[],"forget":[]}`,
      s2: `{"entities":[{"key":"b","name":"Porto","kind":"place"}],"aliases":[],"memories":[{"kind":"fact","text":"The finals are in Porto.","about":["b"],"quote":"Finals are in Porto","by":"user","on":null,"ends":[],"why":null}],"restates":[],"forget":[]}`,
    }
    const curator = Layer.succeed(Curator, Curator.of({
      curate: ({ job }) => Effect.succeed(replies[job.source] ?? "{}"),
    }))
    const stack = Layer.merge(curator, inMemoryVectorSpaces()).pipe(
      Layer.provideMerge(sessions()),
      Layer.provideMerge(erasableInProcessJournal()),
      Layer.provideMerge(kernel()),
    )

    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const all = yield* Sessions
      const spaces = yield* VectorSpaces
      const chat = yield* all.create({ owner })
      yield* all.turn(chat, (open) => open.append(userMessage("We meet in Lisbon.")))
      yield* all.turn(chat, (open) => open.append(userMessage("Finals are in Porto.")))

      const kSession = yield* ownedKnowledgeSession(owner)
      yield* curate(kSession, {
        said: [{ by: "user", text: "We meet in Lisbon." }],
        at: 1_767_225_600_000,
        from: { session: chat, turn: TurnNumber.make(1) },
      })
      yield* curate(kSession, {
        said: [{ by: "user", text: "Finals are in Porto." }],
        context: "User: We meet in Lisbon.",
        at: 1_767_225_660_000,
        from: { session: chat, turn: TurnNumber.make(2) },
      })

      const space = SpaceName.make(ownedKnowledgeId(owner))
      expect(Number(yield* spaces.generation(space))).toBe(0)

      // Erasing s1 drops the vector space once (generation -> 1) and resets s2 to Pending.
      const firstErase = yield* eraseOwnedSources(owner, [SourceId.make("s1")])
      expect(firstErase.reset).toEqual([SourceId.make("s2")])
      expect(Number(yield* spaces.generation(space))).toBe(1)

      // Pure resetSourcesOf finds s2 still awaiting curateAgain, even on a later retry!
      expect(resetSourcesOf(yield* ownedKnowledgeJournal(owner), [SourceId.make("s1")])).toEqual([SourceId.make("s2")])

      // Retrying eraseOwnedSources([s1]) is a no-op and does NOT drop the vector space a second time.
      yield* eraseOwnedSources(owner, [SourceId.make("s1")])
      expect(Number(yield* spaces.generation(space))).toBe(1)

      // Once s2 is curated again, resetSourcesOf reports nothing pending.
      yield* curateAgain(kSession, SourceId.make("s2"))
      expect(resetSourcesOf(yield* ownedKnowledgeJournal(owner), [SourceId.make("s1")])).toEqual([])

      // Erasing the conversation drops once (generation -> 2), and a duplicate retry does not drop again.
      yield* eraseOwnedConversation(owner, chat)
      expect(Number(yield* spaces.generation(space))).toBe(2)
      yield* eraseOwnedConversation(owner, chat)
      expect(Number(yield* spaces.generation(space))).toBe(2)
    })).pipe(Effect.provide(stack)))
  })
})
