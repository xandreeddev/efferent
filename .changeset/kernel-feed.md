---
"@xandreed/sdk": minor
---

A feed of a session's records for a browser (ADR 0039): `Feed.frames(session, owner, after, project, { names?, live? })` checks the journal's header against `owner` before any frame (`FeedRefused`), then sends every record after the cursor once, in order, through the host's projection, as a frame whose `seq` is the SSE id, a ready frame, the records stored after, heartbeats, and the host's live frames with no id. With it come `encodeSse`, `ssePreamble`, `payloadOf`, `afterOf`, `ownedJournal`, `serveSse`, the kit `feedConformance`, the stock plugin `feed(options)`, which wakes on the session's announcements and polls between them, and on `@xandreed/sdk/node` `sseNodePeer`, an SSE peer over a `node:http` response, compressed by `Accept-Encoding`.
