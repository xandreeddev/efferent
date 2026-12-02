---
"@xandreed/sdk": minor
---

A correction can no longer stand beside what it corrected (ADR 0049): a replacement holds the memories it ends in its own record (`MemoryData.replaces`), one append, and `curate` and `curateAgain` wait for the curation of a source stored before theirs that is still under way (`CurateOptions.inFlight`, `CURATION_IN_FLIGHT`, `curationsUnderWay`), in this process or another, a try again included: `curateAgain` stores `plugin.knowledge.retried` (`curationRetriedEvent`) before it asks its curator. The order holds only within `inFlight` of the earlier start. Both now need `JournalStorage`.
