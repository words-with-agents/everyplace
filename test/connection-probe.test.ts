// What check --probe may call, and what it says when the read proves nothing.
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
// @ts-expect-error plain JavaScript helper
import * as harness from "./connection-setup-helper.mjs"
const { CALENDAR_TOOLS, CALENDAR_URL, sandbox } = harness as any
const helper = new URL("./connection-setup-helper.mjs", import.meta.url).href

async function probe(box: any) {
  const result = await box.cli(["connections", "check", "--probe", "--json"])
  const report = JSON.parse(result.stdout)
  return { ...result, report, access: report.connections[0].access }
}
function calendar(t: any) {
  const box = sandbox(t)
  box.connections([{ name: "google_calendar", url: CALENDAR_URL }])
  box.register("google_calendar", CALENDAR_URL)
  box.signIn("google_calendar")
  return box
}

test("a probe Codex could not finish reports unknown, not none", { timeout: 30_000 }, async t => {
  const box = calendar(t)
  // The app-server exits on the tool call, as when Codex crashes or loses the connection.
  writeFileSync(join(box.bin, "codex"), `#!${process.execPath}
const write = process.stdout.write.bind(process.stdout)
process.stdout.write = text => String(text).includes("UPSTREAM-RESULT") ? process.exit(1) : write(text)
import(${JSON.stringify(helper)}).then(m => m.fakeCodexMain(${JSON.stringify(box.bin)}))
`, { mode: 0o755 })
  const lost = await probe(box)
  assert.equal(lost.access, "unknown")
  assert.equal(lost.code, 2, "unproven access is not a pass")
})

test("a read the service refuses reports none without its message", { timeout: 30_000 }, async t => {
  const box = calendar(t)
  box.results({ "google_calendar.list_events": { isError: true, content: [{ type: "text", text: "PRIVATE-BODY" }] } })
  const denied = await probe(box)
  assert.equal(denied.access, "none")
  assert.equal(denied.code, 2)
  assert.doesNotMatch(denied.stdout + denied.stderr, /PRIVATE-BODY/)
})

test("the probe calls only a tool the server lists as read-only", { timeout: 30_000 }, async t => {
  const { list_events, ...others } = CALENDAR_TOOLS
  const writing = { ...list_events, annotations: { readOnlyHint: false, destructiveHint: false } }
  for (const tools of [others, { ...others, list_events: writing }]) {
    const box = calendar(t)
    box.status({ google_calendar: { tools } })
    const result = await probe(box)
    assert.deepEqual(box.toolCalls(), [])
    assert.equal(result.access, "unknown")
    assert.equal(result.report.toolsCalled, false)
    assert.equal(result.code, 2)
  }
})

test("an answer without content proves nothing", { timeout: 30_000 }, async t => {
  const box = calendar(t)
  box.results({ "google_calendar.list_events": {} })
  assert.equal((await probe(box)).access, "unknown")
})
