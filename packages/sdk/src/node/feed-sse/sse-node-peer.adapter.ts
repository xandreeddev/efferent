import { Effect, Option, Ref } from "effect"
import type { Duration } from "effect"
import type { ServerResponse } from "node:http"
import type { Socket } from "node:net"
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

/**
 * Whether the client has gone: the response closed, or its socket did (Bun closes the socket and not the response).
 * A response with no socket yet (one of several requests pipelined on a connection, waiting its turn) has not gone.
 */
const gone = (response: ServerResponse): boolean => response.closed || (response.socket !== null && response.socket.destroyed)

/**
 * Call `leave` once the client goes: on the response's `close` (Node) or its socket's (Bun, which never closes a
 * response whose client left); a response given its socket later (`socket`) listens on it then. Gives what takes the
 * listeners off. They all come off when one fires or the response finishes, so a socket kept alive for the next
 * request keeps no listener of this one.
 */
const onLeave = (response: ServerResponse, leave: () => void): (() => void) => {
  const sockets: Array<Socket> = []
  const listen = (socket: Socket) => {
    sockets.push(socket)
    socket.once("close", fire)
  }
  const off = () => {
    response.off("close", fire)
    response.off("finish", off)
    response.off("socket", listen)
    for (const socket of sockets) socket.off("close", fire)
  }
  const fire = () => {
    off()
    leave()
  }
  response.once("close", fire)
  response.once("finish", off)
  Option.match(Option.fromNullishOr(response.socket), { onNone: () => { response.once("socket", listen) }, onSome: listen })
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

/** Host headers merged with negotiated `content-encoding` and case-insensitive `vary: …, accept-encoding`. */
const mergedResponseHeaders = (
  headers: Readonly<Record<string, string>>,
  acceptEncoding: string | undefined,
  encoding: SseContentEncoding,
): Record<string, string> => {
  if (acceptEncoding === undefined) return { ...SSE_HEADERS, ...headers }
  const out: Record<string, string> = { ...SSE_HEADERS }
  let existingVary: string | undefined
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "vary") existingVary = value
    else out[key] = value
  }
  const hasAccept = existingVary !== undefined && existingVary.split(",").some((part) => part.trim().toLowerCase() === "accept-encoding")
  out["vary"] = existingVary === undefined ? "accept-encoding" : hasAccept ? existingVary : `${existingVary}, accept-encoding`
  if (encoding !== "identity") out["content-encoding"] = encoding
  return out
}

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
 * first frame can still be answered with a status of its own (`refuse`). `closed` completes when the client leaves
 * (a response still waiting for its socket behind another on the same connection has not left). A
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
  // The head and the sink are made once, by the first write or the end, never before; `phase` tracks whether a refusal already ended the response.
  const phase = yield* Ref.make<"Idle" | "Streaming" | "Refused">("Idle")
  const opened = yield* Effect.cached(Effect.sync((): ResponseSink => {
    const sink = encoding === "identity" ? identitySink(response) : compressedSink(response, encoding)
    response.writeHead(200, mergedResponseHeaders(headers, options.acceptEncoding, encoding))
    return sink
  }).pipe(Effect.tap(() => Ref.set(phase, "Streaming"))))
  const drop = Effect.flatMap(opened, (sink) => Effect.sync(() => { sink.destroy() }))
  const endStream = Effect.flatMap(opened, (sink) => Effect.sync(() => { sink.end() })).pipe(
    Effect.andThen(settled(response)),
    Effect.timeoutOrElse({ duration: timeout, orElse: () => drop }),
  )
  const end = Effect.flatMap(Ref.get(phase), (now) => now === "Refused" ? Effect.void : endStream)
  return {
    write: (chunk: string) => Effect.flatMap(Ref.get(phase), (now) => now === "Refused"
      ? Effect.void
      : Effect.flatMap(opened, (sink) => Effect.callback<void>((resume) => {
        sink.write(chunk, () => resume(Effect.void))
      })).pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => drop }))),
    closed: Effect.callback<void>((resume) => {
      if (gone(response)) return resume(Effect.void)
      return Effect.sync(onLeave(response, () => resume(Effect.void)))
    }),
    end,
    // A response nothing was written to is answered with the status alone, kept by no cache, with the host's headers.
    refuse: (status: number) => Effect.flatMap(
      Ref.modify(phase, (now): readonly ["Idle" | "Streaming" | "Refused", "Idle" | "Streaming" | "Refused"] => [now, now === "Idle" ? "Refused" : now]),
      (prior) => prior === "Refused"
        ? Effect.void
        : prior === "Streaming"
          ? endStream
          : Effect.sync(() => {
            response.writeHead(status, { "cache-control": "no-store", ...headers }).end()
          }).pipe(
            Effect.andThen(settled(response)),
            Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.sync(() => { response.destroy() }) }),
          ),
    ),
  }
})
