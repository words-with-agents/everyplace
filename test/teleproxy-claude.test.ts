import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import * as v from "valibot"
import { TeleproxyReport } from "../shared/teleproxy.ts"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { quotaReport } from "../cli/src/teleproxy.mjs"

const cli = fileURLToPath(new URL("../cli/bin/everyplace.mjs", import.meta.url))

test("copied login commands verify the primary and respect native read-only mode", async t => {
  const home = mkdtempSync(join(tmpdir(), "primary-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { EVERYPLACE_HOME: home, TELEPROXY_POOL_DIR: join(home, "accounts"), TELEPROXY_POOL_READ_ONLY: "1" }
  writeFileSync(join(home, "config.json"), JSON.stringify({ server: "https://everyplace.example", token: "test", machineId: "mc_a" }))
  t.mock.method(globalThis, "fetch", async () => Response.json({ machineId: "mc_a" }))
  const login = (id: string) => main(["teleproxy", "login", "claude", "--machine", id], { env })
  await assert.rejects(login("mc_b"), /primary server/)
  await assert.rejects(login("mc_a"), /Read-only pool/)
  assert.equal(existsSync(env.TELEPROXY_POOL_DIR), false)
})

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "Claude's pool-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = {
    PATH: dir + ":" + process.env.PATH, HOME: dir, TELEPROXY_POOL_DIR: join(dir, "accounts"), CLI: cli,
    ANTHROPIC_BASE_URL: "proxy", ANTHROPIC_API_KEY: "billing", ANTHROPIC_AUTH_TOKEN: "bearer",
    CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_OAUTH_TOKEN: "subscription", CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "refresh",
    TELEPROXY_CLIENT_TOKEN: "local",
  }
  writeFileSync(join(dir, "claude"), `#!/usr/bin/env node
const { CLAUDE_CONFIG_DIR: home, ...env } = process.env
if (Object.keys(env).some(k => /^(ANTHROPIC_|TELEPROXY_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH)/.test(k))) process.exit(9)
const args = process.argv.slice(2)
if (args[0] === "auth") {
  if (process.cwd() !== home || !["auth login --claudeai", "auth logout"].includes(args.join(" "))) process.exit(8)
  process.exit(env.AUTH_FAIL ? 7 : 0)
}
console.log(JSON.stringify({ args, home, stdin: require("node:fs").readFileSync(0, "utf8") }))
process.exit(3)
`, { mode: 0o700 })
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, "teleproxy", ...args], { env, encoding: "utf8" })
  const auth = (action: string, name: string, fail = false) => spawnSync("script", [
    "-qec", 'node "$CLI" teleproxy "$ACTION" claude "$PROFILE"', "/dev/null",
  ], { env: { ...env, ACTION: action, PROFILE: name, AUTH_FAIL: fail ? "1" : "" }, encoding: "utf8" })
  return { dir: env.TELEPROXY_POOL_DIR, env, run, auth }
}

test("Claude profiles keep separate homes and forward SDK arguments, input and exit status", { skip: process.platform !== "linux" }, t => {
  const { dir, env, run, auth } = fixture(t)
  const first = auth("login", "one")
  assert.equal(first.status, 0, first.stderr + first.stdout)
  assert.equal(auth("login", "two").status, 0)
  const profiles = JSON.parse(run("status", "claude").stdout)
  assert.equal(profiles.length, 2)
  for (const { name, home, executable } of profiles) {
    assert.equal(home, join(dir, "claude", name))
    assert.equal(statSync(home).mode & 0o777, 0o700)
    assert.equal(statSync(executable).mode & 0o777, 0o700)
    const settings = JSON.parse(readFileSync(join(home, "settings.json"), "utf8"))
    assert.equal(settings.forceLoginMethod, "claudeai")
    assert.equal(settings.autoContinueAtUsageLimit, true)
    const args = ["-p", "--resume", "a b", "--output-format", "stream-json", "$(ignored)"]
    const child = spawnSync(executable, args, { env, input: "hello", encoding: "utf8" })
    assert.equal(child.status, 3, child.stderr)
    assert.deepEqual(JSON.parse(child.stdout), { args, home, stdin: "hello" })
  }
  assert.equal(auth("logout", "one", true).status, 7)
  assert.equal(JSON.parse(run("status", "claude").stdout).length, 2)
  assert.equal(auth("logout", "one").status, 0)
  assert.equal(run("claude", "one", "-p").status, 1)
  assert.equal(run("claude", "two", "-p").status, 3)
})

