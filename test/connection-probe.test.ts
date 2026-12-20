// What check --probe may call, and what it says when the read proves nothing.
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
// @ts-expect-error plain JavaScript helper
import * as harness from "./connection-setup-helper.mjs"
const { CALENDAR_TOOLS, CALENDAR_URL, GMAIL_URL, sandbox } = harness as any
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

test("probes run in parallel while preserving row order and isolating errors", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.connections([
    { name: "google_calendar", url: CALENDAR_URL },
    { name: "gmail", url: GMAIL_URL },
  ])
  box.register("google_calendar", CALENDAR_URL)
  box.register("gmail", GMAIL_URL)
  box.signIn("google_calendar")
  box.signIn("gmail")
  // Fake Codex holds the first probe until the second arrives, proving both run concurrently.
  const arrived = join(box.root, "in-flight.json")
  writeFileSync(join(box.bin, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const rl = require("node:readline")
const seen = []
const pending = []
const reply = (id, result) => console.log(JSON.stringify({ id, result }))
if (process.argv.slice(2).join(" ") === "mcp list --json") {
  import(${JSON.stringify(helper)}).then(m => m.fakeCodexMain(${JSON.stringify(box.bin)}))
} else {
  const servers = [
    {
      name: "google_calendar", httpUrl: ${JSON.stringify(CALENDAR_URL)}, runtimeStatus: "connected", authStatus: "oAuth",
      tools: { list_events: { name: "list_events", annotations: { readOnlyHint: true, destructiveHint: false } } },
    },
    {
      name: "gmail", httpUrl: ${JSON.stringify(GMAIL_URL)}, runtimeStatus: "connected", authStatus: "oAuth",
      tools: { search_threads: { name: "search_threads", annotations: { readOnlyHint: true, destructiveHint: false } } },
    },
  ]
  rl.createInterface({ input: process.stdin }).on("line", line => {
    const { id, method, params } = JSON.parse(line)
    if (method === "initialized") return
    if (method === "initialize") return reply(id, {})
    if (method === "thread/start") return reply(id, { thread: { id: "t1" } })
    if (method === "mcpServerStatus/list") return reply(id, { data: servers, nextCursor: null })
    if (method === "mcpServer/tool/call") {
      seen.push(params.server)
      pending.push({ id, server: params.server })
      if (pending.length === 2) {
        fs.writeFileSync(${JSON.stringify(arrived)}, JSON.stringify(seen))
        // Reply in reverse order, with one error and one read success.
        const [first, second] = pending
        reply(second.id, { isError: true, content: [{ type: "text", text: "denied" }] })
        reply(first.id, { content: [{ type: "text", text: "ok" }] })
      }
    }
  })
}
`, { mode: 0o755 })
  const result = await probe(box)
  assert.equal(result.report.toolsCalled, true)
  assert.deepEqual(
    result.report.connections.map((row: any) => [row.name, row.access]),
    [["google_calendar", "read"], ["gmail", "none"]],
  )
  assert.deepEqual(JSON.parse(readFileSync(arrived, "utf8")), ["google_calendar", "gmail"])
})
