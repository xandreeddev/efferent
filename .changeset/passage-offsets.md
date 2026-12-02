---
"@xandreed/sdk": minor
---

A passage says where it sits in its document's text (ADR 0049): `passagesOf` gives pieces with `offset` and `length` in UTF-16 code units, `PassageEntry` takes them, and `FoundPassage` and `FusedPassage` give them back. `postgresPassages` keeps them at the passages' own layout 4; a passages schema of an earlier release is refused and indexed again.
