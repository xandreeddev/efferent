---
"@xandreed/core": minor
"@xandreed/sdk": minor
---

A turn's claim expires (ADR 0044): `sessions({ claim: { holdFor } })` holds each turn's session for `holdFor`, counted from its start's `at` by the store's clock. Past it, the next `open`, `turn` or `note` of the session, on any instance over the store, closes the turn as `Abandoned` and goes on, and the holder's next write is refused while its `closed` completes; a body that returns past it ends `Abandoned`. A turn's writes do not renew it. The sessions kit checks it (`expiry-held`, `expiry`, `expiry-write`) for a subject that sets `claims`, passing time through the store it hands the plugin.
