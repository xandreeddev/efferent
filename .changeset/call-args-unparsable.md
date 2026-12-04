---
"@xandreed/sdk": patch
---

A tool call whose arguments do not read as a JSON object never reaches its tool: `callTool` stores a failed result that says the call arrived incomplete (`IncompleteArguments`, text cut before it is whole JSON, as when a call outgrew the answer's output cap) or that its arguments are no object (`ArgumentsNotAnObject`), so the model can send the work in smaller calls in the same turn. The OpenAI-compatible provider hands such arguments on as the text that came, streamed or whole, whatever the finish says, and a streamed call's span counts the chunks it could not read (`efferent.model.chunks_dropped`).
