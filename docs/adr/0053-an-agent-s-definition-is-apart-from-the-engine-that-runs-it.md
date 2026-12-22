# ADR 0053: An agent's definition is apart from the engine that runs it

- **Status:** accepted, 22 December 2026
- **Applies to:** `@xandreed/sdk` (`defineAgent`, `AgentDefinition`, `AgentEngine`, `agentEngineConformance`, `bridgeAgent`, `kernelEngine`, `promiseToolsOf`, `runTool`, `runningTurn`, `memoryTurn`)
- **Amends:** ADR 0004 and ADR 0007 (`callTool` delegates tool execution under `CurrentTurn` to `runTool`, and `runningTurn` / `memoryTurn` construct `RunningTurn` values so tools declaring `CurrentTurn` can also execute outside `Sessions.open`)
- **Skill:** `kernel-architecture` and `add-port` load this record before changing the engine contract or tool execution

## Context

Efferent intentionally leaves turn control flow open: `modelAnswer` and `callTool` are plain functions so any host can write its own `Effect.gen` loop (ADRs 0003, 0004, 0036). Earlier releases (0.22.0 and prior) shipped an `Agent.define` manifest with string-keyed `requires` arrays and a runtime topological dependency planner, which ADR 0001 and ADR 0036 retired because userland dependency planners duplicate Effect `Layer`s while hiding missing service dependencies until runtime.

Two concrete needs remained once hosts built rich agents with custom tools, progressive `skills`, `approve` grants, `showView` UI records, confined `Files`/`Shell` workspaces, and `aroundTools` wrappers:

1. **Swapping or comparing engines without rewriting the harness.** Hosts and `@xandreed/evals` suites want to run the *exact same* agent definition — identical system instructions, skill catalogue, typed `Toolkit`s, `CurrentTurn` UI views and approval grants, workspace ports, and `aroundTools` wrappers — across Efferent's kernel stack, a custom domain loop, or another framework's loop (such as Vercel AI SDK, OpenAI Agents SDK, Anthropic's Agent SDK, or LangGraph) to benchmark latency, token cost, cache reuse, and task pass rates head-to-head.
2. **Executing `CurrentTurn`-dependent tools outside `Sessions.open`.** Stock and host tools (`showView`, `approve`, `ReadResult`, `fileTools`, `factTools`, `taskTools`) declare `dependencies: [CurrentTurn]`. Previously `runningTurn` was internal to `contracts/turn`, and `callTool` coupled tool execution with `OpenSession.append`, preventing an alternative or foreign engine from running those tools without re-implementing `callTool` or opening a `Sessions` store.

## Decision

Separate **what an agent is** (`AgentDefinition`), **how plugins extend its parts** (`Layer`s and `aroundTools`), and **what executes a turn** (`AgentEngine`), without re-introducing a string-keyed plugin graph or runtime dependency planner:

1. **`defineAgent` produces a pure, typed `AgentDefinition<Tools>` value (`contracts/engine`).**
   - Holds `name`, `instructions`, `systemPrompt` (appending `skills.catalogue` automatically when given a `SkillSet`), `toolkit`, `offered(records)` (returning `Offered<Tools>`, progressive when built with `skills` and all tools otherwise), `maxSteps` (default `DEFAULT_MAX_STEPS`, 8), and optional `stepCapNote`.
   - Carries zero runtime state and zero `Layer` dependency planner. Every tool's handler and declared `dependencies` stay in TypeScript's `AgentServices<Tools>` requirement channel (`OwnAgentTools<Tools>` refuses `Tool.Any` widening at compile time).

2. **`runTool`, `runningTurn`, and `memoryTurn` decouple tool execution from `OpenSession` (`contracts/turn`).**
   - `runTool(toolkit, call, turn)` runs one `ModelToolCall` under `CurrentTurn = turn` with `refusedArguments` (`IncompleteArguments` and `ArgumentsNotAnObject`), `aroundTools` wrappers, handler error and defect capture as failed tool results, `SentWhole` inspection, and the `tool.call` span and `efferent.tool.calls` metric, returning a `ToolExecution` (`{ call, result, isFailure, whole, draft }`).
   - `callTool(toolkit, call, session)` runs `runTool(toolkit, call, runningTurn(session))` and appends `draft` to `session` inside the same `tool.call` span.
   - `memoryTurn` opens an ephemeral in-memory `RunningTurn` buffer (`records`, `append`, `running`) stamped via Effect's `Clock`, so tools that read or write `CurrentTurn` (`showView`, `approve`, `ReadResult`, `fileTools`) behave identically in standalone tests and stateless foreign engines, and their records fold through `viewsOf`, `grantsOf`, and `loadedOf`.

3. **`AgentEngine` (`@xandreed/sdk/AgentEngine`) is a swappable port proved by `agentEngineConformance`.**
   - `AgentEngine.run(agent, input)` takes `AgentDefinition<Tools>` and `AgentRunInput<Tools>` (`message`, optional `session` / `owner`, optional per-step transient `note`, optional `around`, and `onText` / `onReasoning` / `onToolStart` / `onToolParams` streaming callbacks) and returns `AgentRunResult` (`outcome: "completed" | "step-cap"`, `text`, `steps`, `toolCalls`, `views`, `records`, `session`, `usage`), requiring `AgentServices<Tools>` in Effect's `R` channel.
   - `kernelEngine` (`plugins/engine`) is the stock `Layer<AgentEngine, never, Sessions | Memory | LanguageModel>` built directly over `Sessions`, `Memory`, `modelAnswer`, and `callTool` (including the tool-free `toolChoice: "none"` closing courtesy summary when `stepCapNote` is set). Hosts with specialized control flow continue to write custom loops directly over `modelAnswer` and `callTool`, or wrap their loop as a `Layer<AgentEngine>`.
   - `bridgeAgent` (`contracts/engine`) and `promiseToolsOf` (`plugins/engine`) capture Effect's active `AgentServices<Tools>` context and expose JSON-Schema tool definitions (`name`, `description`, `parametersJsonSchema` / `parameters`, and `execute`) plus turn record helpers so Promise-based external frameworks drive unmodified Efferent agent definitions, progressive skills, approvals, and views.
   - `agentEngineConformance` verifies seven invariants (`direct-answer`, `tool-loop`, `tool-failure-recovers`, `current-turn`, `progressive-skills`, `step-cap`, `multi-turn`) across `kernelEngine`, foreign Promise-loop engines, and careless stubs.

## Consequences

- **True engine portability and A/B evaluation.** An `@xandreed/evals` suite can compare two `Candidate`s that provide different `Layer<AgentEngine>` implementations (for example, `kernelEngine` with `flatMemoryWith({ pointers })` versus an external framework adapter built on `bridgeAgent` + `promiseToolsOf`) against the exact same `AgentDefinition`, workspace, skills, approvals, and graders.
- **Two tiers of plugins, still using only ADR 0001's four ways.** Harness-level extensions (`aroundTools`, `Approval` wrappers such as `autoApprove`, `Files` / `Shell` sandbox wrappers, domain service layers) travel with the `AgentDefinition` across every engine; kernel-level extensions (`Memory` wrappers such as `withFacts`, `withMedia`, and `withOwnedKnowledgeByMeaning`, `JournalStorage` stores, `Feed`, and `Core.on` listeners) compose under `kernelEngine` (or any engine backed by `Sessions`).
- **Raw loops remain first-class.** Nothing forces a host into `AgentEngine`: `kernelEngine` is an ordinary ~130-line stock plugin over `modelAnswer` and `callTool`.
