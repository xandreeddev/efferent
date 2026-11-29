# ADR 0041: A turn is cancelled through its journal, whoever holds it

- **Status:** accepted, 26 November 2026
- **Applies to:** `@xandreed/core` (new: `Sessions.cancel` with `CancelOptions`, `OpenSession.closed`, the optional key `cancelled` of the
  `Interrupted` outcome, the sessions kit's `cancel`, `cancel-closed` and `cancel-other-turn`), the session plugin,
  `RunningTurn` (`closed`) and the development journal fixture of `@xandreed/sdk`; the sessions kit's
  `cancel-ordered` and `closed-pending`
- **Amends:** ADR 0010 (a turn whose writer lives can be closed by another writer, on purpose), ADR 0040 (an end
  another writer stores is how a turn learns it was closed)
- **Amended by:** ADR 0044 (a cancel by the holding plugin of a turn another writer closed frees the session here)
- **Skill:** `kernel-architecture` loads this record before an architectural change

## Context

A turn closes on its own scope's exit: the body returns, fails or is interrupted, and the session plugin stores
`core.session.turn.ended` with that outcome. Only the fiber that runs the body can interrupt it, so only the process
that holds the turn can stop it. A host whose interface runs in one place and whose turns run in another (a page that
asks a server to stop, a second request served beside the one that runs the turn, a supervisor of several workers)
had no way to say "stop this turn": `recover` closes a turn whose writer is gone, refuses one this plugin holds
(`SessionBusy`), and is the host's word that the writer is dead, which a stop request is not.

The journal is already where writers meet (ADR 0040): a write of the turn reads it again when its place is taken, and
finds there a turn another writer closed (`NoOpenTurn`). A stop can be a record in it.

## Decision

- **`Sessions.cancel(id, turn): Effect<boolean, TurnFailure>`.** When the journal holds turn `turn` open, it stores
  `core.session.turn.ended` with the outcome `Interrupted` marked `cancelled: true`, announces it and gives true. A
  free session, another turn's number, and a turn that closed before the end could be stored give false and store
  nothing. Unlike `recover`, it does not refuse a turn this plugin holds. Its end is stored at the last place, after
  any note that took it, while the journal still holds the turn open; a place taken every time it is tried is
  `Contended`, and nothing is stored (ADR 0040's rule: `Contended` always means "stored nothing").
- **The mark is an optional key, not a new outcome.** `TurnOutcome`'s `Interrupted` member gains
  `cancelled: Schema.optionalKey(Schema.Literal(true))`, written only when true. A reader of 0.24.0 decodes the new
  end (a struct passes over a key it does not name) as an interrupted turn, which it is; today's reader decodes
  0.24.0's interrupted end as not cancelled. So `JOURNAL_FORMAT` stays 2. `journal-compat.test.ts` holds both: the
  development fixture, recorded again with a cancelled turn, read through a copy of 0.24.0's schema, and an end as
  0.24.0 stored it read through today's. `turnsOf`'s `ClosedRead.outcome` carries the mark as it is.
- **`OpenSession.closed: Effect<TurnOutcome>`**, and the same on `RunningTurn`: it completes when someone other than
  the turn's own scope closed it, and never for a turn its scope closes. A holder under `open`, or a turn another
  writer closed, races its answer against it; a body `turn` runs is interrupted by its own plugin's cancel instead
  (below).
  - A cancel of this plugin completes it at once: the plugin keeps, for each session, the turn it holds, and a cancel
    finds it there.
  - An end another writer stored (a cancel or a recovery of another process, or of another `Sessions` over the same
    store) completes it when a write of the turn finds the journal closed: the holder learns at its next write. A
    body that writes nothing learns at its close.
  - A recovery of this plugin is never one of them: `recover` refuses a turn this plugin holds, as before.
  - A cancel asked once the turn's own end is stored (a listener of that end, say) finds the turn closed, gives false
    and leaves `closed` pending: the turn's scope closed it. The sessions kit's `closed-pending` asks one there.
- **The holder after a cancel.** Its next write is refused (`NoOpenTurn`), and so is a `publish`. Its close stores
  nothing. For a cancel of this plugin it also announces and frees nothing: the cancel announced the end, as the
  turn's own close would (in line after the turn's start and records), and freed the session before the end reached the background,
  so whoever hears of it there may start the next turn, which the late close must not free. For an end another writer
  stored, the close adopts the journal's end and announces it, as a close does today after a recovery.
- **One step decides who holds the turn.** The plugin's map of held sessions says, in one `Ref.modify`, whether the
  session is free here (the cancel claims it while it runs, as `recover` does), held by a turn of this plugin of that
  number, or busy here (a turn opening or closing, a recovery or a cancel running). A cancel of a turn still opening,
  in that window, is `SessionBusy` when the journal holds the turn open, and false otherwise. Each claim of the map
  carries a token of its own, and only that token gives the session back: the end of a turn releases twice (as it
  hands over, and whatever became of the announcement), and a background listener that hears the end may claim the
  session for the next turn in between, which a release by session alone would then drop, routing a cancel of that
  next turn as another writer's.
- **One line of announcements per session.** Every event of a session this plugin stores or says (a turn's start,
  its appends and `transact` records, its live events, its end, a recovery's or a cancel's end) is put in line to be
  announced in the same step that stored it, with no interrupt between the store's answer and the place in line: an
  append, a start, an end, a recovery's and a cancel's store run uninterruptibly from the call to the store to the
  place in line, so a writer interrupted while its store has not answered waits for the answer, however long the
  store takes (below). Each announcement runs
  on a fiber of the plugin once the one before it in the line has ended, publishes the event (its waiting listeners
  heard, then the hand-over to the background and the stream), and only then lets the next one begin. Nothing else
  publishes a session's events. So no stored event is lost or announced twice, whoever is interrupted, and no two
  are heard out of the order stored: a start before its end, a turn's records before its end, an end before the next
  turn's start. It is a line of fibers, each waiting for the one before, not one long-lived fiber per session; it is
  dropped once its last announcement ended. Earlier designs kept the start's place in a state machine, counted the
  records still being announced, and held back what a decision said; each closed one window between a store and its
  announcement and left another (an interrupt between the two lost an event, or a racing cancel announced a start
  twice, or after its end), so the line replaced them all.
- **What waits, and what does not: inside is a fiber, never what a fiber inherits.** A writer waits for its own
  announcement (a waiting listener's failure is the writer's, as before), and the opener of a turn waits for the
  start's. A writer inside the session does not: the fiber running a `transact`'s `decide`, which holds the turn's
  write lock, and a waiting listener's own fiber while an announcement of the session waits for it, whose own event
  is in line after the one it is part of. The plugin tells them by the fiber's id: the decisions under way are kept
  by the id of the fiber that runs each and the session it is of (a `decide` may transact on another session on the
  same fiber), and core marks a waiting listener's call by the id of its fiber
  (`waitingDelivery`, the very event published, none on any other fiber). A fiber either of them forks (a worker, a
  timeout, a race, a concurrent `forEach`), and the body of a `turn` either opens (a fiber the plugin forks), are not
  inside: each writes as any other writer does, a live event it says
  takes the turn's lock and is checked against its close there. So `decide` must not wait for a fiber that writes to
  the turn, a cancel of its own turn included (a cancel takes the turn's lock to store the end): it would wait for the
  lock `decide` holds, and that wait has no bound. It is the caller's misuse, which the plugin does not detect. A listener that waits for one waits until its own
  announcement stops waiting for it (`listenWait`, below). An earlier design marked a `Context.Reference` set around
  each, which every fork inherited: a detached fiber of a decision could put a live event in line after the turn's
  end, and the marks grew with every write a listener made. Events from inside are announced in their place, their
  listeners' failures reported (`core.listener.failed`). A live event a `decide` says is put in line before the
  decision's record and announced once the lock is let go, so a waiting listener of it may write to the turn.
- **Opening.** The start is stored, the turn registered as this plugin's, and the start put in line, in one step,
  the last two under the turn's write lock: a cancel that finds the turn registered takes that lock before it stores
  the end, so its end is never in line before the start. A live event is checked against the turn's close and put
  in line under that lock too (a decision holds it already), so none comes after its turn's end.
  The opener then waits for the start's announcement, and reads whether the turn was closed under the turn's lock;
  if it was (a cancel, its scope closed from another fiber), the opener is refused (`NoOpenTurn`) and the body never
  runs. **Closed means closed, at once:** a cancel marks the turn closed in the step that stores its end, after the
  store kept it and before it is in line, under that lock, so a listener can never find the turn open after its end
  is stored, and an opener whose start's listener returned while a cancel's store was under way waits for the lock
  and sees the cancel. A cancel asked by a waiting listener of the start therefore cancels it: the body never runs.
  A cancel in the moment between the start's store and its registration is `SessionBusy`.
- **A cancel returns once the session is free, but one said to come from a listener.** A cancel of a turn of this
  plugin waits until the end was handed over and the session freed, so a host that stops a turn and then sends the
  next message finds the session free. The one exception is `cancel(id, turn, { fromListener: true })`
  (`CancelOptions`), the asker's word that it is a waiting listener of one of the session's events: the end is in
  line after that event, so that cancel only stores the end and puts it in line, and does not wait for its
  announcement. It is said, never guessed: a worker the listener starts and leaves running that cancels on its own
  leaves it out, and waits. Said from a host's own fiber, it returns before the session is free, so the host's next
  turn opened at once may be `SessionBusy`. A listener that leaves it out waits for the end, which waits for that
  listener until its announcement stops waiting for it (`listenWait`). The turn's own close, which stores nothing after a cancel, waits for
  the cancel's announcement, so a host whose body returned on `closed` finds the session free for its next turn.
- **Ends and the claim.** An end's announcement gives the session back just before it hands the end over (and at
  worst once it ended), and the end's caller (the turn's close, a cancel, a recovery) only waits for it: none of them
  gives the claim back once the end is in line. So whoever hears of the end in the background may open the next
  turn, whose start is in line after that end.
