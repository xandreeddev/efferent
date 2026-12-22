import { describe, expect, test } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { assistantMessage, kernel, Sessions } from "@xandreed/core"
import {
  appendUserMedia,
  flatMemory,
  inMemoryMedia,
  inProcessJournal,
  MediaDamaged,
  MediaHash,
  MediaStore,
  Memory,
  memoryWrapperConformance,
  sessions,
  Summarizer,
  summaryMemory,
  withFacts,
  withMedia,
} from "../../index.js"

describe("withMedia and appendUserMedia", () => {
  test("passes memoryWrapperConformance when no media records are attached", async () => {
    const checks = memoryWrapperConformance({
      name: "media",
      wrap: (inner) => withMedia(inner).pipe(Layer.provide(inMemoryMedia())),
    })
    for (const check of checks) {
      await Effect.runPromise(check.run)
    }
  })

  test("resolves MediaStore bytes onto un-compacted user messages, preserves prefix cache stability, and skips compacted turns", async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4])
    const pdfBytes = new Uint8Array([37, 80, 68, 70, 5, 6, 7, 8])
    const summarizer = Layer.succeed(Summarizer, Summarizer.of({
      summarize: ({ messages }) => Effect.succeed(`Summarized ${messages.length} earlier messages.`),
    }))
    const stack = withFacts({ limit: 5 })(
      withMedia(summaryMemory({ budgetTokens: 80, keepTurns: 0 }).pipe(Layer.provide(summarizer))),
    ).pipe(
      Layer.provideMerge(inMemoryMedia()),
      Layer.provideMerge(sessions()),
      Layer.provideMerge(inProcessJournal()),
      Layer.provideMerge(kernel()),
    )

    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const store = yield* MediaStore
      const all = yield* Sessions
      const memory = yield* Memory
      const pngHash = yield* store.put(pngBytes)
      const pdfHash = yield* store.put(pdfBytes)
      const id = yield* all.create({ owner: "learner" })

      // Turn 1 attaches pngHash and answers with enough text that Turn 3 triggers compaction of Turn 1.
      yield* all.turn(id, (open) => Effect.gen(function* () {
        yield* appendUserMedia(open, "Describe this architecture diagram in detail please.", [
          { hash: pngHash, mediaType: "image/png", fileName: "arch.png" },
        ])
        const ctx1 = yield* memory.context(open)
        expect(ctx1).toEqual([
          {
            role: "user",
            content: [
              { type: "text", text: "Describe this architecture diagram in detail please." },
              { type: "file", mediaType: "image/png", data: pngBytes, fileName: "arch.png" },
            ],
          },
        ])
        yield* open.append(assistantMessage("The architecture diagram shows the core kernel, workflow contract layers, and runtime adapters."))
      }))

      // Turn 2 is still within the 80-token budget: Turn 1's resolved image message stays byte-identical at index 0
      // (preserving the prompt cache prefix!), and Turn 2's PDF is resolved at index 2.
      yield* all.turn(id, (open) => Effect.gen(function* () {
        yield* appendUserMedia(open, "Now extract section two from this specification document.", [
          { hash: pdfHash, mediaType: "application/pdf", fileName: "spec.pdf" },
        ])
        const ctx2 = yield* memory.context(open)
        expect(ctx2).toEqual([
          {
            role: "user",
            content: [
              { type: "text", text: "Describe this architecture diagram in detail please." },
              { type: "file", mediaType: "image/png", data: pngBytes, fileName: "arch.png" },
            ],
          },
          {
            role: "assistant",
            content: "The architecture diagram shows the core kernel, workflow contract layers, and runtime adapters.",
          },
          {
            role: "user",
            content: [
              { type: "text", text: "Now extract section two from this specification document." },
              { type: "file", mediaType: "application/pdf", data: pdfBytes, fileName: "spec.pdf" },
            ],
          },
        ])
        yield* open.append(assistantMessage("Section two specifies content-addressed media storage, generation-fenced erasure, and consistent reads."))
      }))

      // Turn 3 exceeds the 80-token budget: summaryMemory folds Turns 1–2 into a summary note, so their blobs are no
      // longer sent, while Turn 3's own attachment is resolved.
      yield* all.turn(id, (open) => Effect.gen(function* () {
        yield* appendUserMedia(open, "Check this final chart.", [
          { hash: pngHash, mediaType: "image/png", fileName: "final.png" },
        ])
        const ctx3 = yield* memory.context(open)
        expect(ctx3.length).toBe(2)
        expect(typeof ctx3[0]?.content === "string" && ctx3[0].content.includes("conversation-summary")).toBe(true)
        expect(ctx3[1]).toEqual({
          role: "user",
          content: [
            { type: "text", text: "Check this final chart." },
            { type: "file", mediaType: "image/png", data: pngBytes, fileName: "final.png" },
          ],
        })
      }))
    })).pipe(Effect.provide(stack)))
  })

  test("substitutes missingMediaNote when a blob was purged from MediaStore, and propagates MediaDamaged in MemoryFailure", async () => {
    const missingHash = MediaHash.make("a".repeat(64))
    const emptyStore = Layer.succeed(MediaStore, MediaStore.of({
      maxBytes: 1024,
      put: () => Effect.succeed(missingHash),
      get: () => Effect.succeed(Option.none()),
    }))
    const damagedStore = Layer.succeed(MediaStore, MediaStore.of({
      maxBytes: 1024,
      put: () => Effect.succeed(missingHash),
      get: (hash) => Effect.fail(new MediaDamaged({ hash, message: "corrupted blob on disk" })),
    }))
    const base = sessions().pipe(Layer.provideMerge(inProcessJournal()), Layer.provideMerge(kernel()))

    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const all = yield* Sessions
      const id = yield* all.create({ owner: "learner" })
      const context = yield* all.turn(id, (open) => Effect.gen(function* () {
        yield* appendUserMedia(open, "Review this old file.", [{ hash: missingHash, mediaType: "application/pdf", fileName: "old.pdf" }])
        return yield* (yield* Memory).context(open)
      })).pipe(Effect.provide(withMedia(flatMemory).pipe(Layer.provide(emptyStore))))

      expect(context).toEqual([
        {
          role: "user",
          content: [
            { type: "text", text: "Review this old file." },
            { type: "text", text: '[Host note: the attached file "old.pdf" (application/pdf) is no longer in the media store.]' },
          ],
        },
      ])

      const damaged = yield* Effect.result(
        all.turn(id, (open) => Effect.gen(function* () {
          return yield* (yield* Memory).context(open)
        })).pipe(
          Effect.provide(withMedia(flatMemory).pipe(Layer.provide(damagedStore))),
        ),
      )
      expect(damaged._tag === "Failure" && damaged.failure._tag === "MediaDamaged").toBe(true)
    })).pipe(Effect.provide(base)))
  })
})
