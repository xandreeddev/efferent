import { Schema } from "effect"

/**
 * The content coding of an SSE response: Brotli, gzip, or none.
 *
 * @public
 */
export const SseContentEncoding = Schema.Literals(["br", "gzip", "identity"])
export type SseContentEncoding = typeof SseContentEncoding.Type

/**
 * The headers of every SSE response `sseNodePeer` writes, before the host's own: the type, no caching, a connection
 * kept open, and no buffering by a proxy that reads `x-accel-buffering`.
 *
 * @public
 */
export const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store",
  connection: "keep-alive",
  "x-accel-buffering": "no",
} as const
