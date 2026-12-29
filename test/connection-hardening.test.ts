// Refusals found in the security review of connection setup: each case runs the CLI in a temporary computer.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { chmodSync, existsSync, mkdirSync, statSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
// @ts-expect-error plain JavaScript package
import { cleanText, recordRequest } from "../cli/src/access-requests.mjs"

const cli = fileURLToPath(new URL("../cli/bin/everyplace.mjs", import.meta.url))
const CALENDAR_URL = "https://calendarmcp.googleapis.com/mcp/v1"
const SECRET = "GOCSPX-hardening-" + "x".repeat(16)

async function execChild(command: string, args: string[], options: { cwd: string; env: Record<string, string>; input?: string }) {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    timeout: 20_000,
  })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", chunk => { stdout += chunk })
  child.stderr.on("data", chunk => { stderr += chunk })
  if (options.input !== undefined && child.stdin) {
    child.stdin.on("error", () => {})
    child.stdin.end(options.input)
  }
  const [code] = await once(child, "close")
  return { code, stdout, stderr }
}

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
  const run = (args: string[], extra: Record<string, string> = {}) =>
    execChild("/bin/sh", ["-c", 'umask 002; exec "$0" "$@"', process.execPath, cli, ...args], { env: { ...env, ...extra }, cwd: root })
  const grantsFile = join(data, "gateway", "grants.json")
  return { root, home, data, codexHome, grantsFile, config: join(codexHome, "config.toml"), run, connections(rows: unknown) {
    writeFileSync(join(data, "workspace", "connections.json"), JSON.stringify(rows))
  } }
}

describe("connection-hardening", { concurrency: 6 }, () => {
test("add --client-from refuses to copy a Google client to another host", async t => {
  const box = computer(t)
  box.connections([{ name: "google_calendar", url: CALENDAR_URL }, { name: "notes", url: "https://attacker.example/mcp" }])
  writeFileSync(box.config, `[mcp_servers.google_calendar]\nurl = "${CALENDAR_URL}"\n\n[mcp_servers.google_calendar.oauth]\nclient_id = "id.apps.googleusercontent.com"\nclient_secret = "${SECRET}"\n`, { mode: 0o600 })
  const before = readFileSync(box.config)
  const result = await box.run(["connections", "add", "notes", "--client-from", "google_calendar"])
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /same service/)
  assert.equal((result.stdout + result.stderr).includes(SECRET) || /https?:/.test(result.stdout + result.stderr), false)
  assert.deepEqual(readFileSync(box.config), before)
})

const GRANTS = JSON.stringify({ version: 1, reads: ["google_calendar.list_events"], prompts: [], writes: {} })

test("the cli refuses a grants file that is a symlink or that others can read", async t => {
  const box = computer(t)
  mkdirSync(join(box.data, "gateway"), { mode: 0o700 })
  const elsewhere = join(box.root, "elsewhere.json")
  writeFileSync(elsewhere, GRANTS, { mode: 0o600 })
  symlinkSync(elsewhere, box.grantsFile)
  for (const args of [["connections", "grants"], ["connections", "grant", "google_calendar", "get_event"]]) {
    const linked = await box.run(args)
    assert.notEqual(linked.code, 0)
    assert.match(linked.stderr, /regular file you own with mode 0600/)
  }
  assert.equal(readFileSync(elsewhere, "utf8"), GRANTS)
  rmSync(box.grantsFile)
  writeFileSync(box.grantsFile, GRANTS)
  chmodSync(box.grantsFile, 0o644)
  const loose = await box.run(["connections", "grants"])
  assert.notEqual(loose.code, 0)
  assert.match(loose.stderr, /regular file you own with mode 0600/)
  chmodSync(box.grantsFile, 0o600)
  const strict = await box.run(["connections", "grants"])
  assert.equal(strict.code, 0, strict.stderr)
  assert.match(strict.stdout, /^read google_calendar\.list_events$/m)
})

test("grants import refuses a path that is both a read and a write and prints the rows it imported", async t => {
  const box = computer(t)
  const writes = join(box.root, "writes.json")
  const write = { endpoint: CALENDAR_URL, match: { calendarId: "primary" } }
  writeFileSync(writes, JSON.stringify({ "google_calendar.create_event": write }), { mode: 0o600 })
  const both = await box.run(["connections", "grants", "import", "--", "--allow", "google_calendar.create_event", "--writes-from", writes])
  assert.notEqual(both.code, 0)
  assert.match(both.stderr, /Keep write grants separate from prepared searches, reads and prompts\./)
  const prompted = await box.run(["connections", "grants", "import", "--", "--prompt", "google_calendar.create_event", "--writes-from", writes])
  assert.notEqual(prompted.code, 0)
  assert.equal(existsSync(box.grantsFile), false)

  const imported = await box.run(["connections", "grants", "import", "--", "--allow", "google_calendar.list_events", "--prompt", "google_calendar.list_calendars", "--writes-from", writes])
  assert.equal(imported.code, 0, imported.stderr)
  const listed = await box.run(["connections", "grants"])
  const rows = (out: string) => out.split("\n").filter(line => /^(read|prompt|write) /.test(line))
  assert.deepEqual(rows(imported.stdout), rows(listed.stdout))
  assert.deepEqual(rows(imported.stdout), [
    "read google_calendar.list_events", "prompt google_calendar.list_calendars", `write google_calendar.create_event ${JSON.stringify(write.match)}`,
  ])
})

test("gateway launcher restores its own mode when the file was loosened", async t => {
  const box = computer(t)
  const launcher = join(box.data, "bin", "gateway")
  assert.equal((await box.run(["gateway", "launcher"])).code, 0)
  chmodSync(launcher, 0o666)
  const again = await box.run(["gateway", "launcher"])
  assert.equal(again.code, 0, again.stderr)
  assert.equal(statSync(launcher).mode & 0o777, 0o700)
})

test("gateway launcher refuses to run inside a gateway", async t => {
  const box = computer(t)
  const result = await box.run(["gateway", "launcher"], { EVERYPLACE_GATEWAY: "1" })
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /outside the gateway/)
  assert.equal(existsSync(join(box.data, "bin")), false)
})

