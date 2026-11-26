---
"@xandreed/sdk": minor
---

`openAiCompatibleModel` serves every model role through Effect AI's `LanguageModel`: `generateText` sends one request with no `stream` and reads the answer whole; `generateObject` asks for a structured answer as a strict JSON schema (`response_format` of type `json_schema`) and decodes it by Effect AI's `OpenAiStructuredOutput` rules, refusing a schema they cannot make strict before anything is sent; a user's image (bytes or an address) and a PDF's bytes are sent beside the text, each at most `OPENAI_COMPATIBLE_FILE_LIMIT` (20 MiB), any other file refused in words; `OpenAiCompatibleRequest`, provided around a call, adds that call's own body fields over the layer's `extra`; and `streamText` hands each tool call's parameters on as they come (`tool-params-start`, `-delta`, `-end`). `modelAnswer` takes `onToolParams`, which is handed each piece with the call's id and the tool's name (`ToolParamsPiece`); what it stores is unchanged.
