# @everyplace/ai-recovery

The default export path provides pure functions for deciding when to retry a terminal agent run. Requires Node 22.12 or newer. The optional `/claims` module uses Node SQLite.

```js
import { classify, planRecovery } from "@everyplace/ai-recovery"

const cause = classify({ status: "failed", failure: { class: "usage_limit" } })
const plan = planRecovery({ cause, provider: "codex", now: 3000, diedAt: 1000 })
// plan.wake is { kind: "capacity", provider: "codex" }
```

All clock values are milliseconds. Pass the original T3 reset string through `armed.resetAt`. An armed quota retry belongs to T3. The supervisor waits for a new run. Only Teleproxy checks `mayUsePool` for an explicitly permitted alternative account and verifies that the same provider, model and session are still current.

Check `leaveAlone` against a fresh thread snapshot immediately before dispatch. A manual stop, pending request, active run, archived or settled thread or delegation blocks automatic retry. A caller must also enforce its exclusions, persist attempts, deduplicate sends and retain the claim after an ambiguous timeout. The supervisor observes two failures, waits on the third, and allows at most three daily reviews after release.

Use `openQuotaClaims(t3Home)` from `@everyplace/ai-recovery/claims` to coordinate quota recovery processes on one computer. Call `claims.claim(runId)` immediately before sending. Teleproxy passes a second argument, `threadId`, to reserve the thread for 15 minutes. A false result means another process has the claim or the thread is on hold. Release a winning claim with `claims.release(runId)` only if `failedToStart(result)` confirms the CLI never started. Always call `claims.close()` when done. A nonzero exit or timeout can mean the message was accepted.

Run `pnpm --filter @everyplace/ai-recovery test`. The workspace package is private. The repository license applies.