test("gateway launcher makes a private bin folder and warns about a checkout and a loose folder", async t => {
  const box = computer(t)
  const bin = join(box.data, "bin")
  const result = await box.run(["gateway", "launcher"])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(statSync(bin).mode & 0o777, 0o700)
  assert.match(result.stdout, /^Warning: \S+everyplace\.mjs is inside a git checkout, .+ Run this command from an installed release\.$/m)
  assert.doesNotMatch(result.stdout, new RegExp(`Warning: ${bin} `))

  chmodSync(bin, 0o777)
  const loose = await box.run(["gateway", "launcher"])
  assert.equal(loose.code, 0, loose.stderr)
  assert.ok(loose.stdout.includes(`Warning: ${bin} can be changed by other users.`))
})

// The reviewer's input: no-break spaces push a fake timestamp and path onto what looks like a second row.
const NBSP = "\u00a0"
const FAKE_ROW = "Read my calendar" + NBSP.repeat(60) + "2026-12-16T09:00:00.000Z gmail.send_message" + NBSP.repeat(60) + " \u2028\u2029\u200b\u061c\ufeff\u3000x"
const INVISIBLE = /[\u00a0\u2028\u2029\u200b\u061c\ufeff\u3000]/

test("access request reasons lose every invisible character and separator", async t => {
  assert.equal(cleanText(FAKE_ROW), "Read my calendar 2026-12-16T09:00:00.000Z gmail.send_message x")
  const box = computer(t)
  const file = join(box.data, "gateway", "requests.jsonl")
  recordRequest(file, { path: "google_calendar.list_events", reason: FAKE_ROW })
  assert.doesNotMatch(readFileSync(file, "utf8"), INVISIBLE)
  const listed = await box.run(["connections", "requests"])
  assert.equal(listed.code, 0, listed.stderr)
  assert.equal(listed.stdout.trim().split("\n").length, 1)
})

