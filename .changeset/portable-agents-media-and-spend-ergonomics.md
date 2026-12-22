---
"@xandreed/core": minor
"@xandreed/sdk": minor
---

Separate portable agent definitions (`defineAgent`, `AgentDefinition`) from swappable turn engines (`AgentEngine`, `kernelEngine`, `bridgeAgent`, `promiseToolsOf`, `agentEngineConformance`, `runTool`, `runningTurn`, `memoryTurn`); add scoped `ModelSpend` sub-budgets (`makeScopedModelSpend`, `scopedModelSpend`, `withSpendCap`) and `SessionRefused` guards (`SessionRefusedReason`, `sessionRefusalReasonOf`, `isSessionBusy`); add multimodal conversation media (`mediaAttachedEvent`, `attachMedia`, `appendUserMedia`, `withMedia`), stock `modelCurator()`, `onReasoning` and `onToolStart` callbacks on `modelAnswer`, root `@xandreed/sdk` exports of `isSpendRefusal` and `spendRefusalOf`, `resetSourcesOf`, idempotent `eraseOwnedSources` / `eraseOwnedConversation` retries, and `pg_extension` prechecks in `postgresVectors` and `postgresPassages`.
