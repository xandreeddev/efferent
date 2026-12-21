import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { createServer, get } from "node:http"
import type { IncomingMessage, Server, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { createBrotliDecompress, createGunzip } from "node:zlib"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Schema, Scope } from "effect"
import { assistantMessage, kernel, messageOf, Owner, Seq, Sessions, userMessage } from "@xandreed/core"
import type { SessionId } from "@xandreed/core"
import { messageText } from "../../contracts/memory/memory.entity.functions.js"
import { afterOf, payloadOf } from "../../contracts/feed/feed.entity.functions.js"
import type { FeedPayloadInvalid } from "../../contracts/feed/feed.entity.js"
import { Feed } from "../../contracts/feed/feed.port.js"
import type { FeedProjection } from "../../contracts/feed/feed.port.js"
import { serveSse } from "../../contracts/feed/feed.usecase.js"
import { feed as feedLayer } from "../../plugins/feed/feed.adapter.js"
import { inProcessJournal } from "../../plugins/journal-in-process/journal.adapter.js"
import { sessions } from "../../plugins/session/sessions.adapter.js"
import { sseNodePeer } from "./sse-node-peer.adapter.js"
import { sseContentEncodingOf } from "./sse-node-peer.entity.functions.js"

const scope = Effect.runSync(Scope.make())
let server: Server
let port = 0
let session: SessionId
/** Settled when a request's serving has returned, by the request's `x-request` header. */
const served = new Map<string, Deferred.Deferred<void>>()

beforeAll(async () => {
  const built = await Effect.runPromise(Layer.buildWithScope(
    feedLayer({ pollMs: 10, maxPollMs: 40, heartbeatMs: 60_000 }).pipe(Layer.provideMerge(sessions()), Layer.provideMerge(inProcessJournal()), Layer.provideMerge(kernel())),
    scope,
  ))
  const feed = Context.get(built, Feed)
  const all = Context.get(built, Sessions)
  session = await Effect.runPromise(all.create({ owner: "ana" }))
  // Records 1 to 4: the turn's start, the message, the answer, the turn's end.
  await Effect.runPromise(all.turn(session, (open) => Effect.andThen(open.append(userMessage("Hello")), open.append(assistantMessage("Hi, Ana.")))))
  // #region serve
  // What the client draws: each message's text, under its record's name; any other record passes.
  const text = payloadOf(Schema.Struct({ text: Schema.String }))
  const project: FeedProjection<FeedPayloadInvalid> = (record) => Option.match(messageOf(record), {
    onNone: () => Effect.succeedNone,
    onSome: (message) => Effect.map(text(record.name, { text: messageText(message) }), Option.some),
  })

  /** One request: the conversation's feed for the person the host signed in, from where their browser was. */
  const serve = (request: IncomingMessage, response: ServerResponse) => {
    // Where the client was: the last record it got, which a browser sends back as Last-Event-ID when it reconnects.
    const after = Option.getOrElse(afterOf(request.headers["last-event-id"]), () => Seq.make(0))
    const owner = Owner.make(String(request.headers["x-user"]))      // the host's own sign-in: the feed checks the owner it is given
    return Effect.gen(function* () {
      const peer = yield* sseNodePeer(response, { acceptEncoding: request.headers["accept-encoding"] ?? "" })
      // The response is ended however the feed ends: refused before its first frame with a 403, failed with a 500.
      yield* serveSse(feed.frames(session, owner, after, project), peer).pipe(
        Effect.catch((failure) => Effect.logWarning("the feed ended", failure)),
      )
    })
  }
  // #endregion serve
  /** A projection that fails on the answer, while the client catches up. */
  const failing: FeedProjection<string> = (record) => (record.seq === 3 ? Effect.fail("the answer could not be drawn") : project(record).pipe(Effect.mapError((error) => error.message)))
  const broken = (response: ServerResponse) => Effect.flatMap(sseNodePeer(response), (peer) =>
    serveSse(feed.frames(session, Owner.make("ana"), Seq.make(0), failing), peer).pipe(Effect.catch((failure) => Effect.logDebug("the feed failed", failure))))
  server = createServer((request, response) => {
    Effect.runFork((request.headers["x-break"] === undefined ? serve(request, response) : broken(response)).pipe(Effect.ensuring(Effect.suspend(() => Option.match(Option.fromNullishOr(served.get(String(request.headers["x-request"]))), {
      onNone: () => Effect.void,
      onSome: (done) => Deferred.succeed(done, undefined),
    })))))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await Effect.runPromise(Scope.close(scope, Exit.void))
})

interface Asked {
  readonly status: number
  readonly headers: IncomingMessage["headers"]
  /** The text read until it held `until`, decompressed as the response says. */
  readonly text: string
}

/** A request to the feed, read until its text holds `until`, then left. */
const ask = (headers: Record<string, string>, until: string, request = "plain"): Promise<Asked> => new Promise((resolve, reject) => {
  const sent = get({ host: "127.0.0.1", port, path: "/feed", headers: { "x-request": request, ...headers } }, (response) => {
    const coding = response.headers["content-encoding"]
    const body = coding === "br" ? response.pipe(createBrotliDecompress()) : coding === "gzip" ? response.pipe(createGunzip()) : response
    let text = ""
    const finish = () => {
      clearTimeout(timer)
      sent.destroy()
      resolve({ status: response.statusCode ?? 0, headers: response.headers, text })
    }
    const timer = setTimeout(() => {
      sent.destroy()
      reject(new Error(`no ${JSON.stringify(until)} within 3 seconds, read ${JSON.stringify(text)}`))
    }, 3_000)
    body.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8")
      if (until.length > 0 && text.includes(until)) finish()
    })
    body.on("end", finish)
    body.on("error", () => undefined)
  })
  sent.on("error", () => undefined)
})

