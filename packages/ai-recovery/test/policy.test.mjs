import assert from "node:assert/strict"
import { test } from "node:test"
import { classify, leaveAlone, mayUsePool, planRecovery, memoryReady, poolCapacity } from "@everyplace/ai-recovery"

test("a manual interruption wins even if a quota reset was recorded", () => {
  const cause = classify({ status: "failed", failure: { class: "usage_limit" }, stopped: true })
  assert.equal(cause, "stopped")
  assert.equal(planRecovery({ cause, armed: { resetAt: 123 } }).state, "ignored")
})

test("a pool retry needs the same live run, no pending approval and permission for an automatic snooze", () => {
  const view = { threadId: "t", latestRunId: "r", status: "failed", activeRunId: null, archived: false,
    settled: false, pendingRequestCount: 0, parentThreadId: null, snoozedUntil: "later", snoozed: true }
  const wake = { runId: "r", autoResume: true, snooze: true, resetAt: "later" }
  assert.ok(mayUsePool("r", "later", wake))
  assert.ok(!mayUsePool("r", "later", { ...wake, autoResume: false }))
  assert.ok(!mayUsePool("r", "later", { ...wake, runId: "stale" }))
  assert.ok(!mayUsePool("r", "later", null))
  assert.ok(leaveAlone(view, "t", "r"))
  assert.equal(leaveAlone(view, "t", "r", "later"), null)
  for (const patch of [{ latestRunId: "new" }, { activeRunId: "new" }, { parentThreadId: "p" }, { archived: true },
    { pendingRequestCount: 1 }, { pendingRequestCount: undefined }, { settled: true }, { snoozedUntil: "changed" }])
    assert.ok(leaveAlone({ ...view, ...patch }, "t", "r", "later"))
})

test("wait for T3, the provider or memory, and stop scheduling after three reviews", () => {
  const input = { cause: "quota", provider: "codex", now: 10, diedAt: 5 }
  assert.deepEqual(planRecovery({ ...input, armed: { resetAt: "tomorrow" } }).wake, { kind: "t3", resetAt: "tomorrow" })
  assert.deepEqual(planRecovery(input).wake, { kind: "capacity", provider: "codex" })
  assert.equal(planRecovery({ ...input, cause: "memory" }).wake.kind, "memory")
  assert.equal(planRecovery({ ...input, cause: "provider_outage", breakerOpen: true }).wake.kind, "breaker")
  assert.equal(planRecovery({ ...input, cause: "restart", deaths: 3 }).wake.kind, "rest")
  assert.equal(planRecovery({ ...input, review: true, reviewAttempts: 3 }).wake.kind, "none")
  assert.equal(memoryReady(610000, 5000, undefined, 0), false)
  assert.equal(memoryReady(610000, 5000, 0, 600000), false)
  assert.equal(memoryReady(610000, 5000, 0, 0), true)
  assert.deepEqual(poolCapacity([{ state: "ready", week: { left: 0, renews: 20 } }, { retriesAt: 18 }], 10),
    { available: false, resetAt: 18 })
})

test("the pool is back when the first usable account has no wait left", () => {
  const out = renews => ({ left: 0, renews })
  const reset = accounts => poolCapacity(accounts, 10).resetAt
  const unknown = { state: "ready", session: out(20), week: out(null) }
  assert.equal(reset([unknown]), undefined)
  assert.equal(reset([unknown, { state: "cooldown", retriesAt: 30 }]), 30)
  assert.equal(reset([{ state: "ready", session: out(20), week: out(90) }]), 90)
  assert.equal(reset([{ state: "cooldown", retriesAt: 18, week: out(90) }]), 90)
  assert.equal(reset([{ state: "ready", week: out(90) }, { state: "cooldown", retriesAt: 18 }]), 18)
  assert.equal(reset([{ state: "signin", week: out(20) }, { state: "paused", week: out(30) }, { state: "ready", week: out(90) }]), 90)
})
