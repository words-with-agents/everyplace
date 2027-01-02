// Grants changed by two commands at once, and grants a gateway could not use.
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"
// @ts-expect-error plain JavaScript helper
import * as harness from "./connection-setup-helper.mjs"
const { CALENDAR_URL, sandbox } = harness as any
const NOTES_URL = "https://notes.example/mcp"
const cli = fileURLToPath(new URL("../cli/bin/everyplace.mjs", import.meta.url))
const helper = new URL("./connection-setup-helper.mjs", import.meta.url).href

describe("connection grants", { concurrency: 6 }, () => {
test("a revoke made while grant --reads waits for the server is kept", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.register("google_calendar", CALENDAR_URL)
  box.signIn("google_calendar")
  assert.equal((await box.cli(["connections", "grant", "other", "list_notes"])).code, 0)
  writeFileSync(join(box.bin, "codex"), `#!${process.execPath}
require("node:child_process").execFileSync(process.execPath, ${JSON.stringify([cli, "connections", "revoke", "other", "list_notes"])})
import(${JSON.stringify(helper)}).then(m => m.fakeCodexMain(${JSON.stringify(box.bin)}))
`, { mode: 0o755 })
  const granted = await box.cli(["connections", "grant", "google_calendar", "--reads"])
  assert.equal(granted.code, 0, granted.stderr)
  assert.equal(box.grants().reads.includes("other.list_notes"), false)
  assert.ok(box.grants().reads.includes("google_calendar.list_events"))
})

test("every grant that reports success survives other commands running at once", { timeout: 60_000 }, async t => {
  const box = sandbox(t)
  const tools = Array.from({ length: 8 }, (_, index) => `read_${index}`)
  const results = await Promise.all(tools.map(tool => box.cli(["connections", "grant", "notes", tool])))
  const expected = tools.filter((_, index) => results[index].code === 0).map(tool => `notes.${tool}`)
  assert.ok(expected.length)
  assert.deepEqual(box.grants().reads, expected)
})

test("a grant is refused while another command holds the grants file", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  assert.equal((await box.cli(["connections", "grant", "notes", "list_notes"])).code, 0)
  mkdirSync(box.grantsFile + ".lock")
  const refused = await box.cli(["connections", "revoke", "notes", "list_notes"])
  assert.notEqual(refused.code, 0)
  assert.match(refused.stderr, /Another command is changing the grants/)
  assert.deepEqual(box.grants().reads, ["notes.list_notes"])
})

test("revoking a read that is not granted fails and names it", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  assert.equal((await box.cli(["connections", "grant", "notes", "get_note", "list_notes"])).code, 0)
  for (const args of [["notes", "list_notes", "get_notes"], ["note", "--reads"]]) {
    const result = await box.cli(["connections", "revoke", ...args])
    assert.notEqual(result.code, 0, args.join(" "))
    assert.doesNotMatch(result.stdout, /Revoked/)
    assert.match(result.stderr, args.includes("--reads") ? /note has no read grants/ : /notes\.get_notes has no read grant/)
  }
  assert.deepEqual(box.grants().reads, ["notes.get_note", "notes.list_notes"])
})

test("grant refuses a path a gateway would not serve", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.register("google_calendar", CALENDAR_URL)
  const write = ["connections", "grant", "google_calendar.create_event", "--write", "--match", '{"calendarId":"primary"}']
  assert.equal((await box.cli(write)).code, 0)
  const before = box.grants()
  for (const [key, tool] of [["google_calendar", "create_event"], ["notes", "pages.list"], ["executor", "execute"]]) {
    const result = await box.cli(["connections", "grant", key, tool])
    assert.notEqual(result.code, 0, `${key}.${tool}`)
    assert.deepEqual(box.grants(), before)
  }
  assert.equal((await box.cli(["connections", "revoke", "google_calendar.create_event", "--write"])).code, 0)
  assert.equal((await box.cli(["connections", "grant", "google_calendar", "create_event"])).code, 0)
  assert.notEqual((await box.cli(write)).code, 0, "a write that is already a read")
})