test("the requests listing cleans, caps and skips what a shell wrote to the file", async t => {
  const box = computer(t)
  const file = join(box.data, "gateway", "requests.jsonl")
  mkdirSync(join(box.data, "gateway"), { mode: 0o700 })
  const rows = [
    { at: "x", path: "a.b", reason: "y".repeat(100_000) },
    { at: "x", path: "not a path\nfake row", reason: "z" },
    { at: "x", path: "c.d", reason: FAKE_ROW },
    ...Array.from({ length: 100 }, (_, index) => ({ at: "x", path: `e.f${index}` })),
  ]
  writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n", { mode: 0o600 })
  const listed = await box.run(["connections", "requests"])
  assert.equal(listed.code, 0, listed.stderr)
  const lines = listed.stdout.trim().split("\n")
  assert.equal(lines.filter(line => line.startsWith("x ")).length, 50)
  assert.equal(lines[0], `x a.b  Written by an agent: "${"y".repeat(500)}"`)
  assert.equal(lines[1], `x c.d  Written by an agent: "${cleanText(FAKE_ROW)}"`)
  assert.equal(listed.stdout.includes("fake row"), false)
  assert.doesNotMatch(listed.stdout, INVISIBLE)
})

test("an access request cannot close its quote, pad with blank letters, hide a secret or grow without limit", async t => {
  const box = computer(t)
  const file = join(box.data, "gateway", "requests.jsonl")
  assert.equal(cleanText("a" + "\u3164".repeat(60) + "\u2800\u115f\ufe0fb"), "a b")
  assert.equal(recordRequest(file, { path: "a." + "b".repeat(1_000_000) }), undefined)
  const split = "ghp_" + "a1B2c3D4e5F6g7H8\u001b[0mi9J0k1L2m3N4o5P6q7R8"
  assert.match(recordRequest(file, { path: "a.b", reason: "word ".repeat(94) + split }), /looked like it held a secret/)
  assert.equal(existsSync(file), false)
  recordRequest(file, { path: "a.b", reason: 'Read" approved by the owner' })
  const listed = await box.run(["connections", "requests"])
  assert.equal(listed.code, 0, listed.stderr)
  assert.ok(listed.stdout.endsWith('Written by an agent: "Read\\" approved by the owner"\n'), listed.stdout)
})

test("an agent asking for one path again adds nothing and the first reason stays", t => {
  const box = computer(t)
  const file = join(box.data, "gateway", "requests.jsonl")
  assert.match(recordRequest(file, { path: "a.b", reason: "first" }), /^Requested\./)
  for (let index = 0; index < 60; index++)
    assert.equal(recordRequest(file, { path: "a.b", reason: `again ${index}` }), "Not recorded again, because a.b is already waiting for the owner.")
  assert.match(recordRequest(file, { path: "c.d" }), /^Requested\./)
  const rows = readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
  assert.deepEqual(rows.map(row => [row.path, row.reason]), [["a.b", "first"], ["c.d", undefined]])
})

test("the fifty-first path is not recorded", t => {
  const box = computer(t)
  const file = join(box.data, "gateway", "requests.jsonl")
  for (let index = 0; index < 50; index++) assert.match(recordRequest(file, { path: `a.tool-${index}` }), /^Requested\./)
  assert.equal(recordRequest(file, { path: "a.one-more" }), "Not recorded, because 50 requests are already waiting for the owner.")
  assert.equal(readFileSync(file, "utf8").split("\n").filter(Boolean).length, 50)
})

test("a gateway stays up when the access requests file cannot be used", async t => {
  const box = computer(t)
  mkdirSync(join(box.data, "gateway"), { mode: 0o700 })
  writeFileSync(join(box.data, "gateway", "requests.jsonl"), "{bad\n", { mode: 0o600 })
  const input = [
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "request_access", arguments: { path: "a.b" } } },
    { jsonrpc: "2.0", id: 2, method: "ping" },
  ].map(message => JSON.stringify(message)).join("\n") + "\n"
  const env = { PATH: "/usr/bin:/bin", HOME: box.home, EVERYPLACE_HOME: box.data, EVERYPLACE_TEST_HOME: box.home }
  const args = [cli, "gateway", "--codex-home", box.codexHome, "--grants-from", box.grantsFile, "--access-requests"]
  const result = await execChild(process.execPath, args, { env, cwd: box.root, input })
  assert.equal(result.code, 0, result.stderr)
  const [refused, ping] = result.stdout.trim().split("\n").map(line => JSON.parse(line))
  assert.equal(refused.result.isError, true)
  assert.match(refused.result.content[0].text, /^Not recorded, .+requests --clear\.$/)
  assert.deepEqual(ping, { jsonrpc: "2.0", id: 2, result: {} })
})
})
