---
"@xandreed/sdk": minor
---

`curate` takes a host's screen, run before anything is journaled (ADR 0049): `CurateOptions.screen` gives the source to keep, with what must not be kept taken out, or none, which stores nothing and answers `Failed` with `NOT_CURATED.screened`.
