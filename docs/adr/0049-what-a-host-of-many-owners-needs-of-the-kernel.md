# ADR 0049: What a host of many owners needs of the kernel

- **Status:** accepted, 29 November 2026
- **Applies to:** `@xandreed/core` (new: `NotAdmitted`, `Admission.owner`; changed: `Admit`)
- **Amends:** ADR 0045 (an admission is told the owner, and refuses with `NotAdmitted`)
- **Skill:** `kernel-architecture` loads this record before an architectural change

## Context

A host built on the kernel keeps an operator's long-term memory per owner (ADRs 0046 and 0048), the passages of the
files people attach (ADR 0047), and erases by owner, conversation and source. Building it found places where the host
had to reach past the contracts, or could not do what it needed at all:

- **An admission could not decide per owner.** `Admit` was told the session and the turn, not whose it is, so a host
  that rations turns per person read the header again inside its transaction. Its type was generic in the error of
  the start it wraps, so a host's own refusal was any `SessionRefused`, which a host made by hand with a reason of the
  kernel's.

## Decision

- **An admission is told the owner, and refuses in a type of its own.** `Admission` carries `owner`, the session's
  owner as its header names it: the session's own, never its root's (a helper's or a task's session is admitted under
  the owner it was created with, as the host made it). `Admit` is `<A>(start: Effect<A, JournalStorageError>,
  admission) => Effect<A, JournalStorageError | NotAdmitted>`: the start's error is what a store's append fails
  with, and a host says no with `NotAdmitted` and its own words, which the session plugin turns into `SessionRefused`
  with the reason `NotAdmitted`. The value stays generic, so an admission cannot make a start up: it lets a turn
  through only by running the start. The sessions kit's admission records the owner it was told
  (`admit-refused`), and a careless plugin that hands it another owner fails that check alone.

## Rejected

- **The root's owner in the admission.** Admission is around a turn of one session, before any chain is read; a host
  that rations by the root reads `conversationOwner` itself. The header is what the plugin already holds.
- **Keeping `SessionRefused` as the host's refusal.** A host had to name a reason of the kernel's, and could name any
  other (`SessionBusy`, which the plugin and every caller read as "try again").

## Consequences

- A host's `Admit` written for ADR 0045 changes: it fails with `NotAdmitted({ message })` where it failed with
  `SessionRefused({ reason: "NotAdmitted", message })`, and any other failure of its own is a `JournalStorageError`.
  What a caller of `turn` or `open` sees is unchanged.

## What would reopen this

- A host that must admit by something the header does not hold (the root's owner, a plan the session names): the
  admission would be handed the journal's chain.

A change to this decision is a new record that supersedes this one; this one is not edited.
