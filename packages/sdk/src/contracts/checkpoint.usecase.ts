import { Effect, Option, Ref } from "effect"
import { Seq } from "@xandreed/core"
import type { JournalRead, JournalStorageError, SessionId } from "@xandreed/core"

interface Prefix<A> {
  readonly revision: NonNullable<JournalRead["revision"]>
  readonly through: Seq
  readonly value: A
}

/**
 * A bounded collection of fold positions in one layer. Keep only the state needed
 * to resume, never record bodies. An old or evicted position costs another read.
 * A revision belongs to a storage handle, even when two handles use the same id.
 */
export const checkpoints = <A>() => Effect.map(Ref.make<ReadonlyMap<SessionId, Prefix<A>>>(new Map()), (positions) =>
  Effect.fnUntraced(function* (id: SessionId, read: (from?: Seq) => Effect.Effect<JournalRead, JournalStorageError>) {
    const previous = (yield* Ref.get(positions)).get(id)
    const first = yield* read(previous === undefined ? undefined : Seq.make(previous.through + 1))
    const resume = previous !== undefined && first.revision?.source === previous.revision.source &&
      first.revision.version === previous.revision.version
    if (previous !== undefined && !resume) {
      yield* Ref.update(positions, (all) => {
        if (all.get(id) !== previous) return all
        const next = new Map(all)
        next.delete(id)
        return next
      })
    }
    const journal = previous === undefined || resume ? first : yield* read()
    const revision = journal.revision
    const forget = Ref.update(positions, (all) => {
      if (!all.has(id)) return all
      const next = new Map(all)
      next.delete(id)
      return next
    })
    const remember = (through: Seq, value: A, options?: { readonly allowBackward?: boolean }) =>
      revision === undefined ? forget : Ref.update(positions, (all) => {
        const current = all.get(id)
        if (
          options?.allowBackward !== true &&
          current !== undefined &&
          current.revision.source === revision.source &&
          current.revision.version === revision.version &&
          current.through > through
        ) {
          return all
        }
        const next = new Map(all)
        next.delete(id)
        if (next.size >= 128) {
          const oldest = next.keys().next()
          if (!oldest.done) next.delete(oldest.value)
        }
        next.set(id, { revision, through, value })
        return next
      })
    return { journal, prefix: resume ? Option.some(previous) : Option.none<Prefix<A>>(), remember, forget }
  }))
