import { Effect, Option } from "effect"
import type { Duration } from "effect"
import type { ServerResponse } from "node:http"
import { constants, createBrotliCompress, createGzip } from "node:zlib"
import type { SsePeer } from "../../contracts/feed/feed.port.js"
import { SSE_HEADERS } from "./sse-node-peer.entity.js"
import type { SseContentEncoding } from "./sse-node-peer.entity.js"
import { sseContentEncodingOf } from "./sse-node-peer.entity.functions.js"

/**
 * What `sseNodePeer` is given beside the response: `headers`, the host's own, written after `SSE_HEADERS`;
 * `writeTimeout`, how long a write may wait for the client before the client is dropped (2 seconds); and
 * `acceptEncoding`, the request's `Accept-Encoding`, given to send the response compressed when the client takes it.
 *
 * @public
 */
export interface SseNodePeerOptions {
  readonly headers?: Readonly<Record<string, string>>
  readonly writeTimeout?: Duration.Input
  readonly acceptEncoding?: string
}

/** Where the peer writes: the response itself, or a compressor piped into it. */
interface ResponseSink {
  readonly encoding: SseContentEncoding
  /** Write a chunk, and call `taken` once it has left for the response (compressed and flushed, when compressing). */
  readonly write: (chunk: string, taken: () => void) => void
  readonly end: () => void
  readonly destroy: () => void
}

/** Whether the client has gone: the response closed, or its socket did (Bun closes the socket and not the response). */
const gone = (response: ServerResponse): boolean => response.closed || response.socket === null || response.socket.destroyed

/**
 * Call `leave` once the client goes: on the response's `close` (Node) or its socket's (Bun, which never closes a
 * response whose client left). Gives what takes the listeners off. Both come off when either fires or the response
 * finishes, so a socket kept alive for the next request keeps no listener of this one.
 */
const onLeave = (response: ServerResponse, leave: () => void): (() => void) => {
  const socket = response.socket
  const off = () => {
    response.off("close", fire)
    response.off("finish", off)
    socket?.off("close", fire)
  }
  const fire = () => {
    off()
    leave()
  }
  response.once("close", fire)
  response.once("finish", off)
  socket?.once("close", fire)
  return off
}

const identitySink = (response: ServerResponse): ResponseSink => ({
  encoding: "identity",
  write: (chunk, taken) => { response.write(chunk, () => taken()) },
  end: () => { response.end() },
  destroy: () => { response.destroy() },
})

/**
 * A Brotli (text mode, quality 5) or gzip compressor piped into the response, one window for the whole connection,
 * flushed after every write so no frame waits for the next. It is destroyed when the response closes; a compressor
 * that fails drops the client.
 */
const compressedSink = (response: ServerResponse, encoding: "br" | "gzip"): ResponseSink => {
  const compressor = encoding === "br"
    ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT, [constants.BROTLI_PARAM_QUALITY]: 5 } })
    : createGzip()
  const flush = encoding === "br" ? constants.BROTLI_OPERATION_FLUSH : constants.Z_SYNC_FLUSH
  compressor.on("error", () => { response.destroy() })
  onLeave(response, () => { compressor.destroy() })
  compressor.pipe(response)
  return {
    encoding,
    write: (chunk, taken) => {
      compressor.write(chunk)
      compressor.flush(flush, () => taken())
    },
    end: () => { if (!compressor.writableEnded) compressor.end() },
    destroy: () => {
      compressor.destroy()
      response.destroy()
    },
  }
}

/** The headers of a negotiated response: its `content-encoding`, and `accept-encoding` added to the host's `vary`. */
const codingHeaders = (encoding: SseContentEncoding, headers: Readonly<Record<string, string>>): Record<string, string> => ({
  vary: Option.match(Option.fromNullishOr(headers["vary"]), { onNone: () => "accept-encoding", onSome: (vary) => `${vary}, accept-encoding` }),
  ...(encoding === "identity" ? {} : { "content-encoding": encoding }),
})

/** Completes once the response has finished sending, or has closed. */
const settled = (response: ServerResponse) => Effect.callback<void>((resume) => {
  if (response.writableFinished || gone(response)) return resume(Effect.void)
  const done = () => resume(Effect.void)
  response.once("finish", done)
  const off = onLeave(response, done)
  return Effect.sync(() => {
    response.off("finish", done)
    off()
  })
})

/**
 * An SSE peer over a `node:http` response (ADR 0039), for `serveSse` or a host's own serving. The status and the
 * headers (`SSE_HEADERS`, then the host's `headers`) are written with the first chunk, so a feed refused before its
 * first frame leaves the response unwritten, for the host to answer. `closed` completes when the client leaves. A
 * write the client has not taken within `writeTimeout` drops it: the response is destroyed, so `closed` completes and
 * the feed stops. `end` ends the response and waits, as long again, for it to finish.
 *
 * With `acceptEncoding`, the response goes in Brotli when the client takes it, else gzip, else uncompressed
 * (`sseContentEncodingOf`), with `content-encoding` and `vary: accept-encoding`; every write is flushed, so each frame
 * reaches the client as it is written.
 *
 * @public
 */
export const sseNodePeer: (response: ServerResponse, options?: SseNodePeerOptions) => Effect.Effect<SsePeer> = Effect.fnUntraced(function* (response: ServerResponse, options: SseNodePeerOptions = {}) {
  const headers = options.headers ?? {}
  const timeout = options.writeTimeout ?? "2 seconds"
  const encoding = Option.match(Option.fromNullishOr(options.acceptEncoding), { onNone: (): SseContentEncoding => "identity", onSome: sseContentEncodingOf })
  // The head and the sink are made once, by the first write or the end, never before.
  const opened = yield* Effect.cached(Effect.sync((): ResponseSink => {
    const sink = encoding === "identity" ? identitySink(response) : compressedSink(response, encoding)
    const coding = options.acceptEncoding === undefined ? {} : codingHeaders(encoding, headers)
    response.writeHead(200, { ...SSE_HEADERS, ...headers, ...coding })
    return sink
  }))
  const drop = Effect.flatMap(opened, (sink) => Effect.sync(() => { sink.destroy() }))
  return {
    write: (chunk: string) => Effect.flatMap(opened, (sink) => Effect.callback<void>((resume) => {
      sink.write(chunk, () => resume(Effect.void))
    })).pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => drop })),
    closed: Effect.callback<void>((resume) => {
      if (gone(response)) return resume(Effect.void)
      return Effect.sync(onLeave(response, () => resume(Effect.void)))
    }),
    end: Effect.flatMap(opened, (sink) => Effect.sync(() => { sink.end() })).pipe(
      Effect.andThen(settled(response)),
      Effect.timeoutOrElse({ duration: timeout, orElse: () => drop }),
    ),
  }
})