const answer = `id: 3\nevent: conversation.assistant.message\ndata: {"text":"Hi, Ana."}\n\n`
const ready = "event: ready\ndata: {}\n\n"

describe("sseNodePeer and serveSse over node:http", () => {
  test("a client that names its last record gets what came after it, then ready", async () => {
    const got = await ask({ "x-user": "ana", "last-event-id": "2" }, ready)
    expect(got.status).toBe(200)
    expect(got.headers["content-type"]).toBe("text/event-stream; charset=utf-8")
    expect(got.headers["cache-control"]).toBe("no-store")
    expect(got.headers["content-encoding"]).toBeUndefined()
    expect(got.text).toBe(`retry: 1000\n\n${answer}${ready}`)
  })

  test("a client with no cursor gets the whole journal", async () => {
    const got = await ask({ "x-user": "ana" }, ready)
    expect(got.text).toBe(`retry: 1000\n\nid: 2\nevent: conversation.user.message\ndata: {"text":"Hello"}\n\n${answer}${ready}`)
  })

  test("another owner's feed is answered 403 and ended, with nothing of a stream written", async () => {
    const got = await ask({ "x-user": "someone-else" }, "")
    expect(got.status).toBe(403)
    expect(got.headers["content-type"]).toBeUndefined()
    expect(got.text).toBe("")
  })

  test("a projection that fails while the client catches up ends the response with a 500, never leaving it open", async () => {
    const got = await ask({ "x-break": "yes" }, "")
    expect(got.status).toBe(500)
    expect(got.headers["content-type"]).toBeUndefined()
    expect(got.text).toBe("")
  })

  test("gzip and Brotli, each frame flushed as it is written", async () => {
    for (const coding of ["gzip", "br"] as const) {
      const got = await ask({ "x-user": "ana", "last-event-id": "2", "accept-encoding": coding }, ready)
      expect(got.headers["content-encoding"]).toBe(coding)
      expect(got.headers["vary"]).toBe("accept-encoding")
      expect(got.text).toBe(`retry: 1000\n\n${answer}${ready}`)
    }
  })

  test("a client that leaves stops the serving", async () => {
    const done = Effect.runSync(Deferred.make<void>())
    served.set("leaving", done)
    await ask({ "x-user": "ana" }, ready, "leaving")
    const stopped = await Effect.runPromise(Deferred.await(done).pipe(Effect.timeoutOption("2 seconds")))
    expect(Option.isSome(stopped)).toBe(true)
  })
})

/**
 * A response as `sseNodePeer` uses one, on a socket the test holds: it finishes without closing, as Bun's does, so a
 * listener left on the socket stays there; and it may have no socket yet, as a pipelined response waiting its turn.
 */
class FakeResponse extends EventEmitter {
  closed = false
  writableFinished = false
  socket: EventEmitter | null
  readonly written: Array<string> = []
  status = 0
  constructor(socket: EventEmitter | null) {
    super()
    this.socket = socket
  }
  writeHead(status: number) {
    this.status = status
    return this
  }
  write(chunk: string | Uint8Array, taken?: unknown) {
    this.written.push(String(chunk))
    if (typeof taken === "function") taken()
    return true
  }
  end() {
    this.writableFinished = true
    this.emit("finish")
    return this
  }
  destroy() {
    this.closed = true
    this.emit("close")
  }
}

