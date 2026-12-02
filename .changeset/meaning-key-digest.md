---
"@xandreed/sdk": minor
---

A vector's key holds no sentence (ADR 0049): `meaningKey` is the model and the SHA-256 of the text, and `withOwnedKnowledgeByMeaning` drops the owner's space at the next request when it still holds the vector of a forgotten memory (`forgottenTexts`). Every vector is embedded again once under its new key.
