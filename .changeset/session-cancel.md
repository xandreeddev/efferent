---
"@xandreed/core": minor
"@xandreed/sdk": minor
---

A turn is cancelled through its journal, whoever holds it (ADR 0041): `Sessions.cancel(id, turn)` stores its end as `Interrupted` marked `cancelled: true` and gives true, or false for a turn not open; `OpenSession.closed` (and `RunningTurn.closed`) completes once someone other than the turn's scope closed it, at once for a cancel of the same plugin and at the holder's next write otherwise. A cancel returns once the session is free, but one asked inside the announcement of one of the turn's records, which returns once the end is stored. The session plugin's `closeWait` bounds a turn's whole close, not each of its waits. The journal format is unchanged. A hand-written `Sessions` must add `cancel`, and a hand-written `OpenSession` or `RunningTurn` `closed`.
