---
"@xandreed/core": minor
"@xandreed/sdk": minor
---

A host admits a turn around its start (ADR 0045): `sessions({ admit })` runs the host's `Admit` around the append of a turn's start and nothing else, each time one is tried, so a host over Postgres counts its allowances in the same transaction as the start. A refusal is `SessionRefused` with the new reason `NotAdmitted` and the host's words, and stores, announces and holds nothing; an admission that refuses or breaks after a store outside its transaction kept the start has that start closed as `Abandoned`, so the session is free. The sessions kit hands its subjects a third argument (`SessionsSubjectOptions`) and checks the admission (`admit-refused`) for a subject that sets `admits`.
