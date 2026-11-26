---
"@xandreed/sdk": minor
---

What an agent knows can be kept per owner, for a host that serves many people from one store: one knowledge session per owner, read by its id (`ownedKnowledgeSession`, `ownedKnowledgeJournal`), recalled for a request from its conversation's owner alone (`conversationOwner`, `withOwnedKnowledge`, `withOwnedKnowledgeByMeaning`), and erased by owner or by source (`JournalErasure` with `erasableInProcessJournal` and, on `@xandreed/sdk/node`, `erasablePostgresJournal`; `eraseKnowledgeOf`, `eraseSources`). Vectors can be kept in spaces that are dropped whole (`VectorSpaces`, `inMemoryVectorSpaces`), and documents as passages found by meaning and by words (`PassageStore`, `passagesOf`, `indexPassages`, `findPassages`, `inMemoryPassages`). `@xandreed/sdk/node` keeps both in Postgres with pgvector (`postgresVectors`, `postgresPassages`). Each comes with its kit (ADRs 0046 and 0047). `CurationOutcome` has a third case, `Erased`, and `Knowledge` a field, `erased`.
