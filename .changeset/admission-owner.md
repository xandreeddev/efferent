---
"@xandreed/core": minor
"@xandreed/sdk": minor
---

A host's admission is told the session's owner and refuses in a type of its own (ADR 0049): `Admission` carries `owner`, the session header's, and an `Admit` fails with the new `NotAdmitted({ message })`, which the session plugin gives the caller as `SessionRefused` `NotAdmitted`. `Admit` is generic in the start's value alone; the start fails with `JournalStorageError`.
