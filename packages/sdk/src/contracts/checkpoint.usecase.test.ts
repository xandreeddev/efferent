import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { JOURNAL_FORMAT, Owner, Seq, SessionId } from "@xandreed/core"
import type { JournalRead } from "@xandreed/core"
import { checkpoints } from "./checkpoint.usecase.js"

const headerOf = (id: SessionId) => ({ id, owner: Owner.make("owner"), createdAt: 1, format: JOURNAL_FORMAT })

describe("checkpoints", () => {
  test("resumes from through + 1 on matching revision, and evicts on version or source mismatch without double reads thereafter", async () => {
    const id = SessionId.make("s1")
    const sourceA = {}
    const sourceB = {}
    const reads: Array<number | undefined> = []

    await Effect.runPromise(Effect.gen(function* () {
      const read = yield* checkpoints<string>()
      let revision: JournalRead["revision"] = { source: sourceA, version: 1 }

      const load = (from?: Seq) => Effect.sync((): JournalRead => {
        reads.push(from)
        return { header: headerOf(id), events: [], ...(revision === undefined ? {} : { revision }) }
      })

      const first = yield* read(id, load)
      expect(Option.isNone(first.prefix)).toBe(true)
      expect(reads).toEqual([undefined])
      yield* first.remember(Seq.make(5), "v1")

      // Matching source and version resumes from seq 6.
      const second = yield* read(id, load)
      expect(second.prefix).toEqual(Option.some({ revision: { source: sourceA, version: 1 }, through: Seq.make(5), value: "v1" }))
      expect(reads).toEqual([undefined, 6])

      // Bumped version triggers a full replay AND purges the stale entry even if remember is not called.
      revision = { source: sourceA, version: 2 }
      const third = yield* read(id, load)
      expect(Option.isNone(third.prefix)).toBe(true)
      expect(reads).toEqual([undefined, 6, 6, undefined])

      // Next read without remember does ONE full read, not a wasted partial read + full read.
      const fourth = yield* read(id, load)
      expect(Option.isNone(fourth.prefix)).toBe(true)
      expect(reads).toEqual([undefined, 6, 6, undefined, undefined])

      // Different source object with identical version is never resumed.
      yield* fourth.remember(Seq.make(4), "v2")
      revision = { source: sourceB, version: 2 }
      const fifth = yield* read(id, load)
      expect(Option.isNone(fifth.prefix)).toBe(true)
      expect(reads).toEqual([undefined, 6, 6, undefined, undefined, 5, undefined])
    }))
  })

  test("evicts the oldest entry past 128 sessions and refuses accidental backward remember on the same revision", async () => {
    const source = {}
    await Effect.runPromise(Effect.gen(function* () {
      const read = yield* checkpoints<number>()
      const loadFor = (id: SessionId, calls: Array<number | undefined>) => (from?: Seq) => Effect.sync((): JournalRead => {
        calls.push(from)
        return { header: headerOf(id), events: [], revision: { source, version: 0 } }
      })

      for (let i = 0; i < 129; i += 1) {
        const id = SessionId.make(`session-${i}`)
        const { remember } = yield* read(id, loadFor(id, []))
        yield* remember(Seq.make(10), i)
      }

      const oldestCalls: Array<number | undefined> = []
      const oldest = yield* read(SessionId.make("session-0"), loadFor(SessionId.make("session-0"), oldestCalls))
      expect(Option.isNone(oldest.prefix)).toBe(true)
      expect(oldestCalls).toEqual([undefined])

      const keptId = SessionId.make("session-128")
      const keptCalls: Array<number | undefined> = []
      const kept = yield* read(keptId, loadFor(keptId, keptCalls))
      expect(Option.map(kept.prefix, (p) => p.value)).toEqual(Option.some(128))
      expect(keptCalls).toEqual([11])

      // A slower concurrent reader remembering an earlier seq on the same revision does not roll the checkpoint back,
      // unless allowBackward is explicitly requested.
      yield* kept.remember(Seq.make(15), 200)
      yield* kept.remember(Seq.make(8), 99)
      const afterStale = yield* read(keptId, loadFor(keptId, []))
      expect(Option.map(afterStale.prefix, (p) => [Number(p.through), p.value])).toEqual(Option.some([15, 200]))

      yield* afterStale.remember(Seq.make(3), 50, { allowBackward: true })
      const afterReset = yield* read(keptId, loadFor(keptId, []))
      expect(Option.map(afterReset.prefix, (p) => [Number(p.through), p.value])).toEqual(Option.some([3, 50]))
    }))
  })
})