describe("sseNodePeer's client", () => {
  test("a response that ended leaves no listener on a socket kept alive for the next request", async () => {
    const socket = Object.assign(new EventEmitter(), { destroyed: false })
    const response = new FakeResponse(socket)
    // Compressed, so the compressor listens for the client too; nobody waits on `closed`, as a host that serves to the end.
    await Effect.runPromise(Effect.flatMap(sseNodePeer(response as never, { acceptEncoding: "gzip" }), (peer) =>
      Effect.andThen(peer.write("event: ready\ndata: {}\n\n"), peer.end)))
    expect(response.writableFinished).toBe(true)
    expect(socket.listenerCount("close")).toBe(0)
  })

  test("a pipelined response with no socket yet has not left; it leaves when the socket it is given closes", async () => {
    const response = new FakeResponse(null)
    const got = await Effect.runPromise(Effect.gen(function* () {
      const peer = yield* sseNodePeer(response as never)
      const leaving = yield* Effect.forkChild(peer.closed)
      const early = yield* Fiber.join(leaving).pipe(Effect.timeoutOption("50 millis"))
      const socket = Object.assign(new EventEmitter(), { destroyed: false })
      response.socket = socket
      response.emit("socket", socket)
      socket.emit("close")
      const late = yield* Fiber.join(leaving).pipe(Effect.timeoutOption("1 second"))
      return { early: Option.isSome(early), late: Option.isSome(late) }
    }))
    expect(got).toEqual({ early: false, late: true })
  })

  test("a response nothing was written to is refused with its status alone", async () => {
    const response = new FakeResponse(Object.assign(new EventEmitter(), { destroyed: false }))
    await Effect.runPromise(Effect.flatMap(sseNodePeer(response as never), (peer) => peer.refuse(503)))
    expect({ status: response.status, written: response.written, finished: response.writableFinished }).toEqual({ status: 503, written: [], finished: true })
  })

  test("a refusal ends the response once so a later end or write never sends headers again, and Vary merges case-insensitively", async () => {
    let heads = 0
    let doubleHead = false
    const headersSeen: Array<Record<string, string>> = []
    class StrictResponse extends FakeResponse {
      override writeHead(status: number, headers?: Record<string, string>) {
        heads += 1
        if (heads > 1) doubleHead = true
        if (headers !== undefined) headersSeen.push(headers)
        return super.writeHead(status)
      }
    }
    const refused = new StrictResponse(Object.assign(new EventEmitter(), { destroyed: false }))
    await Effect.runPromise(Effect.flatMap(sseNodePeer(refused as never), (peer) =>
      Effect.andThen(peer.refuse(403), Effect.andThen(peer.write("data: {}\n\n"), peer.end))))
    expect({ heads, doubleHead, status: refused.status, written: refused.written }).toEqual({ heads: 1, doubleHead: false, status: 403, written: [] })

    heads = 0
    const varied = new StrictResponse(Object.assign(new EventEmitter(), { destroyed: false }))
    await Effect.runPromise(Effect.flatMap(sseNodePeer(varied as never, { acceptEncoding: "gzip", headers: { Vary: "Origin" } }), (peer) =>
      Effect.andThen(peer.write("event: ready\ndata: {}\n\n"), peer.end)))
    expect(headersSeen.at(-1)?.["vary"]).toBe("Origin, accept-encoding")
    expect(headersSeen.at(-1)?.["Vary"]).toBeUndefined()
  })
})

describe("sseContentEncodingOf", () => {
  test("Brotli first, then gzip, by what the client takes", () => {
    expect([
      sseContentEncodingOf("gzip, deflate, br"),
      sseContentEncodingOf("gzip"),
      sseContentEncodingOf("br;q=0, gzip"),
      sseContentEncodingOf("*"),
      sseContentEncodingOf("*, br;q=0"),
      sseContentEncodingOf("br;q=0, gzip;q=0"),
      sseContentEncodingOf("identity"),
      sseContentEncodingOf("br;q=x"),
      sseContentEncodingOf(""),
    ]).toEqual(["br", "gzip", "gzip", "br", "gzip", "identity", "identity", "identity", "identity"])
  })
})
