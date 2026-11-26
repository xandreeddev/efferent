---
"@xandreed/core": minor
"@xandreed/sdk": minor
---

A turn is cancelled through its journal, whoever holds it (ADR 0041): `Sessions.cancel(id, turn)` stores its end as `Interrupted` marked `cancelled: true` and gives true, or false for a turn not open; `OpenSession.closed` (and `RunningTurn.closed`) completes once someone other than the turn's scope closed it, at once for a cancel of the same plugin and at the holder's next write otherwise. The journal format is unchanged. A hand-written `Sessions` must add `cancel`, and a hand-written `OpenSession` or `RunningTurn` `closed`.
