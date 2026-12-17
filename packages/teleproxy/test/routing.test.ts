import assert from "node:assert/strict"
import test from "node:test"
import { Router, affinityKey, parseLimits, remaining, type Candidate } from "../src/routing.ts"

const account = (id: string, renews: number): Candidate => ({
  id, provider: "codex", busy: 0, lastUsed: 0, blockedUntil: 0, week: { left: 40, renews },
})

test("earliest renewal, then sticky prefix, except when actually out of quota or cooling down", () => {
  const a = account("a", 9000), b = account("b", 5000)
  const router = new Router()
  const key = affinityKey("codex", "m", "private-key")
  const pick = () => router.choose([a, b], "codex", "m", key, 1000)
  assert.equal(pick(), b)
  a.session = { left: 30, renews: 3000 }
  assert.equal(pick(), b)
  assert.equal(router.choose([a, b], "codex", "m", undefined, 1000), a)
  b.week!.left = 0
  assert.equal(pick(), a)
  a.blockedUntil = 7000
  assert.equal(pick(), undefined)
  assert.equal(router.choose([a, b], "codex", "m", key, 5000), b)
  assert.equal(router.choose([a, b], "claude", "m", key, 5000), undefined)
})

test("normalize provider limits, including scoped exclusions", () => {
  const limits = parseLimits("codex", { rate_limit: {
    primary_window: { used_percent: 67, reset_after_seconds: 10, limit_window_seconds: 18000 },
    secondary_window: { used_percent: 15, reset_at: 300, limit_window_seconds: 604800 },
  } }, 1000)
  assert.deepEqual(limits, { session: { left: 33, renews: 11000 }, week: { left: 85, renews: 300000 } })
  const a = { ...account("test", 5000), provider: "claude" as const, ...parseLimits("claude", {
    limits: [{ kind: "weekly_scoped", scope: { model: { id: "opus" } }, percent: 100, resets_at: "2030-01-01T00:00:00Z" }],
  }, 0) }
  const router = new Router()
  assert.equal(router.choose([a], "claude", "opus", undefined, 0), undefined)
  assert.equal(router.choose([a], "claude", "sonnet", undefined, 0), a)
})

test("an active cache key stays on its account for one sliding hour", () => {
  const router = new Router()
  const a = account("a", 19_000_000), b = account("b", 18_000_000)
  const pick = (minute: number) => router.choose([a, b], "codex", "m", "prefix", minute * 60_000)
  assert.equal(pick(0), b)
  a.week!.renews = 17_000_000
  assert.equal(pick(45), b)
  assert.equal(pick(90), b)
  assert.equal(pick(150), a)
})

test("each Claude family accepts weekly, versioned and display-name limits", () => {
  const resets_at = "2030-01-01T00:00:00Z"
  const weekly = { utilization: 94, resets_at }
  const direct = parseLimits("claude", {
    seven_day_opus: weekly, seven_day_sonnet: weekly, seven_day_haiku: weekly, seven_day_fable: weekly,
  }, 0)
  for (const family of ["opus", "sonnet", "haiku", "fable"]) {
    const id = "claude-" + family + (family === "fable" ? "-5-2" : "-5-5")
    assert.equal(remaining(direct, 0, id).left, 6)
    const scoped = (model: { id?: string, display_name?: string }) => parseLimits("claude", {
      limits: [{ kind: "weekly_scoped", scope: { model }, percent: 96, resets_at }],
    }, 0)
    assert.equal(remaining(scoped({ id }), 0, family).left, 4)
    assert.equal(remaining(scoped({ display_name: family.toUpperCase() }), 0, id).left, 4)
  }
})
