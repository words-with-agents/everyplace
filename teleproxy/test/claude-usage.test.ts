import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { claudeProfiles } from "../src/claude.ts"
import { selectClaude } from "../src/claude-rotation.ts"
import { Pool } from "../src/pool.ts"

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "claude-usage-"))
  const home = join(dir, "claude", "studio")
  const bin = join(dir, "bin")
  const path = process.env.PATH
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(bin)
  process.env.PATH = bin + ":" + path
  t.after(() => {
    process.env.PATH = path
    rmSync(dir, { recursive: true, force: true })
  })
  writeFileSync(join(home, "launch.mjs"), "")
  writeFileSync(join(bin, "claude"), `#!/usr/bin/env node
const fs = require("node:fs")
const args = process.argv.slice(2)
const input = fs.readFileSync(0, "utf8")
const arg = name => args[args.indexOf(name) + 1]
if (process.cwd() !== process.env.CLAUDE_CONFIG_DIR || arg("--tools") !== "" || arg("--setting-sources") !== ""
  || !args.includes("--strict-mcp-config") || !args.includes("--no-session-persistence")) process.exit(1)
if (input === "hey") {
  if (arg("--model") !== "haiku" || arg("--max-turns") !== "1" || !fs.existsSync("../../.weekly.json")) process.exit(2)
  fs.appendFileSync("attempts", input)
  process.exit(3)
}
const [init, usage] = input.trim().split("\\n").map(line => JSON.parse(line))
if (init.request.subtype !== "initialize" || usage.request.subtype !== "get_usage" || !usage.request.skip_behaviors) process.exit(4)
const rate_limits = JSON.parse(fs.readFileSync("usage"))
fs.appendFileSync("reads", "1")
console.log(JSON.stringify({ type: "control_response", response: { request_id: usage.request_id, subtype: "success",
  response: { subscription_type: "max", rate_limits_available: true, rate_limits, private: "excluded" } } }))
`, { mode: 0o700 })
  const renews = Date.now() + 86400_000
  const report = (changes = {}) => writeFileSync(join(home, "usage"), JSON.stringify({
    seven_day: { utilization: 0, resets_at: new Date(renews).toISOString() }, five_hour: null,
    extra_usage: { is_enabled: false }, ...changes,
  }))
  report()
  const env = { TELEPROXY_CLAUDE_WARM_MODEL: "haiku" }
  return { dir, home, report, renews, env, attempts: join(home, "attempts"), reads: join(home, "reads") }
}

test("Claude checks usage without a prompt and reserves one weekly turn even if the CLI fails", async t => {
  const { dir, home, env, reads, attempts, renews } = fixture(t)
  await new Pool(dir, {}).tick()
  await new Pool(dir, { ...env, TELEPROXY_POOL_READ_ONLY: "1" }).tick()
  assert.equal(existsSync(reads), false)
  const meter = new Pool(dir, { TELEPROXY_CLAUDE_USAGE: "1" })
  await meter.tick()
  await meter.tick()
  assert.deepEqual(claudeProfiles(dir)[0].week, { left: 100, renews })
  assert.equal(readFileSync(reads, "utf8"), "1")
  assert.equal(existsSync(attempts), false)
  const file = join(home, "everyplace-quota.json")
  assert.doesNotMatch(readFileSync(file, "utf8"), /excluded|extra_usage/)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  await new Pool(dir, env).tick()
  const restarted = new Pool(dir, env)
  await restarted.tick()
  assert.equal(restarted.history["claude-studio"].renewal, renews)
  assert.equal(readFileSync(attempts, "utf8"), "hey")
})

test("Claude skips overage, used quota, disallowed hours, recent sessions and cooldowns", async t => {
  const { dir, report, env, reads, attempts, renews } = fixture(t)
  writeFileSync(reads, "")
  const later = String((new Date().getUTCHours() + 2) % 24)
  await new Pool(dir, { ...env, TELEPROXY_WARM_HOURS_UTC: later }).tick()
  for (const changes of [{ extra_usage: { is_enabled: true } }, { extra_usage: null },
    { five_hour: { utilization: 1, resets_at: null } }, { seven_day: { utilization: 20, resets_at: new Date(renews) } }]) {
    report(changes)
    await new Pool(dir, env).tick()
  }
  report()
  const pool = new Pool(dir, env)
  const { registration } = selectClaude(dir, pool.router, {})
  await pool.tick()
  selectClaude(dir, pool.router, { registration, event: "limited" })
  await new Pool(dir, env).tick()
  assert.equal(readFileSync(reads, "utf8").length, 7)
  assert.equal(existsSync(attempts), false)
})

test("an exhausted model bucket only blocks Claude launches requesting that model", async t => {
  const { dir, report, renews } = fixture(t)
  report({ seven_day_opus: { utilization: 100, resets_at: new Date(renews) } })
  const pool = new Pool(dir, { TELEPROXY_CLAUDE_USAGE: "1" })
  await pool.tick()
  assert.equal(selectClaude(dir, pool.router, { model: "claude-opus-4-6" }).error, "no_capacity")
  assert.equal(selectClaude(dir, pool.router, { model: "sonnet" }).name, "studio")
})

test("Claude keeps active short and model limits without an active weekly reading", async t => {
  const { dir, report, renews, env, attempts } = fixture(t)
  for (const seven_day of [null, { utilization: 0, resets_at: new Date(Date.now() - 60_000) }]) {
    const utilization = seven_day ? 0 : 100
    report({ seven_day, five_hour: { utilization, resets_at: new Date(renews) },
      seven_day_opus: { utilization: 100, resets_at: new Date(renews) } })
    const pool = new Pool(dir, env)
    await pool.tick()
    const [profile] = claudeProfiles(dir)
    assert.deepEqual(profile.session, { left: 100 - utilization, renews })
    assert.deepEqual(profile.models?.get("opus"), { left: 0, renews })
    assert.equal(profile.week, undefined)
    assert.equal(selectClaude(dir, pool.router, { model: seven_day ? "opus" : "haiku" }).error, "no_capacity")
    assert.equal(existsSync(attempts), false)
  }
})
