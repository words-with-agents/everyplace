# @everyplace/ai-recovery

Pure ES module for deciding when to retry a terminal agent run. Requires Node 22.12 or newer. It never opens a database or sends a message.

```js
import { classify, planRecovery } from "@everyplace/ai-recovery"

const cause = classify({ status: "failed", failure: { class: "usage_limit" } })
const plan = planRecovery({ cause, provider: "codex", now: 3000, diedAt: 1000 })
// plan.wake is { kind: "capacity", provider: "codex" }
```

All clock values are milliseconds. Pass the original T3 reset string through `armed.resetAt`. An armed quota retry belongs to T3. The supervisor waits for a new run. Only Teleproxy checks `mayUsePool` for an explicitly permitted alternative account and verifies that the same provider, model and session are still current.

Check `leaveAlone` against a fresh thread snapshot immediately before dispatch. A manual stop, pending request, active run, archived or settled thread or delegation blocks automatic retry. A caller must also enforce its exclusions, persist attempts, deduplicate sends and retain the claim after an ambiguous timeout. The supervisor observes two failures, waits on the third, and allows at most three daily reviews after release.

Run `pnpm --filter @everyplace/ai-recovery test`. The workspace package is private. The repository license applies.
