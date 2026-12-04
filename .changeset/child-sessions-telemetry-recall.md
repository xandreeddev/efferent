---
"@xandreed/sdk": minor
---

Add `SessionIndex.children` and `childrenPageOf` for listing a parent session's direct children across owners, record `gen_ai.usage.reasoning.output_tokens` and settled `efferent.model.cost` / `efferent.cost.basis` (`COST_ATTRIBUTE`, `COST_BASIS_ATTRIBUTE`) on model and embedder call spans, and export standalone `recallKnowledgeByMeaning` and `recallOwnedKnowledgeByMeaning` for on-demand vector-backed recall outside a `Memory` wrapper (ADR 0051).
