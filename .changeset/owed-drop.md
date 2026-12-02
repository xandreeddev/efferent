---
"@xandreed/sdk": minor
---

An owned erasure's tombstone records the drop of the owner's space it owes (ADR 0049), paid only by a drop that began after it was stored and then marked in its own record (`dropped`): `owedDrop(journal)` reads it from the journal alone, and `finishOwnedErasures(owner)` finishes the redaction, makes the drop and marks it.
