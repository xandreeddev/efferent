---
"@xandreed/sdk": minor
---

An owned erasure's tombstone records the drop of the owner's space it owes (ADR 0049): `owedDrop` reads it from the journal and the space's generation, and `finishOwnedErasures(owner)` finishes the redaction and makes the drop.
