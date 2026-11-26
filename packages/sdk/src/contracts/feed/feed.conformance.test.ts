import { describe, expect, test } from "bun:test"
import { Context, Effect, Layer, Stream } from "effect"
import { kernel, Seq, Sessions } from "@xandreed/core"
import { inProcessJournal } from "../../plugins/journal-in-process/journal.adapter.js"
import { feed } from "../../plugins/feed/feed.adapter.js"
import { sessions } from "../../plugins/session/sessions.adapter.js"
import { FeedReady, FeedRecord } from "./feed.entity.js"
import type { FeedFrame } from "./feed.entity.js"
import { feedConformance } from "./feed.conformance.js"
import { Feed } from "./feed.port.js"

type FeedShape = Context.Service.Shape<typeof Feed>
type Frames = FeedShape["frames"]

/** A feed made careless by `wrap`, over the stock feed and its stack. */
const subject = (wrap: (real: FeedShape) => Frames = (real) => real.frames) => ({
  open: Effect.map(Effect.orDie(Layer.build(feed({ pollMs: 10, maxPollMs: 40, heartbeatMs: 120 }).pipe(
    Layer.provideMerge(sessions()), Layer.provideMerge(inProcessJournal()), Layer.provideMerge(kernel()),
  ))), (built) => ({ feed: Feed.of({ frames: wrap(Context.get(built, Feed)) }), sessions: Context.get(built, Sessions) })),
  waitMs: 1_000,
})

/** The checks a subject fails, by id. */
const failing = async (wrap?: (real: FeedShape) => Frames) => {
  const failed: Array<string> = []
  for (const check of feedConformance(subject(wrap))) {
    const exit = await Effect.runPromise(Effect.exit(check.run))
    if (exit._tag === "Failure") failed.push(check.id)
  }
  return failed
}

/** A stream that keeps frames by what came before them, each run with a state of its own. */
const keeping = <E, R>(frames: Stream.Stream<FeedFrame, E, R>, keep: (frame: FeedFrame, readySeen: boolean) => boolean) => Stream.suspend(() => {
  let readySeen = false
  return frames.pipe(Stream.filter((frame) => {
    const kept = keep(frame, readySeen)
    readySeen = readySeen || frame._tag === "FeedReady"
    return kept
  }))
})

const careless: ReadonlyArray<readonly [string, string, (real: FeedShape) => Frames]> = [
  ["resume", "reads from the start whatever the cursor", (real) => (session, owner, _after, project, options) => real.frames(session, owner, Seq.make(0), project, options)],
  ["order", "sends a record twice", (real) => (session, owner, after, project, options) =>
    real.frames(session, owner, after, project, options).pipe(Stream.flatMap((frame) => (frame._tag === "FeedRecord" && frame.seq === 10 ? Stream.make(frame, frame) : Stream.make(frame))))],
  ["names", "projects every record whatever names it is asked for", (real) => (session, owner, after, project, options) =>
    real.frames(session, owner, after, project, options?.live === undefined ? {} : { live: options.live })],
  ["live", "sends live frames before it caught up", (real) => (session, owner, after, project, options) =>
    options?.live === undefined ? real.frames(session, owner, after, project, options) : Stream.concat(Stream.take(options.live, 2), real.frames(session, owner, after, project, {}))],
  ["live", "sends live frames as records", (real) => (session, owner, after, project, options) =>
    options?.live === undefined ? real.frames(session, owner, after, project, options) : Stream.merge(
      real.frames(session, owner, after, project, {}),
      options.live.pipe(Stream.map((live) => FeedRecord.make({ seq: Seq.make(0), event: live.event, data: live.data }))),
    )],
  ["live", "gives live frames a seq", (real) => (session, owner, after, project, options) =>
    real.frames(session, owner, after, project, options).pipe(Stream.map((frame) => (frame._tag === "FeedLive" ? { ...frame, seq: Seq.make(0) } : frame)))],
  ["owner", "sends a refused feed's frames as if it were caught up", (real) => (session, owner, after, project, options) =>
    real.frames(session, owner, after, project, options).pipe(Stream.catchTag("FeedRefused", () => Stream.concat(Stream.make(FeedReady.make({})), Stream.never)))],
  ["heartbeat", "never sends a heartbeat", (real) => (session, owner, after, project, options) =>
    real.frames(session, owner, after, project, options).pipe(Stream.filter((frame) => frame._tag !== "FeedHeartbeat"))],
  ["later", "sends nothing stored after it caught up", (real) => (session, owner, after, project, options) =>
    keeping(real.frames(session, owner, after, project, options), (frame, readySeen) => !(readySeen && frame._tag === "FeedRecord"))],
]

describe("feedConformance", () => {
  test("its checks are the documented list", () => {
    expect(feedConformance(subject()).map((check) => check.id)).toEqual(["resume", "order", "names", "live", "owner", "heartbeat", "later"])
  })

  test("the stock feed passes every check", async () => {
    expect(await failing()).toEqual([])
  })

  for (const [id, what, wrap] of careless) {
    test(`a feed that ${what} fails ${id} alone`, async () => {
      expect(await failing(wrap)).toEqual([id])
    })
  }
})
