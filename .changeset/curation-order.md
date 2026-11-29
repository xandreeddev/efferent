---
"@xandreed/sdk": minor
---

A correction can no longer stand beside what it corrected (ADR 0049): a replacement holds the memories it ends in its own record (`MemoryData.replaces`), one append, and `curate` and `curateAgain` wait for the curation of a source stored before theirs that is still under way (`CurateOptions.inFlight`, `CURATION_IN_FLIGHT`), in this process or another, an order that holds only within `inFlight` of the earlier source being stored. Both now need `JournalStorage`.
