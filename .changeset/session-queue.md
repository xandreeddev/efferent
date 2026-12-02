---
"@xandreed/core": minor
"@xandreed/sdk": minor
---

A session keeps a stored queue of input, durable across processes (ADR 0042): `enqueue` notes `plugin.queue.queued` under a host's id (a retry stores nothing; other content is `QueueConflict`; a full queue `QueueFull`; a blank text, or one over `INPUT_LIMIT`, `QueueRefused`), and the open turn takes it, as a steer between steps (`takeSteers`, never between a tool call and its result) or as its first message (`takeNext`), by storing the person's message as a `conversation.user.message` whose new optional key `queued` names it. The journal format is unchanged.
