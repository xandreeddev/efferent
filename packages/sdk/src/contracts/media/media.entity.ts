import { Schema } from "effect"
import { Seq, storedEvent } from "@xandreed/core"
import type { StoredDefinition } from "@xandreed/core"

/**
 * The most bytes a media store keeps under one key unless its options name another bound: 3,932,160 (3.75 MiB), the
 * largest image a provider takes inline (5 MiB of base64).
 *
 * @public
 */
export const MEDIA_LIMIT = 3_932_160

/**
 * What a media store keeps bytes under (ADR 0034): their SHA-256, as 64 lowercase hexadecimal digits. The same bytes
 * have the same key in every store; a key names content and grants nothing by itself.
 *
 * @public
 */
export const MediaHash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)).pipe(Schema.brand("MediaHash"))
export type MediaHash = typeof MediaHash.Type

/**
 * Why a store refused a put or a get: no bytes (`empty`), more than its bound (`size`), a value that is no byte array
 * of its own (`bytes`: a proxy, a buffer handed away), or a key that is no `MediaHash` (`key`).
 *
 * @public
 */
export const MediaRefusedBecause = Schema.Literals(["empty", "size", "bytes", "key"])
export type MediaRefusedBecause = typeof MediaRefusedBecause.Type

/**
 * A store refused a put or a get, and says why in words (`message`): a refused put keeps nothing, a refused key is
 * never looked for.
 *
 * @public
 */
export class MediaRefused extends Schema.TaggedError<MediaRefused>()("MediaRefused", {
  reason: MediaRefusedBecause,
  message: Schema.String,
}) {}

/**
 * The medium that holds the bytes failed: a folder that cannot be read or written, a store of another layout. `cause`,
 * when there is one, is the failure itself.
 *
 * @public
 */
export class MediaUnavailable extends Schema.TaggedError<MediaUnavailable>()("MediaUnavailable", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/**
 * What a store holds under `hash` is not the bytes of that hash (a file cut short or changed on the disk): a get never
 * gives them as if they were, and never says nothing is there. A put of the right bytes repairs it.
 *
 * @public
 */
export class MediaDamaged extends Schema.TaggedError<MediaDamaged>()("MediaDamaged", {
  hash: MediaHash,
  message: Schema.String,
}) {}

/**
 * The most characters of an attached file's name shown in a missing-media host note.
 *
 * @public
 */
export const MISSING_MEDIA_NAME_SHOWN = 80

/**
 * One file or image attached to a user's message in a conversation, referenced by its `MediaHash` in `MediaStore` so
 * the journal keeps only the hash, media type and optional file name, never the raw bytes.
 *
 * @public
 */
export const MediaAttachment = Schema.Struct({
  hash: MediaHash,
  mediaType: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
  fileName: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(255))),
})
export type MediaAttachment = typeof MediaAttachment.Type

/**
 * The data of `plugin.media.attached`: one or more files attached to a user's message (`forSeq` when attached to a
 * specific `conversation.user.message` record, or bound to the next user message in the same turn when omitted).
 *
 * @public
 */
export const MediaAttachedData = Schema.Struct({
  attachments: Schema.Array(MediaAttachment).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  forSeq: Schema.optionalKey(Seq),
})
export type MediaAttachedData = typeof MediaAttachedData.Type

/**
 * `plugin.media.attached`: records `MediaStore` hashes attached to a user's message without storing the bytes in the
 * journal. Skippable so readers and memories that do not resolve media pass over it unchanged.
 *
 * @public
 */
export const mediaAttachedEvent: StoredDefinition<MediaAttachedData> = storedEvent("media", "attached", {
  data: MediaAttachedData,
  skippable: true,
  tags: ["media.attached"],
})
