import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { readAccounts } from "../src/accounts.ts"
import { claudeProfiles } from "../src/claude.ts"
import { closeClaudeRotation, selectClaude } from "../src/claude-rotation.ts"
import { poolCommand } from "../src/commands.ts"
import { Router } from "../src/routing.ts"
import { applySubscriptionEnds, subscriptionEnds } from "../src/subscriptions.ts"

const day = 86_400_000

function pool(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "subs-"))
  t.after(() => {
    closeClaudeRotation(dir)
    rmSync(dir, { recursive: true, force: true })
  })
  for (const name of ["a", "b"]) {
    const home = join(dir, "claude", name)
    mkdirSync(home, { recursive: true, mode: 0o700 })
    writeFileSync(join(home, "launch.mjs"), "", { mode: 0o700 })
    const now = Date.now()
    writeFileSync(join(home, "everyplace-quota.json"), JSON.stringify({
      checked: now, weekChecked: now, week: { left: name === "a" ? 80 : 60, renews: now + (name === "a" ? 5 : 9) * day },
    }), { mode: 0o600 })
  }
  return dir
}

test("a subscription that ends tomorrow is spent first, through the real loaders", async t => {
  const dir = pool(t)
  assert.equal((await selectClaude(dir, new Router(), { model: "sonnet", probe: true } as never)).name, "a")
  writeFileSync(join(dir, "subscriptions.json"), JSON.stringify({ "claude:b": { endsAt: new Date(Date.now() + day).toISOString() } }), { mode: 0o600 })
  assert.equal(claudeProfiles(dir).find(p => p.name === "b")?.endsAt !== undefined, true)
  assert.equal((await selectClaude(dir, new Router(), { model: "sonnet", probe: true } as never)).name, "b")
})

test("expired, malformed and unreadable entries are ignored", async t => {
  const dir = pool(t)
  const file = join(dir, "subscriptions.json")
  const now = Date.now()
  writeFileSync(file, JSON.stringify({
    "claude:a": { endsAt: now - day }, "claude:b": { endsAt: "soon" }, "codex:x": { endsAt: now + day }, "claude:c": 5,
    "claude:d": { endsAt: now + day * 4000 }, "codex:ok": { endsAt: now + day }, "bad key": { endsAt: now + day },
  }), { mode: 0o600 })
  assert.deepEqual([...subscriptionEnds(dir, now).keys()].sort(), ["codex:ok", "codex:x"])
  writeFileSync(file, "{nope", { mode: 0o600 })
  assert.equal(subscriptionEnds(dir, now).size, 0)
  writeFileSync(file, JSON.stringify({ "claude:b": { endsAt: now + day } }), { mode: 0o600 })
  chmodSync(file, 0o644)
  assert.equal(subscriptionEnds(dir, now).size, 0)
  assert.equal(claudeProfiles(dir).every(p => p.endsAt === undefined), true)
  assert.equal((await selectClaude(dir, new Router(), { model: "sonnet", probe: true } as never)).name, "a")
})

test("Codex restores the confirmed cancellation when a manual override is cleared", async t => {
  const dir = pool(t)
  const confirmed = Date.now() + 5 * day
  writeFileSync(join(dir, "codex-one.json"), JSON.stringify({
    type: "codex", localName: "_work", cancelledSubscriptionEndsAt: new Date(confirmed).toISOString(),
    account_id: "acct-one", access_token: "x", refresh_token: "y", expired: new Date(Date.now() + 3600000).toISOString(),
  }), { mode: 0o600 })
  const env = { TELEPROXY_POOL_DIR: dir }
  const date = new Date(Date.now() + day).toISOString().slice(0, 10)
  await poolCommand(["account", "_work", "ends", date], env)
  const accounts = readAccounts(dir)
  assert.equal(accounts[0].endsAt, Date.parse(date + "T23:59:59.999Z"))
  await poolCommand(["account", "_work", "ends", "none"], env)
  applySubscriptionEnds(dir, accounts, Date.now())
  assert.equal(accounts[0].endsAt, confirmed)
})

