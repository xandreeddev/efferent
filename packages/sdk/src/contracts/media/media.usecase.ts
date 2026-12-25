import { Effect, Option } from "effect"
import type { Context } from "effect"
import { messageOf, userMessageEvent } from "@xandreed/core"
import type { Seq, StoredEvent } from "@xandreed/core"
import type { Memory } from "../memory/memory.port.js"
import { mediaByUserSeq, missingMediaNote } from "./media.entity.functions.js"
import type { MediaDamaged, MediaHash, MediaRefused, MediaUnavailable } from "./media.entity.js"
import type { MediaStore } from "./media.port.js"

type PromptMessageEncoded = Effect.Success<ReturnType<Context.Service.Shape<typeof Memory>["context"]>>[number]
type PromptUserPartEncoded = Exclude<
  Extract<PromptMessageEncoded, { readonly role: "user" }>["content"],
  string
>[number]

/**
 * Match the trailing un-compacted `conversation.user.message` records of `events` onto the corresponding user messages
 * in `context` (walking backwards so compacted earlier turns in `summaryMemory` are skipped cleanly).
 */
const matchedUserMessages = (
  events: ReadonlyArray<StoredEvent>,
  context: ReadonlyArray<PromptMessageEncoded>,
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
 * Enrich `context` user messages with `Prompt.FilePartEncoded` blocks resolved from `store` for every un-compacted
 * `plugin.media.attached` record in `events` (or `missingMediaNote` when a blob was later purged). Leaves conversations
 * without media attachments untouched.
 *
 * @public
 */
export const resolveMediaMessages = Effect.fn("media.resolve_messages")(function* (
  events: ReadonlyArray<StoredEvent>,
  context: ReadonlyArray<PromptMessageEncoded>,
  store: Context.Service.Shape<typeof MediaStore>,
): Effect.fn.Return<ReadonlyArray<PromptMessageEncoded>, MediaDamaged | MediaRefused | MediaUnavailable> {
  const bySeq = mediaByUserSeq(events)
  if (bySeq.size === 0) return context
  const indexToSeq = matchedUserMessages(events, context)
  const needed = new Set<MediaHash>()
  for (const [idx, seq] of indexToSeq) {
    const item = context[idx]
    const attached = bySeq.get(seq)
    if (item !== undefined && attached !== undefined) {
      for (const one of attached) needed.add(one.hash)
    }
  }
  if (needed.size === 0) return context
  const resolved = new Map<MediaHash, Option.Option<Uint8Array>>()
  yield* Effect.forEach(
    [...needed],
    (hash) =>
      Effect.map(store.get(hash), (bytes) => {
        resolved.set(hash, bytes)
      }),
    { concurrency: 1, discard: true },
  )
  return context.map((item, idx): PromptMessageEncoded => {
    const seq = indexToSeq.get(idx)
    const attached = seq === undefined ? undefined : bySeq.get(seq)
    if (item.role !== "user" || typeof item.content !== "string" || attached === undefined || attached.length === 0) {
      return item
    }
    const parts: Array<PromptUserPartEncoded> = [
      ...(item.content.length > 0 ? [{ type: "text" as const, text: item.content }] : []),
      ...attached.map((attachment): PromptUserPartEncoded =>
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
})
