# @xandreed/core

The kernel's core (`src`, `docs/kernel.md`): what every agent has,
whatever its workflow. Its only runtime dependency is Effect. No provider
SDK, no IO, no runtime module (`node:`, `bun:`), no loop and no memory: the
workflow contracts and the stock plugins are the sdk's kernel
(`packages/sdk/src`), and the loop is the host's own program.

The engine of earlier releases (its entities, ports, kits, References, the
turn's bus, `./conformance` and `./internal`) is gone, and the kernel is the
package's `src` (ADR 0036). Its one entry is the root, `src/index.ts`:

| Entry | Holds | Semver | Who imports it (boundaries) |
|---|---|---|---|
| `@xandreed/core` (`src/index.ts`) | Ids, `Message` (`UserMessage`, `AssistantMessage` with its `ToolCall`s, `ToolResult`), the event envelope with its `tags` and `turn` (`Tag`, `taggedWith`), core's own events (`core.session.turn.started`, `core.session.turn.ended`, `core.listener.failed`), the conversation's records (`conversation.user.message`, `conversation.assistant.message`, `conversation.tool.result`, `userMessage`, `assistantMessage`, `toolResult`, `toolResultEvent`, `ToolResultData`, `CONVERSATION_VOCABULARY`) and the helpers a plugin defines its own with (`storedEvent`, `liveEvent`), reading a journal (`readJournal`, `vocabularyOf`, `KERNEL_VOCABULARY`), the session's phase and its fold (`resumeSessionState`), `inspectionOf`, `SessionRefusedReason` (`sessionRefusalReasonOf`, `isSessionBusy`), the `JournalStorage` and `Sessions` contracts with their kits (`JournalStorage.now`, the store's clock; a host's `Admit` of a turn and a `SessionClaim` that expires, ADRs 0043 to 0045), `Core` (publish, on, events) with `kernel` and `waitingDelivery`, and the spend ledger `ModelSpend` with `modelSpendMemory`, `makeModelSpendMemory`, scoped sub-budgets (`makeScopedModelSpend`, `scopedModelSpend`, `withSpendCap`) and its kit (ADR 0020) | a name removed or changed in `api/core.api.txt` comes with a CHANGELOG line saying what a plugin must change | the sdk's kernel, and the eval packages for the spend ledger (`core-kernel`) |

`quality/exports-have-consumers` runs on the entry (`CURATED_ENTRIES` in
`foundry.config.ts`): each export is imported, by one of the entry's
specifiers, from another package, a script or a doc code block, or is
tagged `@public`. `@public`, on the declaration, marks host API: what the
guides document for hosts, and what a host needs to write a plugin, a
port's adapter or a kit. Core exports nothing `@deprecated`: a name that
goes is removed in the release that drops it, with its replacement in the
CHANGELOG.

The boundaries gate (`foundry.config.ts`) holds the package in one layer,
`core-kernel` (`src/**`), with its tests in `core-kernel-tests`: it
imports nothing of the workspace and `effect` alone, so no model type and
no runtime module enters it. A package that imports `@xandreed/core` names `core-kernel` in its `canImport`. The
kernel's rules:

- Core owns what every agent has, whatever its workflow: sessions and
  their journal, journal storage, events, the message vocabulary and the
  conversation's records (ADRs 0002 and 0003). It never owns a loop, a
  memory, a prompt, a system text or a request to a model: memory is a
  contract of the sdk's kernel (`packages/sdk/src/contracts`), the
  loop and the system text are the host's program, and no code here
  defines or imports them; a comment names them only to say where they
  live.
  Core stores nothing and runs no turn. `Core` is `publish`, `on` and
  `events` (`core.port.ts`, `core.adapter.ts`); everything else there is
  vocabulary, pure rules, the two contracts and their kits.
- Core's API is a product. `api/core.api.txt` lists it, and
  `verify:packages` fails when it differs from the build (`bun run
  api:update` rewrites it). A change that removes or changes a name there
  comes with a CHANGELOG line saying what a plugin must change. There is no
  API version constant: the package version is the version, and nothing
  would read a second one; one comes when remote plugins need a handshake.
- A limit on a wait for a listener holds whatever the listener does. A
  publisher waits for its waiting listeners while it is not interrupted
  itself, which is the contract inside a turn; every limit put on such a
  wait (the session plugin's `closeWait`, a caller's interrupt, the close
  of a scope) returns at its own time, over a listener that cannot be
  interrupted too. That holds because a listener is called on a fiber of
  its own (`call` in `core.adapter.ts`): the one who waits joins it, and
  when its own wait is interrupted it reports the listener, interrupts it
  behind itself and returns. Never join or
  interrupt a listener's fiber in a way that waits for it, and never issue
  the report from the listener's own interruption: an uninterruptible one
  never gets there. A publisher may also bound its wait
  (`PublishOptions.stopWaiting`): from that signal on, the listener it
  waits for is interrupted, waited for by nobody, and reported once after
  the hand-over ("interrupted: it ran longer than its publisher waits for a
  listener"), and each after it is called (none raced against the signal
  once it came) and cut the same unless it ended as it was called, whose
  failure is then reported and fails nothing; the event is handed over.
  Nothing of a call cut so is kept: every later event calls the listener
  afresh. There is no map of calls left running, no count of what a
  listener missed and no cap: a review found its bugs in that subsystem
  every round, and it is gone (ADR 0041). Every listener call, waiting or
  background, is held among the Core's calls while it runs (`start`, one
  `Ref`, a call let go by an observer of its fiber as it ends; not
  `Effect.forkIn` the Core's scope, whose finalizer waits for the call);
  the Core's close shuts the hub, then
  interrupts every call, waiting for none, and a call begun after it is
  interrupted at once. A hub that takes nothing (`PubSub.publish` gives
  false once the Core closed) makes the publish a defect whatever its
  listeners did, a failing one included: never a success, never
  `ListenerFailed`; so a publish waiting for a listener that never returns
  ends with that defect when the Core closes. A waiting listener's call marks the listener's
  own fiber by its id (`waitingDelivery`, the event as published): a fiber
  it forks inherits the mark and is told apart by its own id, so never read
  "inside a listener" from a `Context.Reference` alone. Whatever a handler ends with is its own failure,
  `ListenerFailed`, an interrupt it was not sent included (`Effect.interrupt`,
  a join of an interrupted fiber, an await of an interrupted deferred):
  only the interruption of whoever waits is the cut, so a handler's own
  interrupt neither silences a background listener nor passes for its
  publisher's interruption. A waiting listener is started at once
  (`startImmediately`), so one that does not suspend runs before any other
  fiber, as if it were called in place. `core.listener.failed` is never
  waited for: a listener registered for it with `{ wait: true }` is
  delivered in the background, and a report only hands the event over. A
  listener removed while a publish is under way is passed over. By
  default the first waiting listener that fails stops those after it and
  fails the publish; `PublishOptions.listenerFailures: "report"` runs
  every one, reports each failure after the hand-over, in the order the
  listeners ran, and its overload of `publish` cannot fail (the session
  plugin's end of a turn and the inbox's `plugin.inbox.queued` use it). The
  waiting listeners run, then the publisher's own step
  (`PublishOptions.beforeHandOver`), then the event is handed to the
  background ones and the stream, which hear of it on fibers of their own,
  whenever they are scheduled, possibly before the publisher's next step:
  what must hold when the background hears of an event is done in the
  publisher's own step (`core.adapter.test.ts` holds each; the session
  plugin's test of its `beforeHandOver` runs under a scheduler that makes
  every fiber yield after a few operations).
