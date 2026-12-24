import { Effect, Layer, Option } from "effect"
import type { Prompt } from "effect/ai"
import { messageOf, userMessage, userMessageEvent } from "@xandreed/core"
import type { JournalStorageError, ListenerFailed, OpenSession, Seq, SessionRefused, StoredEvent, UserMessageData } from "@xandreed/core"
import { attachMedia, mediaByUserSeq, missingMediaNote } from "../../contracts/media/media.entity.functions.js"
import type { MediaAttachment, MediaHash } from "../../contracts/media/media.entity.js"
import { MediaStore } from "../../contracts/media/media.port.js"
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
 * Match the trailing un-compacted `conversation.user.message` records of `events` onto the corresponding user messages
 * in `context` (walking backwards so compacted earlier turns in `summaryMemory` are skipped cleanly).
 */
const matchedUserMessages = (
  events: ReadonlyArray<StoredEvent>,
  context: ReadonlyArray<Prompt.MessageEncoded>,
): ReadonlyMap<number, Seq> => {
  const userRecords = events.flatMap((event) => {
    if (event.name !== userMessageEvent.name) return []
    const msg = messageOf(event)
    return Option.isSome(msg) && msg.value._tag === "User" ? [{ seq: event.seq, text: msg.value.text }] : []
  })
  const matches = new Map<number, Seq>()
  let recordIdx = userRecords.length - 1
  for (let ctxIdx = context.length - 1; ctxIdx >= 0 && recordIdx >= 0; ctxIdx -= 1) {
    const item = context[ctxIdx]
    const record = userRecords[recordIdx]
    if (item === undefined || record === undefined || item.role !== "user") continue
    if (typeof item.content === "string" && item.content === record.text) {
      matches.set(ctxIdx, record.seq)
      recordIdx -= 1
    }
  }
  return matches
}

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
        const bySeq = mediaByUserSeq(events)
        if (bySeq.size === 0) return below
        const indexToSeq = matchedUserMessages(events, below)
        const needed = new Set<MediaHash>()
        for (const [idx, seq] of indexToSeq) {
          const item = below[idx]
          const attached = bySeq.get(seq)
          if (item !== undefined && attached !== undefined) {
            for (const one of attached) needed.add(one.hash)
          }
        }
        if (needed.size === 0) return below
        const resolved = new Map<MediaHash, Option.Option<Uint8Array>>()
        yield* Effect.forEach([...needed], (hash) =>
          Effect.map(store.get(hash), (bytes) => {
            resolved.set(hash, bytes)
          }), { concurrency: 1, discard: true })
        return below.map((item, idx): Prompt.MessageEncoded => {
          const seq = indexToSeq.get(idx)
          const attached = seq === undefined ? undefined : bySeq.get(seq)
          if (item.role !== "user" || typeof item.content !== "string" || attached === undefined || attached.length === 0) {
            return item
          }
          const parts: Array<Prompt.UserMessagePartEncoded> = [
            ...(item.content.length > 0 ? [{ type: "text" as const, text: item.content }] : []),
            ...attached.map((attachment): Prompt.UserMessagePartEncoded =>
              Option.match(resolved.get(attachment.hash) ?? Option.none(), {
                onSome: (data) => ({
                  type: "file" as const,
                  mediaType: attachment.mediaType,
                  data,
                  ...(attachment.fileName === undefined ? {} : { fileName: attachment.fileName }),
                }),
                onNone: () => ({ type: "text" as const, text: missingMediaNote(attachment) }),
              })),
          ]
          return { role: "user", content: parts }
        })
      }),
    })
  })).pipe(Layer.provide(inner))
