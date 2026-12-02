---
"@xandreed/core": minor
"@xandreed/sdk": minor
---

A note of a record of the conversation is refused while a turn is open (`SessionRefused` `ConversationInTurn`), so it never lands between a tool call and its result; the sessions kit checks it (`note-conversation`). `turnsOf` leaves out notes taken after the last turn until the next turn opens. The facts tools and the knowledge step decide the ids they store with `transact`, and count `Contended` as busy.
