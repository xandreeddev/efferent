import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Agent, createServer, get } from "node:http"
import type { IncomingMessage, Server, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { createBrotliDecompress, createGunzip } from "node:zlib"
import { Context, Deferred, Effect, Layer, Option, Schema, Scope, Exit } from "effect"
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
      yield* serveSse(feed.frames(session, owner, after, project), peer).pipe(
        // Refused before its first frame: nothing was written, so the host answers the response its own way.
        Effect.catchTag("FeedRefused", () => Effect.sync(() => { response.writeHead(403).end() })),
        Effect.catch((failure) => Effect.logWarning("the feed ended", failure)),
      )
    })
  }
  // #endregion serve
  server = createServer((request, response) => {
    Effect.runFork(serve(request, response).pipe(Effect.ensuring(Effect.suspend(() => Option.match(Option.fromNullishOr(served.get(String(request.headers["x-request"]))), {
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

  test("another owner's feed is refused before anything is written: the host answers 403", async () => {
    const got = await ask({ "x-user": "someone-else" }, "")
    expect(got.status).toBe(403)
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

describe("a socket kept alive across responses", () => {
  test("keeps no listener of a response that ended, however many came before", async () => {
    const counts: Array<number> = []
    const peerServer = createServer((_request, response) => {
      Effect.runFork(Effect.gen(function* () {
        const peer = yield* sseNodePeer(response, { acceptEncoding: "gzip" })
        yield* Effect.forkChild(peer.closed)
        yield* peer.write("event: ready\ndata: {}\n\n")
        yield* peer.end
        counts.push(response.socket?.listenerCount("close") ?? -1)
      }))
    })
    await new Promise<void>((resolve) => peerServer.listen(0, "127.0.0.1", () => resolve()))
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    const one = () => new Promise<void>((resolve, reject) => {
      get({ host: "127.0.0.1", port: (peerServer.address() as AddressInfo).port, path: "/", agent }, (response) => {
        response.resume()
        response.on("end", () => resolve())
      }).on("error", reject)
    })
    for (let i = 0; i < 5; i++) await one()
    agent.destroy()
    peerServer.closeAllConnections()
    await new Promise<void>((resolve) => peerServer.close(() => resolve()))
    expect(counts.length).toBe(5)
    expect(new Set(counts).size).toBe(1)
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
