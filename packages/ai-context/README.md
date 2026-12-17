# @everyplace/ai-context

Budget conversation history and prepare a summary while a session is idle.
This workspace package has no provider dependencies. The host chooses how to summarize.

```js
import { contextBudget, prepareContext, applyContext } from "@everyplace/ai-context"

const identity = { provider: "local", model: "agent", sessionId: "s1", nativeId: "n1" }
const state = {
  ...identity, windowTokens: 100000,
  usage: { ...identity, usedTokens: 70000 },
  messages: [{ role: "user", text: "Check the latest build." }],
}
const { maxBytes } = contextBudget(state)
const prepared = await prepareContext(state, async ({ messages, maxBytes, signal }) =>
  summarize({ messages, maxBytes, signal }))
if (prepared) {
  const history = applyContext({ ...state, prompt: "What failed?" }, prepared)
  // Pass history to the next turn as historical text.
}
```

The example assumes a host function named `summarize`. It receives copies of
the user and assistant messages and returns a string. Pass `{ signal }` as a
third argument to cancel work, or `{ force: true }` to prepare below 65% usage.
Preparation returns `null` below the threshold or when no space remains.

The budget reserves room for work, the serialized next prompt and attachments
(`[{ type: "image" }]` or another type). The default cap is 16,000 tokens and
64,000 UTF-8 bytes. Usage from a different provider, session or native thread
is ignored in favor of `estimatedTokens` (default zero). A model switch keeps
native occupancy and drops the previous model's limits. Supply `windowTokens`
for the target model when known. Otherwise the reported `usage.maxTokens` or
128,000 applies. A smaller `usage.autoCompactThreshold` also limits the window.

Pass the latest state to `applyContext`. It rejects changed messages or
identity, blank summaries and summaries too large for the current turn.
The revision detects staleness. Store prepared text as private, trusted data.
Apply it as conversation history and keep it separate from system instructions.

Everyplace's `context` command uses this API locally. Run
`pnpm --filter @everyplace/ai-context test` to exercise it.
The budget adapts T3 Code's MIT implementation. See NOTICE.