- A listener is named by its registrant: `Core.on` takes `{ name, wait? }`,
  and `name` is how a failure of it is reported. There is no ambient
  plugin name: a plugin is a layer, and nothing sets one around it.
- `kernel({ capacity? })` (`core.adapter.ts`) is the layer of `Core`
  and nothing else; every other part is a plugin's layer, composed
  over it by the host. Core has no wiring of its own: no plan, no
  declaration of what a plugin needs beside its layer's type, no wait for
  `Core` to fall quiet. A plugin's listeners go with its layer's scope.
- The event type is open. An event is named after the owner of the
  vocabulary that defines it: `vocabulary.entity.ts` defines core's own,
  the session's `core.session.turn.started` and `core.session.turn.ended`
  and `core.listener.failed`; `conversation.entity.ts` the conversation's
  records, `conversation.user.message`, `conversation.assistant.message`
  and `conversation.tool.result`, which whoever runs a turn writes (ADRs
  0003 and 0004). `assistantMessage(text, { toolCalls })` takes the model's
  `tool-call` stream parts as they came (`{ id, name, params }`) and
  `toolResult(call, result, isFailure, { whole? })` what a call came to (`whole`, written only when true: the tool's word that its result is sent as stored, ADR 0011); both brand the
  call's id and keep a value that is not JSON as its text. Tools are never
  stored: they are the host's code, like the system text. A plugin contract's events
  and a plugin's own are defined in its folder with `storedEvent` and
  `liveEvent`, which take the definition's `tags`. `KERNEL_VOCABULARY` answers
  for `core.` records only, `CONVERSATION_VOCABULARY` for those and the
  conversation's; a plugin's vocabulary adds its prefix over one of them, or
  over the vocabulary of the plugin whose records it reads
  (`vocabularyOf(name, own, over)`). Never type `Core.publish`, `Core.on`, `OpenSession.append`
  or `JournalStorage.append` with a list of names: the sdk's
  `plugins.test.ts` defines two events of its own and must keep compiling.
  A stored event is always announced with its turn (`announced`); a live
  one names a turn only when it happens inside one (`LiveEvent.turn` is an
  optional key), so an event about a session and no turn of it, such as
  the inbox's `plugin.inbox.queued`, is made with `live(definition, { id })`.
  `core.` records are the session plugin's to write: `OpenSession.append`
  refuses one (`SessionRefused`, `ReservedName`) and stores nothing, which
  the sessions kit checks (`reserved-name`).
- A message sits once, on the envelope (`StoredEvent.message`), and
  `messageOf` reads it only from a record tagged `conversation`, whichever
  plugin wrote it, so text a record of another use bears never reads as
  the conversation. What it stands for (the run of the journal a summary
  replaces) is the writing plugin's own data: the envelope has no field
  for it. Every record carries the tags its definition declares and the
  turn it was stored in: the session plugin passes the open turn to
  `JournalStorage.append(id, expectedSeq, turn, event)`, and the store
  stamps it with the place and the time. Nothing about a request is
  stored, and core names none (ADR 0003): the system text is the host's
  program's, and memory builds the context from the conversation. The
  kernel writes no text for the model: a failed tool result holds the
  text of the failure, as it came. That is a tool's own failure, Effect
  AI's toolkit's, or a kernel refusal raised inside the handler (a
  `SessionRefused` such as `NotADraft`), whose message the model then
  reads; those messages say what to do next.
- `Sessions.open(id)` opens the next turn in the caller's scope and closes
  it with the scope's exit; `turn(id, body)` runs a body in a scope of its
  own. A scope's close cannot fail, so an end that cannot be stored is a
  defect of the scope under `open` and the storage failure itself under
  `turn`; the sessions kit checks `open` (`open`).
- The open turn is not a journal's only writer (ADR 0040). `Sessions.note(id,
  decide)` is a check-then-append outside any turn: the journal read,
  `decide` (`Decide`, giving `Decided`: a draft or none, and a result)
  called with it, the draft stored at the place read and announced as an
  append is; it claims nothing and opens no turn. It names the turn
  `noteTurn` gives (the open one, or a free session's next), so the turns
  records name never go down along a journal. A conflict calls `decide`
  again, eight times at most, then `SessionRefused` `Contended`, which
  always means the write stored nothing.
  `OpenSession.transact(decide)` is the same inside a turn, under its write
  lock. A turn's writes, its claim and its end are stored after a note that
  took their place; the end, whose body is stored, has no bound and is never
  `Contended`. `recover` takes any record stored while the turn is open for
  a note, and cannot tell a live writer's appends from one: it is the host's
  word that the writer is gone. A note on a free session is announced
  stamped with a turn that may never open. A note of a record tagged
  `conversation` is refused while a turn is open (`ConversationInTurn`).
  The sessions kit checks `note-beside`, `note-free`, `note-redecide`,
  `note-reserved`, `transact-in-turn`, `note-conversation`, `claim-note`,
  `end-note` and `recover-note`, and a note in `format`; each has a careless
  subject in `kits.test.ts` that fails it. The last three take a place at
  the moment the plugin asks for it, through the store its subject built it
  over (`SessionsSubject.open(core, around)`: the plugin over
  `around(store)`).
- A turn is cancelled through its journal (ADR 0041): `Sessions.cancel(id,
  turn)` stores its end as `Interrupted` marked `cancelled: true` (an
  optional key of `TurnOutcome`, so no format change), announces it and
  gives true, whoever holds the turn; false for a free session, another
  turn's number or a turn closed by then, storing nothing. It does not
  refuse a turn the plugin holds. `OpenSession.closed` completes when
  someone other than the turn's scope closed it: at once for a cancel of the
  same plugin, at the holder's next write otherwise; the holder's next write
  is `NoOpenTurn` and its close stores nothing. A cancel returns once the
  session is free, but one said to come from a waiting listener of one of
  the session's events (`CancelOptions.fromListener`, the asker's word,
  never guessed from its fiber), which returns once the end is stored and
  does not wait for its announcement. A session's events are announced in
  one line, in the order stored or said, none lost or announced twice
  whoever is interrupted (`Sessions`): a turn's end, a cancel's included, is
  heard after its start, records and live events, each announcement waiting
  for its listeners a bound of the plugin's at most and the close within
  another, past which a slower listener is cut (interrupted, waited for by
  nobody, reported once) and each event is handed over all the same, in
  order; notes are announced beside the line.
  Inside the session is a fiber (a waiting listener's own, or a decision's),
  never what a fiber inherits. A store bounds its own calls and its error
  means the write did not happen (`JournalStorage`): the plugin waits for
  its answer and never gives up on a call that may still commit. A plugin
  whose scope is closing begins nothing new; once gone it refuses every
  write before the store is asked, and it announces every event already in
  line before it goes. A
  turn cancelled before its body runs never runs it (`NoOpenTurn`): a
  cancel marks it closed in the step that stores its end, and interrupts a
  body `turn` runs, which then fails with `NoOpenTurn`; a holder under
  `open` is not interrupted; fibers a body starts live as long as they would
  on the caller's fiber. A listener a publisher stopped waiting for is
  interrupted and reported once, and every later event calls it afresh
  (`Core`); `turn` is `NoOpenTurn` only for a body a cancel stopped before
  it returned, and a body its caller interrupted reports the interruption.
  A `decide` that waits for a fiber writing to its turn, a cancel of its
  own turn included, waits forever: the caller's misuse (ADR 0041). A live
  event a `transact`'s `decide` publishes is announced before the decision's
  record, once the write lock is let go (`OpenSession.publish`). A handler
  that throws as it is called is that listener's failure, never the
  publisher's defect (`Core.on`). The sessions kit checks
  `cancel` and `cancel-closed` (under `open`), `cancel-interrupts` (a body
  under `turn` interrupted, `turn` failing `NoOpenTurn`), `cancel-ordered` (a waiting listener of a
  record cancels its turn, saying so: its cancel returns before the end is
  heard, the end is stored as cancelled and handed over after the record), `closed-pending` (a turn its own scope
  closed leaves `closed` pending, and a cancel asked while its end is
  announced gives false) and `cancel-other-turn`, each with a careless
  subject in `kits.test.ts`.
- A turn's claim may expire (ADR 0044): a plugin built with a
  `SessionClaim` (`holdFor`) records the hold in its turns' starts
  (`core.session.turn.started`'s optional `holdFor`, in milliseconds; none,
  never expires), and closes as `Abandoned` marked `expired` (an optional
  key, so no format change), at the next `open`, `turn` or
  `note` of the session, a turn open past its start's `at` plus the hold that
  start records, by the store's `now`, as a cancel closes one: its end
  stored and put in line in the cancel's one step, the turn marked closed
  and a body `turn` runs stopped, which then fails `NoOpenTurn`. Each write of
  a turn under a claim is asked of the store `before` the deadline
  (`AppendOptions`), which the store refuses at or past it in the step that
  would store it (`PastDeadline`, the storage kit's `deadline`): its holder's
  write is then refused and its `closed` completes. No renewal. The sessions
  kit hands its claim (an hour) through `SessionsSubjectOptions.claim` to a
  subject that `claims`, and passes time through `around` (the store's
  `now` read through it runs ahead, and a deadline asked through it is moved
  back as much), so its checks need no sleep and run over any clock:
  `expiry-held`, `expiry`, `expiry-write`, with the careless `unclaimed`,
  `aheadClock` and `halfClaim` in `kits.test.ts`.
- A stop says why (ADR 0041, amended). `TurnStop` is `cancelled`,
  `expired`, `recovered` or `closing`: `OpenSession.closed` completes with
  it, and a refusal of the stopped turn is `NoOpenTurn` with optional
  `stop` and, for `turn`'s caller, `began` (whether the body ran).
  `stopOf(error)` reads both (`Stopped`), `stopOfOutcome` the cause of an
  end someone other than the turn's scope stored; never match a refusal's
  message. A turn its own scope closed has no stop. The sessions kit checks
  `stop-cancelled`, `stop-recovered`, `stop-expired` (a subject that
  `claims`) and `stop-closing` (a subject that `closes`: built in the scope
  the kit closes), each with a careless subject that loses that cause alone
  in `kits.test.ts`.
- A host may admit a turn (ADR 0045): `Admit`, given the append of a turn's
  start and its `Admission` (the session, the turn it would open and the
  session's own owner, ADR 0049), runs it or refuses with `NotAdmitted` in
  the host's words, which the plugin gives as `SessionRefused` `NotAdmitted`;
  its type is generic in the start's value alone, the start failing with
  `JournalStorageError`, so it lets a turn through only by running the start. A
  plugin that takes one runs it around that append alone, each try, and
  nothing else. `Admit` needs nothing. The sessions kit hands its own to
  `SessionsSubject.open` as a third argument (`SessionsSubjectOptions`) and
  checks it for a subject that `admits` (`admit-refused`, the owner it was
  told included), with the careless `unadmitted` and `ownerless` in
  `kits.test.ts`.
- `conversation.user.message`'s data has two optional keys: `from`, the
  session a report came from (ADR 0018), and `queued`, the id of the stored
  input the message took (ADR 0042, the sdk's queue), so the person's
  message is the input's receipt in one record. A reader that does not know
  a key reads a person's message; neither changes the journal format.
- A contract carries a plugin's own tagged error as it was raised
  (`PluginFailure`), so core names no plugin's error.
- `Sessions.create` takes the input as a host writes it
  (`NewSessionInput`, the encoded side of `NewSession`) and decodes it: an
  empty owner, or a parent that is no id, is `InvalidSession`. The kit
  checks it (`invalid-session`).
- A definition and a record are made one way each. `storedEvent` and
  `liveEvent` make a plugin's definitions (core's own are `coreStoredEvent`
  and `coreLiveEvent`, which the entry does not export), and each checks
  where it is called: a name that is none, a one-word tag outside
  `RESERVED_TAGS` (which does not type either, `DefinitionTag`), a tag under
  another plugin's name. A refusal there throws an `Error` whose message
  says what is wrong (`orRefuse`, over `Result.getOrThrowWith`: the gates
  ban `throw`, and `Schema`'s own `make` says only "Schema validation
  failed"). `stored(definition, data)` is the one way to make a
  `StoredDraft`, which is branded: it marks what it makes, and only for a
  definition made by those functions, on a property no copy or store
  carries over (`isStoredDraft`). The session plugin refuses anything else
  (`NotADraft`), and the sessions kit checks it (`not-a-draft`). The `Tag`
  schema checks a tag's shape alone, so a stored record with a tag a later
  kernel reserved still decodes: never move the reserved words into it.
  `vocabularyOf` refuses, where it is called, a definition that is not
  under its plugin's prefix.
- `Core.on` hands a handler what its definition's kind is delivered as
  (`DeliveryOf`: `StoredDelivery` or `LiveDelivery`), and delivers an event
  only when it has the definition's name and its kind. `OpenSession.publish`
  publishes a live event about the open turn (the sessions kit's `publish`),
  so a tool or a memory that holds the session needs no `Core`.
- A header reads back with whatever format it was written in
  (`SessionHeader.format` is an integer, not the literal); `currentFormat`
  is the one place it is compared with `JOURNAL_FORMAT`, and the session
  plugin calls it before a turn opens (`FormatMismatch`). `Sessions.read`
  does not refuse: a host shows what it found. The storage kit checks that
  a header's `parent`, `createdAt` and `format` read back as given.
- A store is the `JournalStorage` contract and its kit (ADR 0010). `list`
  gives every header by `byCreation`, a function of the headers alone: a
  store keeps no index. `now` is the store's clock, the one `append` stamps
  `at` with (ADR 0043): Effect's `Clock` for a store one process writes, the
  database's for one many write; a reader that compares a stored `at` with
  the time now reads `now`, and the kit checks it (`clock`). An append asked
  to be stored `before` a time is refused at or past it, by that clock, in
  the step that would store it, and stores nothing (ADR 0044, `deadline`). A store whose journals outlive its handle gives
  the kit a `pair` and is held to `reopens`. A stored value that is not a
  journal's is `Unreadable`, never passed over. `Sessions.recover` closes
  a turn whose writer is gone as `Abandoned`; the kernel never calls it,
  the host does. The session plugin keeps the journal whole when a turn
  was closed under its writer (the sessions kit's `recovered-writer`):
  that is why the kit's subject gives the store too.
- A branch (ADR 0016) is a session whose journal starts as a copy of
  another's up to the end of a closed turn: `JournalStorage.fork(header)`
  copies the events as stored, in one step, and `Sessions.fork(id, {
  through })` finds the cut (`cutOf`, the first end of the turn asked for,
  or of the last closed one) and makes the header (`branchHeaderOf`). The
  header's optional `branch: { of, through }` says where it was cut;
  `parent` keeps meaning a sub-agent's caller, and the format is the same.
  A fork announces nothing and claims nothing. The storage kit's `fork` and
  the sessions kit's `fork` hold both; a branch of a journal of another
  format is refused in the sessions kit's `format`. A session a plugin keeps
  is not branched (ADR 0048): every owner under `RESERVED_OWNER_PREFIX`
  (`plugin.`) is a plugin's (`isReservedOwner`), and `branchable(header)`
  refuses its session with `SessionRefused` `Unbranchable`, which the sdk's
  session plugin checks before it forks; no host owner takes the prefix.
- `JournalStorage.read` may answer a page with `JournalRead.last` or an
  unchanged prefix with `revision` (ADR 0052). A page includes the journal's
  last sequence even past its limit. A revision must change on any rewrite
  or id reuse across handles. Omit it when in doubt. A full suffix remains
  valid. `OpenSession.journal.readFrom` belongs to that journal view only.
- The spend ledger (ADR 0020) is the one contract here that no turn needs:
  `ModelSpend` (`model-spend.port.ts`), its data and pure transitions
  (`model-spend.entity.ts` and its functions), the ledger in memory and scoped
  child sub-budgets (`modelSpendMemory`, `makeModelSpendMemory`,
  `makeScopedModelSpend`, `scopedModelSpend`, `withSpendCap`,
  `model-spend.adapter.ts`) and its kit
  (`modelSpendConformance`, with its careless ledgers in its test). It sits
  here because the eval packages take it and nothing else of the framework,
  and must not depend on the sdk. It holds no conversation and calls no
  model: whoever sends a model call reserves. The root ledger holds the total
  cap, and child accounts (`makeScopedModelSpend`, `scopedModelSpend`,
  `withSpendCap`) bound per-turn, per-subturn or per-stage allowances while
  settling into their parent ledger.
  Reject negative or nonfinite amounts, caps and totals. An invalid bill
  for an open hold leaves it open.
- Service keys are `@xandreed/core/<Name>`. The kits export
  `ConformanceFailure` and `ConformanceCheck` (`conformance.entity.ts`) and use
  core's internal helpers (`conformance.entity.functions.ts`, which are not
  exported). A check
  has an `id`, the one its kit's doc comment lists, and a failure names
  the check it came from. `journalStorageConformance` has its self-test
  here; `sessionsConformance` runs, with its careless plugins, where the
  stock plugins live (`packages/sdk/src/kits.test.ts`). A new check comes with a
  careless plugin that fails it and no other check it is not careless
  about. A check never counts scheduler turns to show that something did
  not happen: it waits on a latch or publishes a probe after.

## Model-facing text

None: core's kernel writes no text a model reads. A failed tool result holds
the tool's own failure, and the texts a kernel host sends (pointers, notes,
tool descriptions, refusals) are the sdk kernel's, inventoried in
`packages/sdk/AGENTS.md`.

See the root AGENTS.md for the enforced zero-baseline rules and checks.
