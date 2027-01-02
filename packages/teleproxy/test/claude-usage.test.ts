import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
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
  const user = process.env.USER
  process.env.PATH = bin + ":" + path
  process.env.USER = "pool-owner"
  t.after(() => {
    process.env.PATH = path
    if (user === undefined) delete process.env.USER
    else process.env.USER = user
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
// The macOS Keychain entry is stored under the user name.
if (process.env.USER !== "pool-owner") process.exit(5)
if (input === "hey") {
  if (arg("--model") !== "haiku" || arg("--max-turns") !== "1" || !fs.existsSync("../../.weekly.json")) process.exit(2)
  fs.appendFileSync("attempts", input)
  process.exit(3)
}
const [init, usage] = input.trim().split("\\n").map(line => JSON.parse(line))
if (init.request.subtype !== "initialize" || usage.request.subtype !== "get_usage" || !usage.request.skip_behaviors) process.exit(4)
const rate_limits = JSON.parse(fs.readFileSync("usage"))
fs.appendFileSync("reads", "1")
while (fs.existsSync("hold")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
console.log(JSON.stringify({ type: "control_response", response: { request_id: usage.request_id, subtype: "success",
  response: { subscription_type: "max", rate_limit_tier: "default_claude_max_5x", rate_limits_available: true, rate_limits, private: "excluded" } } }))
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
  assert.equal(JSON.parse(readFileSync(file, "utf8")).plan, "max5")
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
  const { registration } = await selectClaude(dir, pool.router, {})
  await pool.tick()
  await selectClaude(dir, pool.router, { registration, event: "limited" })
  await new Pool(dir, env).tick()
  assert.equal(readFileSync(reads, "utf8").length, 7)
  assert.equal(existsSync(attempts), false)
})

test("an exhausted model bucket only blocks Claude launches requesting that model", async t => {
  const { dir, report, renews } = fixture(t)
  report({ seven_day_opus: { utilization: 100, resets_at: new Date(renews) } })
  const pool = new Pool(dir, { TELEPROXY_CLAUDE_USAGE: "1" })
  await pool.tick()
  const blocked = await selectClaude(dir, pool.router, { model: "claude-opus-4-6" })
  assert.equal(blocked.error, "no_capacity")
  assert.match(blocked.message!, /^The only Claude account is out of quota for claude-opus-4-6 or cooling down\. It is back in 1 d 0 h \(.+\)\. Sonnet, Haiku, and Fable still have quota — switch models to continue\.$/)
  assert.equal((await selectClaude(dir, pool.router, { model: "sonnet" })).name, "studio")
})

test("a launch with no usable profile says why and when the first one is back", async t => {
  const { dir, home, renews } = fixture(t)
  const second = join(dir, "claude", "personal")
  mkdirSync(second, { mode: 0o700 })
  writeFileSync(join(second, "launch.mjs"), "")
  const checked = Date.now()
  const quota = (end: number) => JSON.stringify({ checked, week: { left: 0, renews: end } })
  writeFileSync(join(home, "everyplace-quota.json"), quota(renews))
  writeFileSync(join(second, "everyplace-quota.json"), quota(Date.now() + 90 * 60_000))
  const { router } = new Pool(dir, {})
  const result = await selectClaude(dir, router, {})
  assert.equal(result.error, "no_capacity")
  assert.match(result.message!, /^All 2 Claude accounts are out of quota or cooling down\. The first one is back in 1 h 30 min \(.+\)\.$/)
  const empty = mkdtempSync(join(tmpdir(), "claude-none-"))
  t.after(() => rmSync(empty, { recursive: true, force: true }))
  assert.equal((await selectClaude(empty, router, {})).message, "No Claude account is registered. Run `everyplace teleproxy login claude <name>` to add one.")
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
    assert.equal((await selectClaude(dir, pool.router, { model: seven_day ? "opus" : "haiku" })).error, "no_capacity")
    assert.equal(existsSync(attempts), false)
  }
})

