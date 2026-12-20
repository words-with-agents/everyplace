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

test("claude-rotation.db drops long-expired cooldowns and keeps the newest session rows", (t) => {
  const dir = folder(t)
  const home = join(dir, "claude", "alpha")
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(join(home, "launch.mjs"), "", { mode: 0o700 })
  const { registration } = selectClaude(dir, new Router(), { model: "sonnet" })
  const now = Date.now()
  edit(join(dir, "claude-rotation.db"), (db) => {
    db.exec(`INSERT INTO cooldowns (profile, cooldown, known) VALUES ('stale', ${now - 8 * DAY}, 1), ('recent', ${now - DAY}, 1);
      INSERT INTO model_cooldowns VALUES ('stale', 'm', ${now - 8 * DAY}, 1), ('recent', 'm', ${now - DAY}, 1);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10050)
        INSERT INTO owners SELECT 'o' || i, 'p' FROM n;`)
  })
  selectClaude(dir, new Router(), { model: "sonnet" })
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
