import { Effect, Layer } from "effect"
import { userMessage } from "@xandreed/core"
import type { JournalStorageError, ListenerFailed, OpenSession, SessionRefused, StoredEvent, UserMessageData } from "@xandreed/core"
import { attachMedia } from "../../contracts/media/media.entity.functions.js"
import type { MediaAttachment } from "../../contracts/media/media.entity.js"
import { MediaStore } from "../../contracts/media/media.port.js"
import { resolveMediaMessages } from "../../contracts/media/media.usecase.js"
import { Memory } from "../../contracts/memory/memory.port.js"

/**
 * Append a user's message and its `MediaStore` attachments in the same turn, linking `plugin.media.attached` directly
 * to the stored `conversation.user.message`'s `seq`. When `attachments` is empty, appends `userMessage(text, data)`
 * alone.
 *
 * @public
 */
export const appendUserMedia = Effect.fn("media.append_user")(function* (
  session: OpenSession,
  text: string,
  attachments: ReadonlyArray<MediaAttachment>,
  data: UserMessageData = {},
): Effect.fn.Return<StoredEvent, JournalStorageError | ListenerFailed | SessionRefused> {
  const storedMessage = yield* session.append(userMessage(text, data))
  if (attachments.length > 0) {
    yield* session.append(attachMedia(attachments, { forSeq: storedMessage.seq }))
  }
  return storedMessage
})

/**
 * Higher-order `Memory` wrapper (ADR 0034, completed) that resolves `plugin.media.attached` records on un-compacted
 * user messages from `MediaStore` into Effect AI `Prompt.FilePartEncoded` parts (`image/*`, `application/pdf`, etc.)
 * while leaving journals without media attachments byte-for-byte identical (`memoryWrapperConformance`).
 *
 * Apply `withMedia` directly around the base conversation memory (`flatMemory`, `flatMemoryWith`, `summaryMemory`)
 * inside tail-note wrappers such as `withFacts` or `withOwnedKnowledgeByMeaning`. Because `MediaStore` blobs are
 * immutable under their SHA-256 `MediaHash`, resolved user messages stay cache-prefix stable across turns, and
 * attachments on older turns folded by `summaryMemory` are no longer fetched or re-sent. If a blob was later purged
 * from `MediaStore`, `missingMediaNote` takes its place; `MediaDamaged`, `MediaRefused` and `MediaUnavailable` fail in
 * `Memory.context`'s typed `MemoryFailure` channel.
 *
 * @public
 */
export const withMedia = <E, R>(
  inner: Layer.Layer<Memory, E, R>,
): Layer.Layer<Memory, E, R | MediaStore> =>
  Layer.effect(Memory, Effect.gen(function* () {
    const memory = yield* Memory
    const store = yield* MediaStore
    return Memory.of({
      context: Effect.fn("media_memory.context")(function* (session: OpenSession) {
        const below = yield* memory.context(session)
        const events = yield* session.journal
        return yield* resolveMediaMessages(events, below, store)
      }),
    })
  })).pipe(Layer.provide(inner))