test("partial Claude polls retain unexpired quota and replace windows with fresh readings", async t => {
  const { dir, home, report, renews } = fixture(t)
  const checked = Date.now() - 60_000
  writeFileSync(join(home, "everyplace-quota.json"), JSON.stringify({ checked,
    session: { left: 0, renews }, week: { left: 0, renews },
    models: { opus: { left: 0, renews }, haiku: { left: 0, renews: checked } },
  }))
  report({ seven_day: null, five_hour: { utilization: 25, resets_at: new Date(renews) },
    seven_day_sonnet: { utilization: 50, resets_at: new Date(renews) } })
  const pool = new Pool(dir, { TELEPROXY_CLAUDE_USAGE: "1" })
  await pool.tick()
  const [profile] = claudeProfiles(dir)
  assert.deepEqual(profile.session, { left: 75, renews })
  assert.equal((await selectClaude(dir, pool.router, { model: "haiku" })).error, "no_capacity")
  assert.deepEqual(profile.week, { left: 0, renews })
  assert.equal(profile.weekChecked, checked)
  assert.equal(profile.sessionChecked, profile.checked)
  assert.deepEqual(profile.modelChecked, { opus: checked, sonnet: profile.checked })
  assert.deepEqual(profile.models, new Map([["opus", { left: 0, renews }], ["sonnet", { left: 50, renews }]]))
  assert.doesNotMatch(readFileSync(join(home, "everyplace-quota.json"), "utf8"), /haiku/)
})

test("Claude requires fresh weekly quota and respects retained limits before warming", async t => {
  const { dir, home, report, env, attempts, reads, renews } = fixture(t)
  const file = join(home, "everyplace-quota.json")
  const cachedWeek = { checked: Date.now() - 60_000, week: { left: 100, renews } }
  writeFileSync(file, JSON.stringify(cachedWeek))
  report({ seven_day: null, five_hour: { utilization: 0, resets_at: new Date(renews) } })
  await new Pool(dir, env).tick()
  assert.deepEqual(claudeProfiles(dir)[0].week, cachedWeek.week)
  assert.equal(existsSync(attempts), false)

  writeFileSync(file, JSON.stringify({ ...cachedWeek, models: { haiku: { left: 0, renews } } }))
  report()
  await new Pool(dir, env).tick()
  assert.equal(readFileSync(reads, "utf8"), "11")
  assert.equal(existsSync(attempts), false)
})

test("pollClaude runs profiles with bounded concurrency and skips profiles re-registered mid-poll", async t => {
  const dir = mkdtempSync(join(tmpdir(), "claude-parallel-"))
  const bin = join(dir, "bin")
  const prevPath = process.env.PATH
  mkdirSync(bin)
  process.env.PATH = bin + ":" + prevPath
  t.after(() => {
    process.env.PATH = prevPath
    rmSync(dir, { recursive: true, force: true })
  })
  const renews = Date.now() + 86400_000
  writeFileSync(join(bin, "claude"), `#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")
const input = fs.readFileSync(0, "utf8")
const [, usage] = input.trim().split("\\n").map(line => JSON.parse(line))
const activeDir = ${JSON.stringify(join(dir, "active"))}
const name = path.basename(process.cwd())
const marker = path.join(activeDir, name)
fs.writeFileSync(marker, "")
const current = fs.readdirSync(activeDir).length
fs.appendFileSync(path.join(activeDir, "..", "peaks"), current + "\\n")
if (name === "p1") {
  fs.writeFileSync("launch.mjs.new", "replaced", { mode: 0o700 })
  fs.renameSync("launch.mjs.new", "launch.mjs")
}
setTimeout(() => {
  fs.rmSync(marker, { force: true })
  console.log(JSON.stringify({ type: "control_response", response: { request_id: usage.request_id, subtype: "success",
    response: { subscription_type: "max", rate_limits_available: true, rate_limits: {
      seven_day: { utilization: 10, resets_at: new Date(${renews}).toISOString() },
    } } } }))
}, 80)
`, { mode: 0o700 })
  mkdirSync(join(dir, "active"))
  for (const name of ["p0", "p1", "p2", "p3"]) {
    const home = join(dir, "claude", name)
    mkdirSync(home, { recursive: true, mode: 0o700 })
    writeFileSync(join(home, "launch.mjs"), "", { mode: 0o700 })
  }
  await new Pool(dir, { TELEPROXY_CLAUDE_USAGE: "1" }).tick()
  const peaks = readFileSync(join(dir, "peaks"), "utf8").trim().split("\n").map(Number)
  assert.ok(Math.max(...peaks) >= 2 && Math.max(...peaks) <= 3, `expected bounded concurrency in [2,3], got ${peaks}`)
  const byName = new Map(claudeProfiles(dir).map(p => [p.name, p]))
  assert.equal(byName.get("p0")?.week?.left, 90)
  assert.equal(byName.get("p1")?.week, undefined)
  assert.equal(byName.get("p2")?.week?.left, 90)
  assert.equal(byName.get("p3")?.week?.left, 90)
})

