# ADR 0051: Child session indexing, model call span cost and reasoning counts, and standalone recall by meaning

- **Status:** accepted, 4 December 2026
- **Applies to:** `@xandreed/sdk` (new exports: `childrenPageOf`, `COST_ATTRIBUTE`, `COST_BASIS_ATTRIBUTE`, `CostBasis`,
  `recallKnowledgeByMeaning`, `recallOwnedKnowledgeByMeaning`; changed: `SessionIndex`, `sessionIndexConformance`,
  `erasableInProcessJournal`, `withKnowledgeByMeaning`, `withOwnedKnowledgeByMeaning`), `@xandreed/sdk/node` (changed:
  `postgresSessionIndex`, `erasableDirectoryJournal`, `erasableSqliteJournal`, `openAiCompatibleModel`, `anthropicModel`,
  `openAiCompatibleEmbedder`)
- **Amends:** ADR 0006 and ADR 0049 (`SessionIndex.children` pages a parent session's direct child sessions regardless of
  owner), ADR 0025 and ADR 0046 (`recallKnowledgeByMeaning` and `recallOwnedKnowledgeByMeaning` expose the vector-backed
  recall step outside the `Memory` wrapper), ADR 0026 and ADR 0030 (charged model and embedder spans carry
  `efferent.model.cost` and `efferent.cost.basis`, and `openAiCompatibleModel` writes
  `gen_ai.usage.reasoning.output_tokens` when the provider reports reasoning tokens)
- **Skill:** `kernel-architecture` loads this record before an architectural change

## Context

Hosts running multi-owner workflows, sub-agents in child sessions (ADR 0006), explicit memory-search tools, and trace
exporters hit three gaps where the kernel already held the underlying data or rules without exposing them directly:

1. **Erasing or inspecting a conversation's sub-agents had no child index.** A sub-agent or helper runs in a child session
   (`SessionHeader.parent`, ADR 0006), often under a reserved `plugin.*` owner so it does not appear among a person's own
   conversations in `SessionIndex.owned(owner)` while `conversationOwner` still resolves its root owner (ADRs 0046 and
   0048). When a parent conversation is erased, finding its child sessions required either recording every child id in the
   parent journal before creation or scanning all sessions of an owner — which misses `plugin.*` children and reads every
   conversation header of that owner.
2. **Model and embedder call spans lacked reasoning token counts and settled ledger cost.** `openAiCompatibleModel`
   already decoded `completion_tokens_details.reasoning_tokens` into Effect AI's `finish.usage.outputTokens.reasoning`,
   yet `annotated` did not write `gen_ai.usage.reasoning.output_tokens` onto the `LanguageModel.<method>` span. Likewise,
   `charge.adapter.ts` updated the `efferent.model.cost` metric (with `efferent.cost.basis`) as each hold settled, while
   leaving the call's span without what the ledger settled it at — forcing hosts whose tracing backend cannot price custom
   gateway routes to wire an external `CurrentSpanTransformer` and correlate asynchronous stream settlements by hand.
3. **Recall by meaning was reachable only through the `Memory` wrapper.** `withKnowledgeByMeaning` and
   `withOwnedKnowledgeByMeaning` (ADRs 0025, 0046 and 0049) lazily index missing standing sentences in `VectorStore` /
   `VectorSpaces`, drop an owner's space when a forgotten sentence's digest key is still present, retry across concurrent
   erasures, skip the meaning list on `EmbedFailed`, and fuse the three lists in `recallKnowledge`. A host offering an
   on-demand recall tool or endpoint had to either drop the meaning list and call lexical-only `recallKnowledge` or copy
   that entire indexing and epoch protocol.

## Decision