test("Claude profile operations reject traversal, symlinks, failed sign-in and read-only writes", { skip: process.platform !== "linux" }, t => {
  const { dir, env, run, auth } = fixture(t)
  assert.equal(auth("login", "test", true).status, 7)
  assert.equal(existsSync(join(dir, "claude", "test", "launch.mjs")), false)
  assert.equal(auth("login", "../outside").status, 1)
  const target = join(dir, "untouched")
  writeFileSync(target, "safe")
  symlinkSync(target, join(dir, "claude", "test", "launch.mjs"))
  assert.equal(auth("login", "test").status, 1)
  assert.equal(readFileSync(target, "utf8"), "safe")
  assert.equal(run("login", "claude", "other").status, 1)
  Object.assign(env, { TELEPROXY_POOL_READ_ONLY: "1" })
  assert.equal(auth("login", "other").status, 1)
  assert.equal(existsSync(join(dir, "claude", "other")), false)
})

test("the installed status line shares only current Claude limits and never calls provider management", { skip: process.platform !== "linux" }, async t => {
  const { dir, env, run, auth } = fixture(t)
  for (const name of ["first", "next", "full"]) assert.equal(auth("login", name).status, 0)
  const now = Math.floor(Date.now() / 1000)
  const record = (name: string, used: number, reset: number) => {
    const home = join(dir, "claude", name)
    const { statusLine } = JSON.parse(readFileSync(join(home, "settings.json"), "utf8"))
    const input = JSON.stringify({ transcript_path: "/private/path", rate_limits: {
      five_hour: { used_percentage: used, resets_at: now + reset, extra: "private" },
      seven_day: { used_percentage: 50, resets_at: now - 1 },
    } })
    const line = spawnSync("sh", ["-c", statusLine.command], { input, env, encoding: "utf8" })
    assert.equal(line.status, 0, line.stderr)
    assert.match(line.stdout, new RegExp(`${100 - used}% left`))
    const file = join(home, "everyplace-quota.json")
    assert.doesNotMatch(readFileSync(file, "utf8"), /private|transcript/)
    assert.equal(statSync(file).mode & 0o777, 0o600)
  }
  record("first", 40, 3600)
  record("next", 90, 1800)
  record("full", 100, 1200)
  const profiles = JSON.parse(run("status", "claude").stdout)
  assert.deepEqual(profiles.map((p: { name: string }) => p.name), ["next", "first", "full"])
  const { manage } = await import(new URL("../teleproxy/src/control.ts", import.meta.url).href)
  const proxy = async (action: string) => {
    assert.equal(action, "auth-files")
    return manage({ accounts: [], dir }, "/" + action, {})
  }
  const { report, resets } = await quotaReport(proxy, "device", true)
  const { accounts } = v.parse(TeleproxyReport, report)
  assert.equal(accounts[0].name, "next")
  assert.equal(accounts[0].provider, "claude")
  assert.deepEqual(accounts[0].session, { left: 10, renews: (now + 1800) * 1000 })
  assert.equal(accounts[0].week, null)
  assert.equal(resets.size, 0)
  assert.doesNotMatch(JSON.stringify(report), /private|launch|claude-next|transcript|pool-/)
  assert.equal(auth("logout", "next").status, 0)
  assert.equal(existsSync(join(dir, "claude", "next", "everyplace-quota.json")), false)
  assert.equal((await quotaReport(proxy, "device", true)).report.accounts.length, 2)
})
