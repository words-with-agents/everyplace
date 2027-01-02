import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test, { type TestContext } from "node:test"
import { closeClaudeRotation, selectClaude } from "../src/claude-rotation.ts"
import { Router } from "../src/routing.ts"
import { recordUsage } from "../src/usage.ts"

const DAY = 86_400_000

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "teleproxy-limits-"))
  t.after(() => {
    closeClaudeRotation(dir)
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

/** Runs `change` on the file, then advances the maintenance clock to let the next access run its hourly cleanup again. */
function edit(file: string, change: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(file)
  change(db)
  db.exec("UPDATE store_maintenance SET at = at - 3600000")
  db.close()
}

test("teleproxy.db keeps 90 days of counters", (t) => {
  const dir = folder(t)
  recordUsage(dir, true).close()
  const file = join(dir, "teleproxy.db")
  const day = (ago: number) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10)
  edit(file, (db) => {
    db.exec(`INSERT INTO requests VALUES ('${day(120)}', 'e', 'r', 1, 0, 1, 1), ('${day(10)}', 'e', 'r', 1, 0, 1, 1);
      INSERT INTO client_tokens VALUES ('${day(120)}', 'e', 'c', 1, 1, 1, 1, 1), ('${day(10)}', 'e', 'c', 1, 1, 1, 1, 1);
      INSERT INTO prompt_signals VALUES ('${day(120)}', 's', 1), ('${day(10)}', 's', 1)`)
  })
  recordUsage(dir, false).close()
  const db = new DatabaseSync(file, { readOnly: true })
  for (const table of ["requests", "client_tokens", "prompt_signals"])
    assert.deepEqual(db.prepare(`SELECT day FROM ${table}`).all().map((row: any) => row.day), [day(10)], table)
  db.close()
})

test("claude-rotation.db drops long-expired cooldowns and keeps the newest session rows", async (t) => {
  const dir = folder(t)
  const home = join(dir, "claude", "alpha")
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(join(home, "launch.mjs"), "", { mode: 0o700 })
  const { registration } = await selectClaude(dir, new Router(), { model: "sonnet" })
  const now = Date.now()
  edit(join(dir, "claude-rotation.db"), (db) => {
    db.exec(`INSERT INTO cooldowns (profile, cooldown, known) VALUES ('stale', ${now - 8 * DAY}, 1), ('recent', ${now - DAY}, 1);
      INSERT INTO model_cooldowns VALUES ('stale', 'm', ${now - 8 * DAY}, 1), ('recent', 'm', ${now - DAY}, 1);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10050)
        INSERT INTO owners SELECT 'o' || i, 'p' FROM n;`)
  })
  await selectClaude(dir, new Router(), { model: "sonnet" })
  const db = new DatabaseSync(join(dir, "claude-rotation.db"), { readOnly: true })
  assert.deepEqual(db.prepare("SELECT profile FROM cooldowns").all().map((row: any) => row.profile), ["recent"])
  assert.deepEqual(db.prepare("SELECT profile FROM model_cooldowns").all().map((row: any) => row.profile), ["recent"])
  const owners = db.prepare("SELECT count(*) AS n, min(key) FILTER (WHERE key = 'o1') AS first, max(key) FILTER (WHERE key = 'o10050') AS last FROM owners").get() as any
  assert.equal(owners.n, 10_000)
  assert.equal(owners.first, null)
  assert.equal(owners.last, "o10050")
  assert.ok(registration)
  db.close()
})

test("recordUsage skips hourly maintenance between intervals while idle and runs it once an hour", (t) => {
  const dir = folder(t)
  const start = Date.now()
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start })
  const usage = recordUsage(dir, false, 1000)
  t.after(() => usage.close())

  const file = join(dir, "teleproxy.db")
  const oldDay = new Date(start - 120 * DAY).toISOString().slice(0, 10)
  const backdated = start - 2 * 3_600_000
  const ext = new DatabaseSync(file)
  t.after(() => ext.close())
  ext.prepare("INSERT INTO requests VALUES (?, 'e', 'r', 1, 0, 1, 1)").run(oldDay)
  ext.prepare("UPDATE store_maintenance SET at = ? WHERE name = 'usage'").run(backdated)

  // 3,599 one-second idle ticks (59m59s) must not touch store_maintenance.
  t.mock.timers.tick(3_599_000)
  assert.equal((ext.prepare("SELECT at FROM store_maintenance WHERE name = 'usage'").get() as { at: number }).at, backdated)
  assert.equal((ext.prepare("SELECT count(*) AS n FROM requests").get() as { n: number }).n, 1)

  // Crossing the 1-hour mark runs maintain() and prunes the expired row.
  t.mock.timers.tick(1000)
  assert.equal((ext.prepare("SELECT at FROM store_maintenance WHERE name = 'usage'").get() as { at: number }).at, start + 3_600_000)
  assert.equal((ext.prepare("SELECT count(*) AS n FROM requests").get() as { n: number }).n, 0)
})