test("pollClaude clears stale known cooldowns when usage reports available quota, keeping exhausted model cooldowns", async t => {
  const { dir, report, renews } = fixture(t)
  const pool = new Pool(dir, { TELEPROXY_CLAUDE_USAGE: "1" })
  const [profile] = claudeProfiles(dir)
  const reset = Math.floor(renews / 1000)

  // Both account-wide and model-scoped known cooldowns exist, including a stale sonnet cooldown with no dedicated bucket.
  await selectClaude(dir, pool.router, { event: "limited", registration: profile.registration, reset })
  await selectClaude(dir, pool.router, { event: "limited", registration: profile.registration, reset, model: "fable" })
  await selectClaude(dir, pool.router, { event: "limited", registration: profile.registration, reset, model: "opus" })
  await selectClaude(dir, pool.router, { event: "limited", registration: profile.registration, reset, model: "sonnet" })
  assert.equal((await selectClaude(dir, pool.router, { model: "claude-sonnet-5-5" })).error, "no_capacity")

  // Usage reports weekly quota available, Fable available (1% used), and Opus still exhausted (100% used).
  report({
    seven_day: { utilization: 20, resets_at: new Date(renews).toISOString() },
    seven_day_opus: { utilization: 100, resets_at: new Date(renews).toISOString() },
    model_scoped: [{ display_name: "Fable", utilization: 1, resets_at: new Date(renews).toISOString() }],
  })
  await pool.tick()

  assert.equal((await selectClaude(dir, pool.router, { model: "claude-sonnet-5-5" })).name, "studio")
  assert.equal((await selectClaude(dir, pool.router, { model: "claude-fable-5-2" })).name, "studio")
  assert.equal((await selectClaude(dir, pool.router, { model: "claude-opus-5-5" })).error, "no_capacity")
})

test("partial polls must report fresh capacity for the rejecting account window", async t => {
  const { dir, report, renews } = fixture(t)
  const { registration } = claudeProfiles(dir)[0]
  const available = { utilization: 20, resets_at: new Date(renews).toISOString() }
  const pool = () => new Pool(dir, { TELEPROXY_CLAUDE_USAGE: "1" })
  const { router } = pool()
  for (const rateLimitType of ["seven_day", "five_hour"] as const) {
    await selectClaude(dir, router, { event: "limited", registration, reset: Math.floor(renews / 1000), rateLimitType })
    report({ seven_day: available, five_hour: available, [rateLimitType]: null })
    await pool().tick()
    assert.equal((await selectClaude(dir, router, {})).error, "no_capacity")
    report({ seven_day: null, five_hour: null, [rateLimitType]: available })
    await pool().tick()
    assert.equal((await selectClaude(dir, router, {})).name, "studio")
  }
})

test("a window reported without a reset date replaces the spent one and ends its limit", async t => {
  const { dir, home, report, renews } = fixture(t)
  const [{ registration }] = claudeProfiles(dir)
  const spent = { left: 0, renews }
  const reset = Math.floor(renews / 1000)
  writeFileSync(join(home, "everyplace-quota.json"), JSON.stringify({
    checked: Date.now() - 60_000, session: spent, week: { left: 60, renews }, models: { opus: spent } }))
  const pool = new Pool(dir, { TELEPROXY_CLAUDE_USAGE: "1" })
  await selectClaude(dir, pool.router, { event: "limited", registration, reset, rateLimitType: "five_hour" })
  await selectClaude(dir, pool.router, { event: "limited", registration, reset, model: "opus" })
  const unused = { utilization: 0, resets_at: null }
  report({ five_hour: unused, seven_day_opus: unused })
  await pool.tick()
  const [profile] = claudeProfiles(dir)
  assert.equal(profile.session, undefined)
  assert.equal(JSON.parse(readFileSync(join(home, "everyplace-quota.json"), "utf8")).clearedSession, renews)
  assert.deepEqual(profile.week, { left: 100, renews })
  assert.equal((await selectClaude(dir, pool.router, { model: "opus" })).name, "studio")
})

test("a limit reached while Claude usage is being read is kept", async t => {
  const { dir, home, report, renews, reads } = fixture(t)
  const [{ registration }] = claudeProfiles(dir)
  const pool = new Pool(dir, { TELEPROXY_CLAUDE_USAGE: "1" })
  report({ seven_day: { utilization: 99, resets_at: new Date(renews) } })
  writeFileSync(join(home, "hold"), "")
  const tick = pool.tick()
  while (!existsSync(reads)) await Promise.race([sleep(5), tick.then(() => assert.fail("poll ended before reading usage"))])
  await selectClaude(dir, pool.router, { event: "limited", registration, reset: Math.floor(renews / 1000), rateLimitType: "seven_day" })
  rmSync(join(home, "hold"))
  await tick
  assert.equal((await selectClaude(dir, pool.router, {})).error, "no_capacity")
})
