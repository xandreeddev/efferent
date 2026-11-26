# ADR 0039: A browser follows a session's records over a feed

- **Status:** accepted, 26 November 2026
- **Applies to:** `@xandreed/sdk` (new: `Feed`, `FeedProjection`, `FeedFramesOptions`, `FeedFailure`, `SsePeer`,
  `FeedEvent`, `FeedData`, `FeedPayload`, `FeedRecord`, `FeedLive`, `FeedReady`, `FeedHeartbeat`, `FeedFrame`,
  `FeedRefused`, `FeedRefusedBecause`, `FeedPayloadInvalid`, `ssePreamble`, `LIVE_HELD`, `FEED_PAGE`, `encodeSse`,
  `payloadOf`, `afterOf`, `statusOf`, `ownedJournal`, `serveSse`, `feedConformance`, `FeedSubject`, `feed`, `FeedOptions`, `FEED_TIMING`),
  `@xandreed/sdk/node` (new: `sseNodePeer`, `SseNodePeerOptions`, `SSE_HEADERS`, `SseContentEncoding`,
  `sseContentEncodingOf`)
- **Amends:** ADR 0036 (its row for `@xandreed/plugin-render`: the feed's SSE transport has returned, as
  `no-longer-published` says)
- **Skill:** `kernel-architecture` loads this record before an architectural change

## Context

The old engine's render plugin had a feed: a journal's records after a cursor, each through a host's projection, as
Server-Sent Events, with a ready frame, heartbeats and adaptive polling, over a tail port of its own. It went with the
old engine (ADR 0036), and the kernel had no way for a browser to follow a session: a host that renders its own HTML
patches and streams them to a page had to keep the old package or write the feed itself.

The kernel already holds everything such a feed reads. The journal is the truth and is read from a place
(`JournalStorage.read(id, from)`); every stored record is announced on `Core` after it is stored; a session's header
names its owner. What a page draws from a record is the host's, not the kernel's (ADR 0009 keeps views for the
kernel's own tools). So the feed is a contract over those, and the drawing stays the host's.

## Decision

### The contract (`contracts/feed`, key `@xandreed/sdk/Feed`)

- **`frames(session, owner, after, project, options?)` is a stream of frames.** A `FeedRecord` for each stored record
  after `after` (a `Seq`), in the journal's order, once, with no gap, through the host's `project`; one `FeedReady`
  once the records the journal held at the first read are out, sent `FEED_PAGE` (500) at a time; then each record
  stored after; a `FeedHeartbeat` when the feed has sent nothing, no record and no live frame, for the heartbeat
  interval. `names` limits the records the projection is given; the cursor passes every record.
- **The owner is checked against the journal's header before any frame.** The first read gives the header with the
  records, so it is the check: another owner's session (`NotOwner`) and one that does not exist (`Missing`) are
  `FeedRefused`, the stream's failure before it sends anything. Every later read checks it again, at no cost. The
  kernel compares the owner it is given; who the person is, is the host's sign-in.
- **A record's `seq` is the SSE `id`.** A browser sends it back as `Last-Event-ID` on a reconnect, `afterOf` reads it,
  and the host passes it as `after`. A stream that ends after the plugin's longest duration loses nothing: the client
  comes back from its cursor.
- **The projection is the host's, an Effect, given the whole record.** It gets core's `StoredEvent`, the envelope's
  message included (a conversation record's text is there), and gives a payload or none. Its failure and what it
  needs are its own, in the stream's type: a host renders HTML in it, reads a store of its own, or fails in its own
  words. `payloadOf(schema)` makes a payload from the host's schema without a cast.
- **Live frames carry no `id`.** `FeedLive` is what the journal never stores (a reply as it streams, a preview). A
  host gives them as a stream (`live`); the feed follows it once the owner check passed, before it projects the
  records the client has not had, so nothing of another owner's is ever pulled; it holds what comes (at most
  `LIVE_HELD`, then it pulls no more until the client takes some) and sends each after the ready frame. A live
  frame never moves a client's cursor, so a client that reconnects gets only what the journal kept. The kernel
  makes no live frame of its own: what a host says live, and how, is the host's (a host whose writes and feed run in
  different processes brings its own stream).
- **What a frame is on the wire is fixed and pure** (`encodeSse`, `ssePreamble`), and loads in a browser: a record is
  `id`, `event`, `data`; a live frame `event`, `data`; ready `event: ready`; a heartbeat a comment. An event name is a
  `FeedEvent`, which holds no CR, LF or NUL and is never `ready`, so no name a host gives adds a field to a block; the
  stock feed checks each projected payload and live frame against the schema, and one no feed can send fails it
  (`FeedPayloadInvalid`) rather than reaching the wire.