- **`SessionIndex.children(parent, request?)` pages direct child sessions, and `childrenPageOf` implements it purely.**
  `SessionIndex` adds `children(parent: SessionId, request?: SessionPageRequest)`, returning a `SessionPage` of the
  sessions whose header has `header.parent === parent`, whatever `header.owner` each bears (its parent's owner, another
  owner, or a reserved `plugin.*` owner), never branches (`branch.of` is not `parent`, ADR 0016) and never grandchildren,
  ordered by `createdAt` then `id` in code-point (UTF-8 byte) order, after `request.after`, bounded by `request.limit`
  (`SESSION_PAGE`, 100, when omitted; `1` to `SESSION_PAGE_LIMIT`, 500, any other a defect of the call). A `parent` no
  session names returns an empty page.
  - `postgresSessionIndex` creates a partial expression index `sessions_by_parent_text` over the header's JSON-escaped
    `parent` and `createdAt` (`WHERE parent IS NOT NULL`) under the journal's advisory lock — with no layout change and no
    `json`/`jsonb` cast so headers holding `\u0000` continue to index and page — and runs each page in one
    `READ COMMITTED` statement (`journal_postgres.children`);
  - `erasableInProcessJournal`, `erasableDirectoryJournal` (`journal_directory.children`) and `erasableSqliteJournal`
    (`journal_sqlite.children`) page through `childrenPageOf`;
  - `sessionIndexConformance` adds `children` and `children-paged` checks, self-tested against careless adapters.
- **Model and embedder call spans record `gen_ai.usage.reasoning.output_tokens`, `efferent.model.cost` and
  `efferent.cost.basis`.**
  - `openAiCompatibleModel` sets `gen_ai.usage.reasoning.output_tokens` on the call's span whenever `finish` reports
    `usage.outputTokens.reasoning`;
  - `holdIn` notifies an optional settlement hook as soon as `ModelSpend.settle` completes with a `MetredCost` (while the
    enclosing `LanguageModel.<method>` or `openai_compatible_embedder.embed` span is still open, including streamed calls
    whose scope finalizer runs before `Effect.makeSpanScoped` closes the span): `openAiCompatibleModel` and
    `anthropicModel` write `COST_ATTRIBUTE` (`"efferent.model.cost"`) and `COST_BASIS_ATTRIBUTE` (`"efferent.cost.basis"`:
    `"billed" | "usage" | "held"`), and `openAiCompatibleEmbedder` sums settled batch costs onto
    `openai_compatible_embedder.embed` (`"held"` if any batch settled at its hold, `"billed"` if every batch carried a
    provider bill, else `"usage"`). Released calls and uncapped calls with no provider bill write neither attribute,
    matching the `efferent.model.cost` metric (ADR 0030). `@xandreed/sdk` exports `COST_ATTRIBUTE`,
    `COST_BASIS_ATTRIBUTE` and `CostBasis`.
- **`recallKnowledgeByMeaning` and `recallOwnedKnowledgeByMeaning` expose vector-backed recall directly.**
  `@xandreed/sdk` exports `recallKnowledgeByMeaning(asked, options?)` (`Effect<KnowledgeRecall, JournalStorageError |
  VectorsRefused, Sessions | Embedder | VectorStore>`, span `knowledge.recall_by_meaning`) and
  `recallOwnedKnowledgeByMeaning(owner, asked, options?)` (`Effect<KnowledgeRecall, JournalStorageError | VectorsRefused,
  Sessions | Embedder | VectorSpaces>`, span `knowledge.recall_owned_by_meaning`). Both share the same indexing,
  forgotten-vector space drop, erasure-epoch retry (`RECALL_READS`) and `EmbedFailed` fallback as
  `withKnowledgeByMeaning` and `withOwnedKnowledgeByMeaning`.

## Consequences

- Hosts can run sub-agents under a reserved `plugin.*` owner so `SessionIndex.owned(owner)` lists only user conversations
  while `conversationOwner` still resolves the root owner's knowledge and `SessionIndex.children(parent)` finds every
  child session for cleanup or erasure.
- OTLP and Langfuse/LangSmith trace consumers see reasoning token counts and exact ledger-settled cost with its basis on
  every charged model and embedder span, with `content` off or on.
- Explicit memory-search tools and endpoints can call `recallOwnedKnowledgeByMeaning` / `recallKnowledgeByMeaning` and get
  identical three-list rank fusion and walk results to automatic per-turn recall.
