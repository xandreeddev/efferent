---
"@xandreed/core": minor
"@xandreed/sdk": minor
---

A turn's claim expires (ADR 0044): `sessions({ claim: { holdFor } })` holds each turn's session for `holdFor`, counted from its start's `at` by the store's clock, and records the hold in the start (`core.session.turn.started`'s optional `holdFor`), by which every instance judges the turn; a start with none never expires. Past it, the next `open`, `turn` or `note` of the session, on any instance built with a claim, closes the turn as `Abandoned` and goes on, and the holder's next write is refused while its `closed` completes; a body that returns past it ends `Abandoned`. Each write of the turn is asked of the store `before` the deadline (`AppendOptions`, refused as `PastDeadline` in the step that would store it), so nothing but the end is stored past it. A turn's writes do not renew it. The storage kit checks the deadline (`deadline`), and the sessions kit the claim (`expiry-held`, `expiry`, `expiry-write`) for a subject that sets `claims`, passing time through the store it hands the plugin.
