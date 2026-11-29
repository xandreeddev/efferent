---
"@xandreed/core": minor
"@xandreed/sdk": minor
---

A stopped turn says why (ADR 0041, amended): `TurnStop` is `cancelled`, `expired`, `recovered` or `closing`. `OpenSession.closed` and `RunningTurn.closed` complete with it instead of the end's outcome (breaking: read the cause, not the outcome's tag), and a refusal of the stopped turn is `NoOpenTurn` carrying it as `stop`, with `began` for `turn`'s caller (whether its body ran). `stopOf(error)` reads both off any failure. A held turn is told `closing` as its plugin begins to close. An expiry's end is `Abandoned` marked `expired`, an optional key, so a holder tells it from a recovery's; an expiry stops a body `turn` runs, as a cancel does. The sessions kit checks each cause (`stop-cancelled`, `stop-recovered`, `stop-expired`, `stop-closing`; `SessionsSubject.closes`).