- **Every announcement has its own bound, and a listener past it is cut.** Each announcement waits for
  its waiting listeners `listenWait` at most (`closeWait` when left out), end or not; and an end, once stored, sets a
  deadline `closeWait` from its store on the monotonic clock for every announcement in line up to it, its own
  included. Past either, the announcement stops waiting (core's `PublishOptions.stopWaiting`): the listener it waits
  for is interrupted, waited for by nobody (one inside an uninterruptible step ends when it leaves it), and reported
  once, after the event (`core.listener.failed`); each waiting listener after it is still called and cut the same
  unless it ended as it was called; the event is handed over, and the line goes on. Nothing of a call cut so holds
  the listener back: every later event calls it afresh, and the Core's close interrupts every call still running. An
  earlier draft left the listener running instead, and kept, per listener and session, the calls left, the events
  each missed and a cap on how many could be left: every review of it found its bugs there (calls kept after the
  listener was gone, misses counted on the wrong call, the cap passed by publishes under way at once, a listener
  starved across sessions by eight stuck calls), so it is gone. So no waiting listener holds a session's later events
  past `listenWait`: one that waits for a worker writing to the turn, whose write is in line behind the event it
  holds, and one that never lets a turn's start go, which would hold the body, are cut and the line goes on. The
  publish is never interrupted to stop waiting, so the event is always handed over. The session is held at most
  `closeWait` past the end's store, whatever its listeners do. Notes (ADR 0040) are announced beside the line, each
  under the same `listenWait`, never lost once stored, so a listener of one holds up no turn, and a note may be
  handed over out of the journal's order.
- **A store bounds its own calls; the plugin waits for its answer.** A store's error means the write did not happen,
  and a store must bound its own calls atomically: a call that runs out of time has not committed and will not (a
  database store sets its statement and lock timeouts inside the write's own transaction; a store in memory, in a
  browser's storage or in a SQLite file answers in one step; `directoryJournal`'s lane on a local disk has no bound,
  and holds its callers as long as the disk does). The plugin never gives up on a store call that may still commit:
  the step that stores an event, marks what it marks (a cancel's turn closed) and puts the event in line is one, and
  no interrupt and no timer cuts it. An earlier draft bounded each store call in the plugin (`storeWait`), failing the
  caller as `Unavailable` and interrupting the call behind it; that is wrong, and is gone. A call the plugin gave up
  on could still commit: a directory journal's append still in its lane would write a second record at the same place
  after the next write read the file again, a cancel would let the turn's lock go without marking it closed while its
  end landed, and two such writes would leave records in the journal that were never announced. So a store that
  never answers now holds the turn's write lock, and a caller's own timeout, which waits for that step, without bound,
  by design. A store that breaks the rule (it kept the event and reported a failure) is tolerated, not trusted: the
  plugin then does not know the place, and the next write, the end's included, reads the journal and goes on from what
  it holds; such an event is in the journal and was never announced.
- **A cancel interrupts the body.** `turn` runs its body as a fiber the plugin owns: under the turn's lock, in one
  step, the turn is read as still open and the body forked, so a body is never started once a cancel marked the turn
  closed. A cancel of this plugin interrupts that fiber in the step that stores the end and marks the turn, the
  signal sent at once and waited for by nobody, so nothing of the body runs after the end is stored but its
  finalizers, and `turn` fails with `NoOpenTurn`. The body keeps its caller's interruptibility: one run where
  interrupts are masked (the knowledge step's turns) is not cut by a cancel, and runs on with its writes refused.
  `turn` interrupted itself interrupts the body and waits for it before the end is stored, as when the body ran on
  the caller's fiber, and so does its close for a body it forked and never waited for (the caller interrupted as it
  forked). Only this plugin's cancel interrupts a body: another writer's end is learned at the next write. The body's
  fiber is a child of the caller's, and the turn waits for the body's own end, never for the fibers the body started:
  once the body returned, the fiber stays, interruptibly, until those fibers end, so they live as long as they would
  have on the caller's fiber (until they end, or the caller's fiber does, which interrupts it), and a masked one that
  waits for the caller holds neither the turn's value nor its end. A cancel interrupts the body and what it started;
  a body that has returned is left alone. Which of the two came first is one step: the body has a phase that leaves
  `Running` once, in one `Ref.modify`, for `Returned` (the body's own end, in the step that ends it) or `Stopped` (a
  cancel, the turn's close); only the one that moved it to `Stopped` interrupts the body's fiber, and `turn` is then
  `NoOpenTurn` whatever the body ended with. A cancel that reads the body as running and finds, by the time it
  interrupts, a body that returned cannot cut what that body started: there is no such moment. The fiber a body runs
  on is one per turn, and a long-lived caller keeps each as long as fibers that body started run (they end, or the
  caller's fiber does): a caller that runs many turns whose bodies leave fibers running holds one such fiber for each,
  the price of those fibers living as long as they would on the caller's own. A holder under `open` is the caller's own fiber, which the plugin does not interrupt: it learns
  of the cancel from `closed` or at its next write, and a live event it says checks `closed` under the turn's lock,
  the one the cancel marks it under.
- **A plugin that is gone writes nothing, and drops nothing in line.** Its life is one `Ref`: a phase (open,
  draining, gone), the sessions it holds, and a count of the steps let in to write and of the announcements under
  way. As its scope closes it first, in one step, begins nothing new (a claim, so a turn or a cancel of a free
  session; a note, a recovery, a create, a fork) and takes the turns it holds then, which it gives `closeWait` to
  close, their ends stored and announced: Effect closes the layers of one stack in parallel, so a plugin over this
  one (the tasks plugin, interrupting its tasks' turns) may be closing its turns at that very moment, and refusing
  them would leave them open. Then it is gone: a step that writes and puts what it wrote in line is let in, counted,
  only while the plugin is not gone, in one `Ref.modify`, so a start already admitted is stored, put in line and
  announced whole, and one that is not is refused before its store (`JournalStorageError` `Unavailable`, the plugin
  named as closed; a `publish`, which cannot fail so, `NoOpenTurn`). Then it waits for the count to come to none:
  every event already in line is announced, in order, each under its own `listenWait` and its group's `closeWait`,
  so a close can take one `listenWait` for each event in line. A live event a decision said waits in line for its
  lock only until the plugin is gone, when the decision can store nothing more, so a `decide` that never returns does
  not hold the close. Only then does its announcements' scope, a child of
  its own, close, with nothing left in it, and every waiter has been answered by its own announcement. A waiter is
  told an event was heard only when it was handed over: one whose publish was cut short, or whose hub took nothing
  (`Core` closed under the plugin, which `Core.publish` says as a defect, whatever its listeners did, a failing one
  included), gets a defect, and so does a writer of an
  end, a cancel or a recovery, which waits for that end's announcement and never drops how it ended. A create, a fork
  or a note is let in, in the same step that counts it, only while the plugin is open: one that reached its store as
  the scope began to close is refused before it. A turn whose scope outlives the plugin stays open in the journal, its end
  refused (under `open`, a defect of the scope), until a recovery. The supported order of shutdown is the plugin
  before `Core`: the plugin's layer needs `Core`, so a stack composed over `kernel()` (`Layer.provideMerge(sessions(),
  kernel())`, or `kernel()` provided to the plugin) builds `Core` first and closes it last, and the plugin's close
  announces what is in line while `Core` still takes it. A `Core` closed first, which only a host that builds the two
  in scopes of its own can do, makes every announcement still under way a defect of its waiter, never a success.
- **A cancel of a turn of this plugin takes the turn's write lock.** Storing the end, marking the turn closed and
  putting the end in line, in that order, are one step no interrupt cuts, under that lock, so no write of the turn comes between and the
  turn's close, which takes the lock too, sees the mark. The cancel waits for a write under way; while a `transact`'s
  decision runs it is `SessionBusy`, so a `decide` that cancels its own turn is refused rather than waiting for
  itself. The claim of a free session and every step that gives it back run where no interrupt comes between (the
  waits alone are interruptible), as `recover`'s do, and the end's announcement gives the claim back, so a cancel or
  a recovery cut short never leaves a session held, nor an end it stored unannounced: the session is free once the
  end is handed over, `closeWait` at most after the end's store.
- **A listener that throws.** A handler that throws as it is called, before it gives an effect, is that listener's
  failure in `Core` (`ListenerFailed`, or a report in the background), never a defect of the publisher: it cannot stop
  an announcement, nor a background listener's loop.
- **A cancel that races a body that returned** records the turn as cancelled when its end is stored before the
  turn's own; the turn's close then stores nothing.

## The holder's view, by where the cancel comes from

| Cancelled by | `closed` completes | Next write | The holder's close |
|---|---|---|---|
| this plugin | at once | `NoOpenTurn` | stores, announces and frees nothing |
| another `Sessions` of the process, another process | at the next write | `NoOpenTurn`, completing `closed` | adopts the journal's end, announces it, frees the session |

Two `Sessions` over one store in one process share one `Core`: a cancel through the one that does not hold the turn
is announced by it and again by the holder's close. Processes have a `Core` each, so between processes each hears it
once. So a request handler beside the runner in one process cancels through the same `Sessions` instance the runner
uses. The holder's close keeps announcing an end it adopts: a holder whose turn another process closed hears of it
only so, and the sessions kit's `recovered-writer` holds that. The kit's careless `pooled` subject shows the twice-heard
case. A turn whose holder is a cancel of this plugin that found it closed by another writer has its `closed` completed
with that writer's end at once. Amended by ADR 0044: that cancel also closes the turn here with that writer's end, as a
cancel of this plugin closes one (its writes refused, its close storing, announcing and freeing nothing, the end
announced here and the session freed), unless the turn's own scope is closing it; the cancel stored nothing and still
gives false.

## A stop says why (amended)

A host had no one signal that a turn was stopped, or why: `closed` gave the end's outcome, a cancel's or a recovery's
(an expiry's was a recovery's, ADR 0044), and a refusal was `NoOpenTurn` in words. A stop now has a cause, declared
once, `TurnStop`: `cancelled` (a cancel, of this plugin or of another writer), `expired` (the turn's claim ran out, ADR
0044), `recovered` (a recovery closed it under its writer) or `closing` (the session plugin holding it is closing).
The turn records the first cause it is given (`Turn.stop`); `closed` completes with it, and every refusal of the turn
after it is `NoOpenTurn` carrying it as `stop`, with `began` on a refusal `turn`'s caller gets: false when the turn
was stopped before its body ran (while it opened), true when its body was stopped running. `stopOf(error)` reads both
off any failure (`Stopped`), so a host never matches a tag or a message. An expiry's end is `Abandoned` marked
`expired`, an optional key as `cancelled` is on `Interrupted`, so a holder tells it from a recovery's; a reader of
0.24.0 reads an abandoned turn, and today's reads 0.24.0's abandoned end as a recovery's. `NoOpenTurn` stays the reason,
with optional fields: most hosts compared the reason, and a new one would have stopped matching silently.

| Stopped by | `closed` gives | `turn` fails with | A later write gets | `began` |
|---|---|---|---|---|
| a cancel of this plugin | `cancelled`, at once | `NoOpenTurn`, `stop: cancelled` | `NoOpenTurn`, `stop: cancelled` | true for a running body, false for one that never ran |
| a cancel of another writer | `cancelled`, at the holder's next write | the body runs on; its next write is refused | `NoOpenTurn`, `stop: cancelled` | not said |
| an expiry here (the holder's own write past the claim, or the next `open`, `turn` or `note`) | `expired`, at once | `NoOpenTurn`, `stop: expired` | `NoOpenTurn`, `stop: expired` | as for a cancel here |
| an expiry by another writer | `expired`, at the holder's next write | the body runs on; its next write is refused | `NoOpenTurn`, `stop: expired` | not said |
| a recovery (another writer's, while the holder lives) | `recovered`, at the holder's next write | the body runs on; its next write is refused | `NoOpenTurn`, `stop: recovered` | not said |
| the plugin closing | `closing`, as the close begins | the body runs on within `closeWait`; once the plugin is gone its end is refused, `NoOpenTurn`, `stop: closing` | let in until the plugin is gone, then `NoOpenTurn`, `stop: closing` | true on `turn`'s end; not said on a write |
| its own scope | never | the body's own exit | `NoOpenTurn`, no `stop` | none |
| its body returning past its claim | never | the body's own exit; the end is stored `Abandoned`, `expired` | none: the turn is closed | none |

A turn has one stop: the first cause it is given is the one `closed` gives and every refusal says, so a cancel or an
expiry of a turn already told `closing` is refused as `closing`. The last two rows are no stop: nobody but the turn's
scope closed it. A cancel of another writer, an expiry by another
writer and a recovery reach a body under `turn` only at its next write, which is refused: the journal is the only
channel between processes, and the holder's plugin interrupts only a body it stopped itself. The sessions kit checks
each cause (`stop-cancelled`, its body stopped running and before it ran, and another writer's cancel under a holder;
`stop-recovered`; `stop-expired` for a subject that `claims`; `stop-closing` for one that `closes`, which builds its
plugin in the scope the kit closes), and a careless subject that loses one cause fails that check alone.

## Consequences

- A host stops a turn from anywhere that reaches its store: a request handler beside the one that runs the turn calls
  `cancel` on its own `Sessions`; a body `turn` runs is interrupted, a runner under `open` races its answer against
  `closed` and stops, and the turn's close stores nothing.
- A turn whose body writes nothing and waits for no `closed` learns of a cancel from another process only at its
  close: it runs to its end, and its records after the cancel are refused. That is the price of a journal that is
  the only channel between writers.
- `Sessions` gains `cancel`; `OpenSession` and `RunningTurn` gain `closed`. A hand-written one must add them.
- Once a publisher's wait has run out on one listener, each later waiting listener of that event that suspends is cut
  too, so one stuck waiting listener costs the others their run on every event: a waiting listener must be quick, and
  slow work belongs in a background listener or on a fiber of its own the listener does not wait past its bound for
  (the learn track's naming of sessions reads its store so).
- `outcomeOf(exit)` still writes no mark: a turn's own interrupt is not a cancel.
- The development journal fixture holds a turn cancelled while it ran, in a conversation of its own.

## Rejected

- **A new outcome, `Cancelled`.** A reader of 0.24.0 would refuse the end (the outcome's union has no such member),
  which bumps the journal format. The mark keeps every reader of today's format.
- **Cancelling through `Core` alone, a live event the holder listens for.** It reaches only listeners of one process,
  stores nothing a later reader sees, and races the end the holder stores.
- **`recover` with a flag.** `recover` is the host's word that the writer is gone, and refuses a turn this plugin holds
  for that reason; a cancel is said while the writer lives.
- **Interrupting the holder's fiber from the cancel.** The kernel runs no body; the host does. `closed` gives the
  host the moment, and the host decides what to stop.

## What would reopen this

- Writes from several processes to one store (ADR 0024's "later work"): a cancel would want the holder told without
  waiting for its next write.
- A host that needs a cancel's reason or who asked for it in the journal: the mark would grow into data, and that is a
  change of the end's shape a reader of today's format must still decode.
