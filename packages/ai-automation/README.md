# @everyplace/ai-automation

Route events to one local agent session per subject. The package uses Node's built-in SQLite and has no runtime dependencies. The host authenticates the source, checks permissions and runs the agent.

```js
import { routeDelivery } from "@everyplace/ai-automation"

const receipt = await routeDelivery({
  file: "/var/lib/agent/events.sqlite",
  scope: JSON.stringify([account, grant, webhook, project, runner]),
  subject: "owner/repo#42",
  delivery: "comment-123",
}, async previous => {
  const session = previous ?? await startSession()
  const accepted = await send(session, message)
  return accepted ? { status: "delivered", session } : { status: "uncertain" }
})
```

Include the account, authorization, project and runner in the scope. Choose the subject from trusted metadata. Never take a resume id from the incoming message. Use a distinct delivery id per event, stable across retries.

For a session that can change projects, include a hash of the project and provider as `binding` in your result. The next callback receives the stored binding as its second argument. Compare it with the current session before sending.

A confirmed callback returns `delivered` or `queued`, the session id and an optional `via` name. `gone` clears the session. Return `failed` only if nothing was sent and retrying is safe. `uncertain` and thrown errors prevent automatic retries and block new deliveries for that subject. Inspect the agent before granting a fresh scope.

Same-process deliveries for a subject run in order. Other processes on this machine get `busy` and should retry later. After a sender crashes, a repeat returns `uncertain` and later deliveries return `blocked`. The process check assumes a local filesystem and one PID namespace. A reused PID conservatively keeps the route busy.

Use a private directory. The file keeps hashed keys, session ids, optional bindings, sender PIDs during delivery and receipts until removed. No prompt or request body is stored. Use a new file only after reconciling outstanding sends.

Run `pnpm --filter @everyplace/ai-automation test`.
