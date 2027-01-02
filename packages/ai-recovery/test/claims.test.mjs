import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { promisify } from "node:util"
import { openQuotaClaims } from "@everyplace/ai-recovery/claims"

function environment(t) {
  const home = mkdtempSync(join(tmpdir(), "quota-claims-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

test("one process wins per home and run, including across pool and supervisor restarts", async t => {
  const home = environment(t)
  const compete = thread => promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { openQuotaClaims } from "${import.meta.resolve("@everyplace/ai-recovery/claims")}"
    const claims = openQuotaClaims(process.argv[1])
    console.log(claims.claim("r", process.argv[2] || undefined))
    claims.close()
  `, home, thread])
  const attempts = await Promise.all([compete("t"), compete(""), compete("t"), compete("")])
  assert.equal(attempts.filter(result => result.stdout.trim() === "true").length, 1)
  assert.equal(statSync(join(home, "everyplace-recovery.sqlite")).mode & 0o777, 0o600)
  const other = openQuotaClaims(environment(t))
  t.after(() => other.close())
  assert.equal(other.claim("r"), true)
  const reopened = openQuotaClaims(home)
  t.after(() => reopened.close())
  assert.equal(reopened.claim("r"), false)
  assert.equal(reopened.claim("new-run"), true)
  reopened.release("new-run")
  assert.equal(reopened.claim("new-run"), true)
})

test("a pool cooldown expires without allowing a replay of a previously claimed run", t => {
  const home = environment(t)
  const first = openQuotaClaims(home, 0)
  assert.equal(first.claim("old", "t"), true)
  assert.equal(first.claim("new", "t"), false)
  first.close()
  const next = openQuotaClaims(home, 16 * 60_000)
  t.after(() => next.close())
  assert.equal(next.claim("old"), false)
  assert.equal(next.claim("new", "t"), true)
})

test("the supervisor honors a Teleproxy attempt made before upgrading", t => {
  const home = environment(t)
  const legacy = new DatabaseSync(join(home, "everyplace-recovery.sqlite"))
  legacy.exec(`
    CREATE TABLE attempts (thread TEXT PRIMARY KEY, run TEXT UNIQUE, at TEXT);
    INSERT INTO attempts VALUES ('t', 'previous', '1970-01-01T00:00:00.000Z');`)
  legacy.close()
  const claims = openQuotaClaims(home, 60_000)
  t.after(() => claims.close())
  assert.equal(claims.held("t"), true)
  assert.equal(claims.claim("previous"), false)
})

test("migrates user_version 0, stays read-only under a concurrent write lock when clean, prunes expired rows and indexes at", t => {
  const home = environment(t)
  const file = join(home, "everyplace-recovery.sqlite")

  // Legacy user_version = 0 database with only attempts table.
  const legacy = new DatabaseSync(file)
  legacy.exec(`
    CREATE TABLE attempts (thread TEXT PRIMARY KEY, run TEXT UNIQUE, at TEXT);
    INSERT INTO attempts VALUES ('t-legacy', 'r-legacy', '2026-01-01T00:00:00.000Z');
  `)
  assert.equal(legacy.prepare("PRAGMA user_version").get().user_version, 0)
  legacy.close()

  const base = Date.parse("2026-01-01T00:05:00.000Z")
  const migrated = openQuotaClaims(home, base)
  assert.equal(migrated.held("t-legacy"), true)
  assert.equal(migrated.claim("r-legacy"), false)
  migrated.close()

  // Verify user_version = 1, rollback journal mode, 0o600 permissions, and EXPLAIN QUERY PLAN index usage.
  const inspect = new DatabaseSync(file)
  t.after(() => inspect.close())
  assert.equal(inspect.prepare("PRAGMA user_version").get().user_version, 1)
  assert.equal(inspect.prepare("PRAGMA journal_mode").get().journal_mode, "delete")
  assert.equal(existsSync(file + "-wal"), false)
  assert.equal(existsSync(file + "-shm"), false)
  assert.equal(statSync(file).mode & 0o777, 0o600)

  const planText = sql => inspect.prepare("EXPLAIN QUERY PLAN " + sql).all().map(row => row.detail).join(" ")
  const combinedPlan = planText("SELECT EXISTS(SELECT 1 FROM attempts WHERE at < '2026-01-01T00:00:00.000Z'), EXISTS(SELECT 1 FROM quota_claims WHERE at < '2026-01-01T00:00:00.000Z')")
  assert.match(combinedPlan, /attempts_at_idx/)
  assert.match(combinedPlan, /quota_claims_at_idx/)
  assert.match(planText("DELETE FROM attempts WHERE at < '2026-01-01T00:00:00.000Z'"), /attempts_at_idx/)
  assert.match(planText("DELETE FROM quota_claims WHERE at < '2026-01-01T00:00:00.000Z'"), /quota_claims_at_idx/)

  // Clean read-only open succeeds immediately under a concurrent BEGIN IMMEDIATE write lock without SQLITE_BUSY.
  inspect.exec("BEGIN IMMEDIATE")
  try {
    const reader = openQuotaClaims(home, base + 60_000)
    try {
      assert.equal(reader.held("t-legacy"), true)
      assert.equal(reader.held("unknown"), false)
    } finally {
      reader.close()
    }
  } finally {
    inspect.exec("ROLLBACK")
  }

  // Post-v1 unmigrated attempt written directly into attempts is detected and migrated into quota_claims.
  inspect.prepare("INSERT INTO attempts VALUES (?, ?, ?)").run("t-post", "r-post", "2026-01-01T00:06:00.000Z")
  const afterUnmigrated = openQuotaClaims(home, base + 2 * 60_000)
  assert.equal(afterUnmigrated.claim("r-post"), false)
  afterUnmigrated.close()

  // Expiry pruning triggers when attempts (15m) or quota_claims (7d) expire.
  const afterAttemptExpiry = openQuotaClaims(home, base + 20 * 60_000)
  assert.equal(afterAttemptExpiry.held("t-legacy"), false)
  assert.equal(afterAttemptExpiry.held("t-post"), false)
  assert.equal(afterAttemptExpiry.claim("r-legacy"), false)
  afterAttemptExpiry.close()

  const afterClaimExpiry = openQuotaClaims(home, base + 8 * 86_400_000)
  t.after(() => afterClaimExpiry.close())
  assert.equal(afterClaimExpiry.claim("r-legacy"), true)
})
