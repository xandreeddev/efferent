# ADR 0041: A turn is cancelled through its journal, whoever holds it

- **Status:** accepted, 26 November 2026
- **Applies to:** `@xandreed/core` (new: `Sessions.cancel` with `CancelOptions`, `OpenSession.closed`, the optional key `cancelled` of the
  `Interrupted` outcome, the sessions kit's `cancel`, `cancel-closed` and `cancel-other-turn`), the session plugin,
  `RunningTurn` (`closed`) and the development journal fixture of `@xandreed/sdk`; the sessions kit's
  `cancel-ordered` and `closed-pending`
- **Amends:** ADR 0010 (a turn whose writer lives can be closed by another writer, on purpose), ADR 0040 (an end
  another writer stores is how a turn learns it was closed)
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
  the turn's own scope closed it, and never for a turn its scope closes. A host races its answer against it.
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
  place in line, so a writer interrupted while its store has not answered waits for the answer. Each announcement runs
  on a fiber of the plugin once the one before it in the line has ended, publishes the event (its waiting listeners
  heard, then the hand-over to the background and the stream), and only then lets the next one begin. Nothing else
  publishes a session's events. So no stored event is lost or announced twice, whoever is interrupted, and no two
  are heard out of the order stored: a start before its end, a turn's records before its end, an end before the next
  turn's start. It is a line of fibers, each waiting for the one before, not one long-lived fiber per session; it is
  dropped once its last announcement ended. Earlier designs kept the start's place in a state machine, counted the
  records still being announced, and held back what a decision said; each closed one window between a store and its
  announcement and left another (an interrupt between the two lost an event, or a racing cancel announced a start
  twice, or after its end), so the line replaced them all.
- **What waits, and what does not.** A writer waits for its own announcement (a waiting listener's failure is the
  writer's, as before), and the opener of a turn waits for the start's. A writer inside the session does not: a
  waiting listener of one of its announcements, and what that listener forks while the announcement runs, whose own
  event is in line after the one it is inside of; and a `transact`'s `decide`, which holds the turn's write lock. Each
  is marked by a `Context.Reference` that holds only while the announcement or the decision runs, so a worker a
  listener leaves running writes as any other once it ended. Their events are announced in their place, their
  listeners' failures reported (`core.listener.failed`). A live event a `decide` says is put in line before the
  decision's record and announced once the lock is let go, so a waiting listener of it may write to the turn.
- **Opening.** The start is stored, the turn registered as this plugin's, and the start put in line, in one step,
  the last two under the turn's write lock: a cancel that finds the turn registered takes that lock before it stores
  the end, so its end is never in line before the start. A live event is checked against the turn's close and put
  in line under that lock too (a decision holds it already), so none comes after its turn's end.
  The opener then waits for the start's announcement; if the turn was closed by then (a cancel, its scope closed
  from another fiber), the opener is refused (`NoOpenTurn`) and the body never runs. A cancel asked by a waiting
  listener of the start therefore cancels it: the body never runs. A cancel in the moment between the start's store
  and its registration is `SessionBusy`.
- **A cancel returns once the session is free, but one said to come from a listener.** A cancel of a turn of this
  plugin waits until the end was handed over and the session freed, so a host that stops a turn and then sends the
  next message finds the session free. The one exception is `cancel(id, turn, { fromListener: true })`
  (`CancelOptions`), the asker's word that it is a waiting listener of one of the session's events: the end is in
  line after that event, so that cancel only stores the end and puts it in line, and does not wait for its
  announcement. It is said, never guessed: a worker the listener starts and leaves running that cancels on its own
  leaves it out, and waits. Said from a host's own fiber, it returns before the session is free, so the host's next
  turn opened at once may be `SessionBusy`. A listener that leaves it out waits for the end, which waits for that
  listener until the close's `closeWait` cuts it. The turn's own close, which stores nothing after a cancel, waits for
  the cancel's announcement, so a host whose body returned on `closed` finds the session free for its next turn.
- **Ends and the claim.** An end's announcement gives the session back just before it hands the end over (and at
  worst once it ended), and the end's caller (the turn's close, a cancel, a recovery) only waits for it: none of them
  gives the claim back once the end is in line. So whoever hears of the end in the background may open the next
  turn, whose start is in line after that end.
- **One `closeWait` bounds the whole close.** An end, once stored, sets a deadline `closeWait` from its store on the
  monotonic clock for every announcement in line up to it, its own included: past it, a waiting listener still
  running is cut short (and reported), and each event is handed over all the same, in order. A publish cut before it
  even began handed nothing over, which its own step before the hand-over tells, and is published again, its
  listeners cut at once, so no event is lost however late. The session is held at most `closeWait` past the end's
  store, whatever its listeners do. A waiting listener that never returns holds the announcements after it in the
  line, a turn's later records and live events among them, until the next end's deadline; it never holds them past
  it. Notes (ADR 0040) are announced beside the line, never lost once stored, so a listener of one holds up no turn,
  and a note may be handed over out of the journal's order.
- **A cancel of a turn of this plugin takes the turn's write lock.** Storing the end and putting it in line, marking
  the turn, are one step no interrupt cuts, under that lock, so no write of the turn comes between and the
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
with that writer's end at once.

## Consequences

- A host stops a turn from anywhere that reaches its store: a request handler beside the one that runs the turn calls
  `cancel` on its own `Sessions`; the runner races its answer against `closed` and stops, and its close stores nothing.
- A turn whose body writes nothing and waits for no `closed` learns of a cancel from another process only at its
  close: it runs to its end, and its records after the cancel are refused. That is the price of a journal that is
  the only channel between writers.
- `Sessions` gains `cancel`; `OpenSession` and `RunningTurn` gain `closed`. A hand-written one must add them.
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
