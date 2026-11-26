---
"@xandreed/core": minor
"@xandreed/sdk": minor
---

A session takes notes beside its turns (ADR 0040): `Sessions.note(id, decide)` is a check-then-append outside any turn, allowed whether a turn is open or not, and `OpenSession.transact(decide)` (with `RunningTurn.transact`) is the same inside a turn. A conflict calls `decide` again, eight times at most, then `SessionRefused` `Contended`. The session plugin's open turn stores its writes, its claim and its end after a note that took their place, and `recover` does the same. A hand-written `Sessions` must add `note`, and a hand-written `OpenSession` or `RunningTurn` `transact`. The journal format is unchanged.