test("grant --write takes any input or a destructive tool only when told to", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.register("google_calendar", CALENDAR_URL)
  const path = "google_calendar.delete_event"
  const write = ["connections", "grant", path, "--write"]
  for (const wrong of [write, [...write, "--destructive"], [...write, "--match", "{}"], ["connections", "grant", "google_calendar", "delete_event", "--destructive"]])
    assert.notEqual((await box.cli(wrong)).code, 0, wrong.join(" "))
  assert.equal((await box.cli([...write, "--match", "any"])).code, 0)
  assert.deepEqual(box.grants().writes[path], { endpoint: CALENDAR_URL, match: "any" })
  assert.equal((await box.cli([...write, "--match", "any", "--destructive"])).code, 0)
  assert.deepEqual(box.grants().writes[path], { endpoint: CALENDAR_URL, match: "any", destructive: true })
  assert.match((await box.cli(["connections", "grants"])).stdout, /^write google_calendar\.delete_event "any" destructive$/m)
})

test("grant --reads skips a listed tool whose name a gateway would not serve", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.register("google_calendar", CALENDAR_URL)
  box.signIn("google_calendar")
  const annotations = { readOnlyHint: true }
  box.status({ google_calendar: { tools: { list_events: { name: "list_events", annotations }, "events/list all": { name: "events/list all", annotations } } } })
  const granted = await box.cli(["connections", "grant", "google_calendar", "--reads"])
  assert.equal(granted.code, 0, granted.stderr)
  assert.deepEqual(box.grants().reads, ["google_calendar.list_events"])
  assert.equal((await box.cli(["connections", "grants"])).code, 0, "the file stays readable")
})

test("grant '*' follows a server's reads until '*' or --reads is revoked", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  const run = (...args: string[]) => box.cli(["connections", ...args])
  assert.match((await run("grant", "notes", "*")).stderr, /notes needs an HTTPS address/)
  assert.match((await run("grant", "constructor", "*")).stderr, /constructor needs an HTTPS address/)
  box.register("notes", NOTES_URL)
  assert.equal((await run("grant", "notes", "*")).code, 0)
  assert.equal((await run("grant", "notes", "list_notes")).code, 0)
  assert.deepEqual(box.grants(), { version: 1, reads: ["notes.list_notes"], prompts: [], writes: {}, follow: { notes: NOTES_URL } }, "older releases read the named grants and skip follow")
  assert.match((await run("grants")).stdout, /^read notes\.\*$/m)
  for (const args of [["grant", "notes.*", "--write", "--match", "any"], ["grant", "*", "--reads"], ["grant", "executor", "*"], ["grants", "import", "--", "--allow", "notes.*"]])
    assert.notEqual((await run(...args)).code, 0, args.join(" "))
  const named = await run("revoke", "notes", "list_notes")
  assert.notEqual(named.code, 0)
  assert.match(named.stderr, /notes\.\* still covers notes\.list_notes/)
  assert.equal((await run("grants", "import", "--", "--prompt", "notes.plan")).code, 0)
  assert.equal((await run("revoke", "notes", "plan")).code, 0, "a prompt is revoked alone")
  assert.deepEqual(box.grants().prompts, [])
  assert.deepEqual(box.grants().follow, { notes: NOTES_URL })
  assert.equal((await run("revoke", "notes", "*")).code, 0)
  assert.deepEqual(box.grants(), { version: 1, reads: ["notes.list_notes"], prompts: [], writes: {} })
  assert.match((await run("revoke", "notes", "*")).stderr, /notes\.\* has no read grant/)
  assert.equal((await run("grant", "notes", "*")).code, 0)
  assert.equal((await run("revoke", "notes", "--reads")).code, 0)
  assert.deepEqual(box.grants(), { version: 1, reads: [], prompts: [], writes: {} })
})

test("grants import keeps the match of a write the file already holds", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.register("google_calendar", CALENDAR_URL)
  assert.equal((await box.cli(["connections", "grant", "google_calendar.create_event", "--write", "--match", '{"calendarId":"primary"}'])).code, 0)
  const before = box.grants()
  const writes = join(box.root, "writes.json")
  writeFileSync(writes, JSON.stringify({ "google_calendar.create_event": { endpoint: CALENDAR_URL, match: { sendUpdates: "none" } } }))
  const changed = await box.cli(["connections", "grants", "import", "--", "--writes-from", writes])
  assert.notEqual(changed.code, 0)
  assert.match(changed.stderr, /already has another write grant/)
  assert.deepEqual(box.grants(), before)
  writeFileSync(writes, JSON.stringify(before.writes))
  assert.equal((await box.cli(["connections", "grants", "import", "--", "--writes-from", writes])).code, 0)
})
})