test("an end date is saved while another account's file is damaged or readable by others", async t => {
  const dir = pool(t)
  t.mock.method(console, "log", () => {})
  const log = t.mock.method(console, "error", () => {})
  writeFileSync(join(dir, "codex-one.json"), JSON.stringify({ localName: "one" }), { mode: 0o644 })
  assert.equal(await poolCommand(["account", "b", "ends", "none"], { TELEPROXY_POOL_DIR: dir }), 0)
  assert.equal(log.mock.callCount(), 0)
  writeFileSync(join(dir, "codex-one.json"), "{")
  const date = new Date(Date.now() + day).toISOString().slice(0, 10)
  assert.equal(await poolCommand(["account", "b", "ends", date], { TELEPROXY_POOL_DIR: dir }), 0)
  assert.equal(subscriptionEnds(dir, Date.now()).get("claude:b"), Date.parse(date + "T23:59:59.999Z"))
  assert.match(log.mock.calls[0].arguments[0], /^Skipped the Codex account in .*codex-one\.json/)
})

test("the account command writes a private file, validates the date and clears with none", async t => {
  const dir = pool(t)
  const env = { TELEPROXY_POOL_DIR: dir }
  const log = t.mock.method(console, "log", () => {})
  const date = new Date(Date.now() + 3 * day).toISOString().slice(0, 10)
  assert.equal(await poolCommand(["account", "b", "ends", date], env), 0)
  assert.equal(statSync(join(dir, "subscriptions.json")).mode & 0o777, 0o600)
  assert.equal(subscriptionEnds(dir, Date.now()).get("claude:b"), Date.parse(date + "T23:59:59.999Z"))
  for (const bad of [new Date(Date.now() + 3651 * day).toISOString().slice(0, 10), "tomorrow", "2026-13-40", "2026-02-30", "2020-01-01"])
    await assert.rejects(poolCommand(["account", "b", "ends", bad], env))
  await assert.rejects(poolCommand(["account", "nobody", "ends", date], env))
  assert.equal(await poolCommand(["account", "b", "ends", "none"], env), 0)
  assert.equal(subscriptionEnds(dir, Date.now()).size, 0)
  log.mock.restore()
})

test("cached subscriptions.json reflects immediate in-place edits, same-size edits, chmod, and removal", async t => {
  const dir = pool(t)
  const file = join(dir, "subscriptions.json")
  const now = Date.now()
  const endA = now + 2 * day
  const endB = now + 4 * day
  writeFileSync(file, JSON.stringify({ "claude:a": { endsAt: endA } }), { mode: 0o600 })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(subscriptionEnds(dir, now).get("claude:a"), endA)
  // Same-size in-place edit after the file has aged past the racy window.
  writeFileSync(file, JSON.stringify({ "claude:b": { endsAt: endB } }), { mode: 0o600 })
  assert.equal(subscriptionEnds(dir, now).get("claude:a"), undefined)
  assert.equal(subscriptionEnds(dir, now).get("claude:b"), endB)
  // Immediate second in-place edit within the racy window.
  writeFileSync(file, JSON.stringify({ "claude:a": { endsAt: endB } }), { mode: 0o600 })
  assert.equal(subscriptionEnds(dir, now).get("claude:a"), endB)
  assert.equal(subscriptionEnds(dir, now).get("claude:b"), undefined)
  // Loose permissions invalidate immediately, then removal clears cache.
  chmodSync(file, 0o644)
  assert.equal(subscriptionEnds(dir, now).size, 0)
  chmodSync(file, 0o600)
  assert.equal(subscriptionEnds(dir, now).get("claude:a"), endB)
  rmSync(file)
  assert.equal(subscriptionEnds(dir, now).size, 0)
})

test("an end date is not saved over a file that cannot be read, so the other accounts keep theirs", async t => {
  const dir = pool(t)
  const env = { TELEPROXY_POOL_DIR: dir }
  t.mock.method(console, "log", () => {})
  const date = new Date(Date.now() + 3 * day).toISOString().slice(0, 10)
  await poolCommand(["account", "a", "ends", date], env)
  const saved = join(dir, "subscriptions.json")
  const edited = readFileSync(saved, "utf8").replace(/}\s*$/, ",}")
  writeFileSync(saved, edited)
  await assert.rejects(poolCommand(["account", "b", "ends", date], env), /nothing was saved/)
  assert.equal(readFileSync(saved, "utf8"), edited)
})

test("an unavailable subscription file behind a link is not a new file", async t => {
  const dir = pool(t)
  const saved = join(dir, "subscriptions.json")
  symlinkSync("offline.json", saved)
  const date = new Date(Date.now() + 3 * day).toISOString().slice(0, 10)
  await assert.rejects(poolCommand(["account", "b", "ends", date], { TELEPROXY_POOL_DIR: dir }), /nothing was saved/)
  assert.equal(readlinkSync(saved), "offline.json")
})
