import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtempSync, rmSync, statSync } from "node:fs"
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
