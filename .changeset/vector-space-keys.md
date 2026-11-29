---
"@xandreed/sdk": minor
---

A space's keys are listed a page at a time (ADR 0049): `VectorSpaces.keys(name, { after?, limit })`, in code points, at most 1,000 a page, on `inMemoryVectorSpaces` and `postgresVectors`, checked by the spaces kit (`keys`). A `VectorSpaces` of a host's own adds `keys`.