- **`serveSse(frames, peer)` serves one client over an `SsePeer`** (write, closed, end, refuse), the server's own, and
  always ends its response. It writes nothing before the first frame, so a feed that fails before it is answered with
  a status alone (`statusOf`: 403 for a refusal, missing and another owner's alike; 503 for a store that cannot be
  reached; 500 otherwise), never a stream a browser would reconnect to; one that fails after it ends the response.
  Either way the failure is the call's, for the host to log. A client that leaves stops it, and is never ended. A host that writes something of its own between the preamble and
  the frames writes it to the peer itself, with `ssePreamble` and `encodeSse`.
- **`ownedJournal(session, owner, from?)`** is the feed's check as a read: a host that starts a page from a fold of the
  journal (a snapshot) or pages through history reads it with the same refusal, folds it itself, and follows the feed
  from the journal's last `seq`.
- **A kit** (`feedConformance`, `FeedSubject`: a feed and the sessions over its store): `resume`, `order`, `names`,
  `live`, `owner`, `heartbeat`, `later`, each failed alone by a careless feed written for it.

### The plugin (`plugins/feed`, `feed(options)`)

- **It reads the journal from the cursor on, and wakes on `Core`.** Each read is `JournalStorage.read(id, after + 1)`
  (the read is from a place, inclusive; the cursor is the last place sent). A wake is a stored announcement of that
  session on `Core.events`, kept in a sliding queue of one, so a signal that came during a read ends the next wait at
  once. The feed follows the announcements before its first read: a record stored while it reads is announced to it,
  and nothing stored between a read and the next wait is missed (a test stores a record inside the first read, with
  polls a minute apart, and the record comes at once; it fails when the order is swapped).
- **It polls between announcements.** A record another process stored is announced in that process, never here:
  the poll (`pollMs`, 250, doubling while nothing comes up to `maxPollMs`, 2,000) brings it. `heartbeatMs` (15,000)
  and `maxDurationMs` (300,000) close the list; options that are none, and a `maxPollMs` over `heartbeatMs`, die
  where the layer is built (refused, not clamped: a host that asks for a poll slower than its heartbeat has made a
  mistake worth hearing of).
- **A heartbeat comes due on time.** Each wait is the poll's, cut short when a heartbeat comes due (the last frame of
  any kind, a live one included, and `heartbeatMs`) or the feed's time ends (`nextWaitMs`), so a heartbeat comes
  `heartbeatMs` after the last frame and never at the next poll after it (a test on Effect's test clock).
- **A long catch-up streams in pages.** The records a read finds are projected and sent `FEED_PAGE` at a time, the
  next page once the client took the last. `JournalStorage.read` has no limit, so the read itself is still whole.
- **It reads and never writes**, runs no turn, and needs `JournalStorage` and `Core`, nothing else.

### The Node entry (`node/feed-sse`, `sseNodePeer`)

- **An `SsePeer` over a `node:http` response.** The status and headers (`SSE_HEADERS`, then the host's) are written
  with the first chunk, never before; `refuse(status)` answers a response nothing was written to with the status
  alone. The client has gone when the response closes (Node) or its socket does (Bun, which never closes a response
  whose client left); a pipelined response that has no socket yet has not gone, and listens on the socket it is
  given. Its listeners come off when the response finishes, so a socket kept alive keeps none. A write the client has
  not taken within `writeTimeout` drops it.
- **Compressed when the request asks.** Given the request's `Accept-Encoding`, it sends Brotli when the client takes
  it, else gzip, else nothing (`sseContentEncodingOf`), each write flushed so every frame reaches the client as it is
  written.

### Left out

- **A snapshot fold for a cold client**, and any projection of live events: what a page starts from, and what it
  makes of what a host says live, are the host's (it reads with `ownedJournal` and sends its fold as a record frame
  at the journal's last `seq`). The old plugin's `snapshot` option and its kit `foldEqualsReplay` are not ported.
- **WebSocket.** One transport, SSE: a browser's `EventSource` reconnects with `Last-Event-ID` by itself.
- **`contracts/render`** (ADR 0009) is unchanged: its views are the kernel's own tools' records, and a host's
  projection may draw them like any other.

## Consequences

- A host streams a session to a browser with three calls: `Feed.frames`, `sseNodePeer`, `serveSse`. A reload, a second
  tab and a dropped connection draw from the same records.
- A feed served with `serveSse` ends its response on every outcome, a refusal with a 403 and nothing of a stream; a
  host that writes its own preamble first answers a refusal on a stream that has begun.
- The stock durable journals take their store for one process (ADR 0024), so a feed in another process than the
  writer's needs a store a second process can read; the poll is there for such a store.
- The kernel's journal format and records are unchanged: the feed reads what is there.

## What would reopen this

- A host that needs the kernel to fold a journal for a cold client the same way for every client, or a browser
  client that needs a transport other than SSE.
- A store many processes write, whose announcements reach every process: the poll could then go.
