---
"@xandreed/sdk": minor
---

A store of many owners lists one owner's sessions a page at a time (ADR 0049): `SessionIndex.owned(owner, { after?, limit? })`, given by `erasableInProcessJournal` and `erasablePostgresJournal` (an expression index of the header's owner and creation time, made when the schema has none), with its kit `sessionIndexConformance`.
