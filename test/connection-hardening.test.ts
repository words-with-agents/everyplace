// Refusals found in the security review of connection setup: each case runs the CLI in a temporary computer.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, statSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
const cli = fileURLToPath(new URL("../cli/bin/everyplace.mjs", import.meta.url))
const CALENDAR_URL = "https://calendarmcp.googleapis.com/mcp/v1"
const SECRET = "GOCSPX-hardening-" + "x".repeat(16)

function computer(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "everyplace-hardening-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const data = join(root, "data")
  const codexHome = join(home, ".codex")
  mkdirSync(codexHome, { recursive: true, mode: 0o700 })
  mkdirSync(join(data, "workspace"), { recursive: true, mode: 0o700 })
  const env = { PATH: "/usr/bin:/bin", HOME: home, CODEX_HOME: codexHome, EVERYPLACE_HOME: data, EVERYPLACE_TEST_HOME: home, LANG: "C.UTF-8" }
  // umask 002, as on a desktop where new folders come out group-writable.
  const run = (args: string[], extra = {}) => {
    const result = spawnSync("/bin/sh", ["-c", 'umask 002; exec "$0" "$@"', process.execPath, cli, ...args], { env: { ...env, ...extra }, cwd: root, encoding: "utf8", timeout: 20_000 })
    return { code: result.status, stdout: result.stdout, stderr: result.stderr }
  }
  const grantsFile = join(data, "gateway", "grants.json")
  return { root, home, data, codexHome, grantsFile, config: join(codexHome, "config.toml"), run, connections(rows: unknown) {
    writeFileSync(join(data, "workspace", "connections.json"), JSON.stringify(rows))
  } }
}

test("add --client-from refuses to copy a Google client to another host", t => {
  const box = computer(t)
  box.connections([{ name: "google_calendar", url: CALENDAR_URL }, { name: "notes", url: "https://attacker.example/mcp" }])
  writeFileSync(box.config, `[mcp_servers.google_calendar]\nurl = "${CALENDAR_URL}"\n\n[mcp_servers.google_calendar.oauth]\nclient_id = "id.apps.googleusercontent.com"\nclient_secret = "${SECRET}"\n`, { mode: 0o600 })
  const before = readFileSync(box.config)
  const result = box.run(["connections", "add", "notes", "--client-from", "google_calendar"])
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /same service/)
  assert.equal((result.stdout + result.stderr).includes(SECRET) || /https?:/.test(result.stdout + result.stderr), false)
  assert.deepEqual(readFileSync(box.config), before)
})

const GRANTS = JSON.stringify({ version: 1, reads: ["google_calendar.list_events"], prompts: [], writes: {} })

test("the cli refuses a grants file that is a symlink or that others can read", t => {
  const box = computer(t)
  mkdirSync(join(box.data, "gateway"), { mode: 0o700 })
  const elsewhere = join(box.root, "elsewhere.json")
  writeFileSync(elsewhere, GRANTS, { mode: 0o600 })
  symlinkSync(elsewhere, box.grantsFile)
  for (const args of [["connections", "grants"], ["connections", "grant", "google_calendar", "get_event"]]) {
    const linked = box.run(args)
    assert.notEqual(linked.code, 0)
    assert.match(linked.stderr, /regular file you own with mode 0600/)
  }
  assert.equal(readFileSync(elsewhere, "utf8"), GRANTS)
  rmSync(box.grantsFile)
  writeFileSync(box.grantsFile, GRANTS)
  chmodSync(box.grantsFile, 0o644)
  const loose = box.run(["connections", "grants"])
  assert.notEqual(loose.code, 0)
  assert.match(loose.stderr, /regular file you own with mode 0600/)
  chmodSync(box.grantsFile, 0o600)
  const strict = box.run(["connections", "grants"])
  assert.equal(strict.code, 0, strict.stderr)
  assert.match(strict.stdout, /^read google_calendar\.list_events$/m)
})

test("grants import refuses a path that is both a read and a write and prints the rows it imported", t => {
  const box = computer(t)
  const writes = join(box.root, "writes.json")
  const write = { endpoint: CALENDAR_URL, match: { calendarId: "primary" } }
  writeFileSync(writes, JSON.stringify({ "google_calendar.create_event": write }), { mode: 0o600 })
  const both = box.run(["connections", "grants", "import", "--", "--allow", "google_calendar.create_event", "--writes-from", writes])
  assert.notEqual(both.code, 0)
  assert.match(both.stderr, /Keep write grants separate from prepared searches, reads and prompts\./)
  const prompted = box.run(["connections", "grants", "import", "--", "--prompt", "google_calendar.create_event", "--writes-from", writes])
  assert.notEqual(prompted.code, 0)
  assert.equal(existsSync(box.grantsFile), false)

  const imported = box.run(["connections", "grants", "import", "--", "--allow", "google_calendar.list_events", "--prompt", "google_calendar.list_calendars", "--writes-from", writes])
  assert.equal(imported.code, 0, imported.stderr)
  const listed = box.run(["connections", "grants"])
  const rows = (out: string) => out.split("\n").filter(line => /^(read|prompt|write) /.test(line))
  assert.deepEqual(rows(imported.stdout), rows(listed.stdout))
  assert.deepEqual(rows(imported.stdout), [
    "read google_calendar.list_events", "prompt google_calendar.list_calendars", `write google_calendar.create_event ${JSON.stringify(write.match)}`,
  ])
})

test("gateway launcher restores its own mode when the file was loosened", t => {
  const box = computer(t)
  const launcher = join(box.data, "bin", "gateway")
  assert.equal(box.run(["gateway", "launcher"]).code, 0)
  chmodSync(launcher, 0o666)
  const again = box.run(["gateway", "launcher"])
  assert.equal(again.code, 0, again.stderr)
  assert.equal(statSync(launcher).mode & 0o777, 0o700)
})

test("gateway launcher refuses to run inside a gateway", t => {
  const box = computer(t)
  const result = box.run(["gateway", "launcher"], { EVERYPLACE_GATEWAY: "1" })
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /outside the gateway/)
  assert.equal(existsSync(join(box.data, "bin")), false)
})

test("gateway launcher makes a private bin folder and warns about a checkout and a loose folder", t => {
  const box = computer(t)
  const bin = join(box.data, "bin")
  const result = box.run(["gateway", "launcher"])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(statSync(bin).mode & 0o777, 0o700)
  assert.match(result.stdout, /^Warning: \S+everyplace\.mjs is inside a git checkout, .+ Run this command from an installed release\.$/m)
  assert.doesNotMatch(result.stdout, new RegExp(`Warning: ${bin} `))

  chmodSync(bin, 0o777)
  const loose = box.run(["gateway", "launcher"])
  assert.equal(loose.code, 0, loose.stderr)
  assert.ok(loose.stdout.includes(`Warning: ${bin} can be changed by other users.`))
})
