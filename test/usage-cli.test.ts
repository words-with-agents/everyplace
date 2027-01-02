import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { PassThrough, Readable } from "node:stream"
import { parse } from "valibot"
// @ts-expect-error plain JavaScript package
import { main, paths, uploadUsage } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { collect } from "../cli/src/usage/index.mjs"
import { initializeWorkspaces, machineFromToken } from "../server/utils/everyplace.ts"
import { UsageBody } from "../server/utils/everyplace-schemas.ts"
import { saveUsageFromToken, workspaceUsage } from "../server/utils/usage.ts"
import { testDb, pairComputer, byId } from "./helpers.ts"
import { usageShareCommand } from "../app/utils/action-prompt.ts"
// @ts-expect-error plain JavaScript package
import { toolFailure } from "../cli/src/usage/failure.mjs"

test("tool failures name the tool, the cause class and one next step without echoing error text", () => {
  const coded = (code: string, message = "open /home/someone/usage.db") => Object.assign(new Error(message), { code })
  const text = {
    pairing: toolFailure("get_workflows", Object.assign(new Error("Pairing changed. Restart Everyplace."), { status: 401 })),
    access: toolFailure("get_my_limitations", Object.assign(new Error("This computer syncs skills only."), { status: 403 })),
    status: toolFailure("get_my_limitations", Object.assign(new Error("token=abc"), { status: 503 })),
    missing: toolFailure("get_workflows", coded("ENOENT")),
    sqlite: toolFailure("get_local_usage", coded("ERR_SQLITE_ERROR", "unable to open /home/someone/usage.db")),
    syntax: toolFailure("get_workflows", new SyntaxError("Unexpected token in /home/someone/x.json")),
    invalid: toolFailure("get_local_usage", new Error("Choose a page between 1 and 1000000.")),
    unknown: toolFailure("get_workflows", new TypeError("cannot read /home/someone/x")),
  }
  assert.match(text.pairing, /^get_workflows was rejected by Everyplace \(HTTP 401\): this computer is not paired.*everyplace status/)
  assert.match(text.access, /^get_my_limitations was refused by Everyplace \(HTTP 403\): .*skills-only pairing\. Pair it again .*full access\.$/)
  assert.match(text.status, /^get_my_limitations failed: Everyplace answered HTTP 503\. Retry later\./)
  assert.match(text.missing, /a local file it needs is missing\. Run everyplace sync/)
  assert.match(text.sqlite, /the local database could not be read\. Run everyplace status/)
  assert.match(text.syntax, /a local file could not be parsed/)
  assert.equal(text.invalid, "get_local_usage failed: Choose a page between 1 and 1000000.")
  assert.match(text.unknown, /for a reason that stays on this computer/)
  assert.doesNotMatch(Object.values(text).join("\n"), /someone|token=abc|Pairing changed|skills only/)
})

test("a person at a terminal reads the usage summary as text, and a pipe gets the result", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-cli-text-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const folder = join(home, ".claude", "projects", "project")
  mkdirSync(folder, { recursive: true })
  const ts = Date.now()
  writeFileSync(join(folder, "session.jsonl"), [
    { type: "assistant", sessionId: "s", timestamp: ts - 1000, message: { content: [{ type: "tool_use", id: "x", name: "mcp__github__search", input: {} }] } },
    { type: "user", sessionId: "s", timestamp: ts, message: { content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] } },
  ].map(e => JSON.stringify(e)).join("\n") + "\n")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data") }
  const lines: string[] = []
  assert.equal(await main(["usage"], { env, log: (line: string) => lines.push(line), output: { isTTY: true } }), 0)
  assert.match(lines.join("\n"), /^[^\n]*\n\nLocal activity · UTC · all projects\n(\d{4}-\d{2}-\d{2}  \S+  \S+  ×1  0 failed  [^\n]+\n?){2}$/)
  assert.match(lines.join("\n"), /\d{4}-\d{2}-\d{2}  mcp  github\/search  ×1  0 failed  1000 ms across 1 timed/)
  lines.length = 0
  assert.equal(await main(["usage"], { env, log: (line: string) => lines.push(line) }), 0)
  assert.equal(JSON.parse(lines[0]!).output.days[0].name, "search")
})

test("usage stays local until a paired sync explicitly shares it", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-cli-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const data = join(home, "data")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data }
  const lines: string[] = []
  const run = (...args: string[]) => main(args, { env, log: (line: string) => lines.push(line) })
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "owner")
  const pairing = await pairComputer(db, "owner", ws!.id, "Studio")
  const folder = join(home, ".claude", "projects", "private-project")
  mkdirSync(folder, { recursive: true })
  const sessionId = "private-session"
  const ts = Date.now()
  const events = [
    { type: "assistant", sessionId, timestamp: ts - 1000, message: { content: [
      { type: "tool_use", id: "x", name: "mcp__github__search", input: { password: "private-value" } },
      { type: "tool_use", id: "y", name: "Skill", input: { skill: "plugin:check" } },
    ] } },
    { type: "user", sessionId, timestamp: ts, message: { content: [
      { type: "tool_result", tool_use_id: "x", content: "private-output", is_error: true },
    ] } },
  ]
  writeFileSync(join(folder, "session.jsonl"), events.map(e => JSON.stringify(e)).join("\n") + "\n")
  let uploads = 0
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    const machine = await machineFromToken(db, new Headers(init.headers).get("authorization"))
    if (url.pathname === "/api/device/sync") return Response.json({ revision: 1, items: [] })
    assert.equal(url.pathname, "/api/device/usage")
    assert.doesNotMatch(String(init.body), /private-|sessionId|token|password/)
    const body = parse(UsageBody, JSON.parse(String(init.body)))
    uploads++
    if (uploads === 1) return Response.json({}, { status: 503 })
    return Response.json(await saveUsageFromToken(db, byId(machine.id), body))
  })
  mkdirSync(data)
  writeFileSync(join(data, "config.json"), JSON.stringify({ ...pairing, server: "https://example.test" }))
  assert.equal(await run("sync"), 0)
  assert.ok(!existsSync(join(data, "usage")))
  assert.equal(await run("usage", "--json"), 0)
  assert.match(lines.at(-1)!, /search/)
  assert.doesNotMatch(lines.join(" "), /private-/)
  assert.equal(uploads, 0)
  assert.equal(usageShareCommand("https://example.test", pairing.workspaceId, "versioned.tgz"),
    `npx --yes --allow-remote=root --package=https://example.test/versioned.tgz everyplace sync --watch --share-usage --profile '${pairing.workspaceId}' --server 'https://example.test'`)
  const shareTo = (workspaceId: string, origin: string) => ["sync", "--share-usage", "--workspace", workspaceId, "--server", origin]
  await assert.rejects(run(...shareTo("ws_other", "https://example.test")), /does not match/)
  await assert.rejects(run(...shareTo(pairing.workspaceId, "https://other.example.test")), /does not match/)
  await assert.rejects(run("sync", "--share-usage", "--workspace", pairing.workspaceId), /both/)
  assert.equal(uploads, 0)
  assert.equal(await run(...shareTo(pairing.workspaceId, "https://example.test")), 1)
  assert.equal(await run(...shareTo(pairing.workspaceId, "https://example.test")), 0)
  assert.equal(await run("sync", "--share-usage"), 0)
  assert.equal(uploads, 2)
  const { rows } = await workspaceUsage(db, "owner", ws!.id)
  assert.equal(rows.length, 3)
  assert.equal(rows.find(r => r.kind === "mcp")?.durationMs, 1000)
  assert.equal(rows.find(r => r.kind === "mcp")?.errors, 1)

  const older = ts - 60 * 86_400_000
  writeFileSync(join(folder, "older.jsonl"), JSON.stringify({ ...events[0], sessionId: "older", timestamp: older }) + "\n")
  await assert.rejects(run("sync", "--usage-days", "90"), /--share-usage/)
  await assert.rejects(run("sync", "--share-usage", "--usage-days", "91"), /30 or 90/)
  assert.equal(await run("sync", "--share-usage"), 0)
  assert.equal(uploads, 2)
  assert.equal(await run("sync", "--share-usage", "--usage-days", "90"), 0)
  assert.equal(uploads, 3)
  assert.equal((await workspaceUsage(db, "owner", ws!.id)).rows[0]!.day, new Date(older).toISOString().slice(0, 10))
})

test("the local MCP only exposes Teleproxy totals when enabled at startup", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-metrics-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: home }
  mkdirSync(join(home, "usage"))
  const db = new DatabaseSync(join(home, "usage", "teleproxy.db"))
  db.exec(`CREATE TABLE requests(day, endpoint, route, requests, errors, bytes, durationMs);
    INSERT INTO requests VALUES (date('now'), '/v1/messages', 'native', 5, 1, 1500, 620),
      ('2020-01-01', '/v1/messages', 'native', 1, 0, 200, 80)`)
  db.close()
  const run = async (args?: { promptSignals: boolean }, ...flags: string[]) => {
    const input = Readable.from([JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1,
      params: { name: "get_teleproxy_usage", arguments: args } }) + "\n"])
    const output = new PassThrough()
    await main(["mcp", ...flags], { env, input, output })
    return JSON.parse(output.read().toString())
  }
  assert.equal((await run()).error.code, -32602)
  const { result } = await run(undefined, "--teleproxy-usage")
  const rows = JSON.parse(result.content[0].text)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].requests, 5)
  assert.equal(rows[0].bytes, 1500)
  const signals = async () => {
    const reply = await run({ promptSignals: true }, "--teleproxy-usage")
    assert.ok(reply.result)
    return JSON.parse(reply.result.content[0].text)
  }
  assert.deepEqual(await signals(), [])
  const metrics = new DatabaseSync(join(home, "usage", "teleproxy.db"))
  metrics.exec(`CREATE TABLE prompt_signals(day, signal, hits);
    INSERT INTO prompt_signals VALUES (date('now'), 'request', 2), ('2020-01-01', 'idea', 5)`)
  metrics.close()
  assert.deepEqual((await signals()).map((r: { signal: string; hits: number }) => [r.signal, r.hits]), [["request", 2]])
  assert.ok(!existsSync(join(home, "usage", "usage.db")))
})

test("stdio and CLI page through the same local dates, and only the startup flag enables sharing", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-mcp-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const data = join(home, "data")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data }
  const folder = join(data, "usage", "inbox")
  mkdirSync(folder, { recursive: true })
  const date = new Date(Date.now() - 100 * 86_400_000).toISOString().slice(0, 10)
  const archive = Array.from({ length: 51 }, (_, i) => ({
    v: 1, id: "old-" + i, ts: `${date}T22:00:00Z`, kind: "tool", name: "old_" + i,
  }))
  const current = { v: 1, id: "new", ts: Date.now(), kind: "skill", name: "today" }
  writeFileSync(join(folder, "proxy.jsonl"), [...archive, current].map(r => JSON.stringify(r)).join("\n") + "\n")
  writeFileSync(join(data, "config.json"), JSON.stringify({ token: "secret", machineId: "mc_1", server: "https://example.test" }))
  const bodies: string[] = []
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.href, "https://example.test/api/device/usage")
    bodies.push(String(init.body))
    return Response.json({ stored: true })
  })
  const send = async (requests: object[], ...flags: string[]) => {
    const input = Readable.from(requests.map(r => JSON.stringify({ jsonrpc: "2.0", ...r }) + "\n"))
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    assert.equal(await main(["mcp", ...flags], { env, input, output }), 0)
    assert.doesNotMatch(text, /secret|example.test|proxy.jsonl/)
    return text.trim().split("\n").map(line => JSON.parse(line))
  }
  const call = (id: number, args: object) => ({ id, method: "tools/call", params: { name: "get_local_usage", arguments: args } })
  const share = { id: 8, method: "tools/call", params: { name: "share_usage" } }
  const replies = await send([
    { id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
    { method: "notifications/initialized" }, { id: 2, method: "tools/list" },
    call(3, { from: date, to: date }), call(4, { from: date, to: date, page: 2 }),
    call(5, { from: "2020-02-31" }), call(6, { page: 0 }), call(7, { path: home }), share,
  ])
  assert.equal(replies.length, 8)
  assert.equal(replies[0].result.protocolVersion, "2025-11-25")
  const [legacy] = await send([{ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }])
  assert.equal(legacy.result.protocolVersion, "2025-06-18")
  assert.deepEqual(replies[1].result.tools.map((tool: any) => tool.name), ["get_local_usage"])
  const first = JSON.parse(replies[2].result.content[0].text)
  const second = JSON.parse(replies[3].result.content[0].text)
  assert.equal(first.nextPage, 2)
  assert.equal(second.nextPage, null)
  for (const key of ["days", "recent"]) {
    assert.equal(new Set([...first[key], ...second[key]].map(r => r.name)).size, 51)
    assert.equal(second[key].length, 1)
  }
  assert.equal(replies[4].result.isError, true)
  assert.equal(replies[5].result.isError, true)
  assert.equal(replies[4].result.structuredContent.failure.code, "EVERYPLACE_FAILED")
  assert.equal(replies[4].result.structuredContent.failure.why, "get_local_usage failed: Use a UTC date in YYYY-MM-DD format.")
  assert.equal(replies[4].result.structuredContent.changed, "no")
  assert.equal(replies[5].result.structuredContent.failure.code, "WHOCALLS_INVALID_INPUT")
  assert.match(replies[5].result.structuredContent.failure.why, /^usage\.local rejected its input: page:/)
  assert.equal(replies[6].result.structuredContent.failure.code, "WHOCALLS_INVALID_INPUT")
  assert.equal(replies[7].error.code, -32602)
  const logs: string[] = []
  await main(["usage", "--json", "--from", date, "--to", date, "--page", "2"], { env, log: (s: string) => logs.push(s) })
  assert.deepEqual(JSON.parse(logs[0]!).output, second)
  assert.equal(bodies.length, 0)
  const [shared] = await send([share], "--share-usage")
  assert.equal(shared.result.structuredContent.output.synced, true)
  assert.equal(bodies.length, 1)
  assert.match(bodies[0]!, /today/)
  assert.doesNotMatch(bodies[0]!, new RegExp(`old_|${date}|secret`))
})

test("usage without a page prints every daily total to a person and one page to an agent", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-history-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data") }
  const folder = join(env.EVERYPLACE_HOME, "usage", "inbox")
  mkdirSync(folder, { recursive: true })
  const events = Array.from({ length: 60 }, (_, i) => ({ v: 1, id: String(i), ts: Date.parse("2026-01-01") + i * 86_400_000, kind: "tool", name: "Read" }))
  writeFileSync(join(folder, "calls.jsonl"), events.map(e => JSON.stringify(e)).join("\n") + "\n")
  const usage = async (...args: string[]) => {
    const logs: string[] = []
    assert.equal(await main(args, { env, log: (s: string) => logs.push(s) }), 0)
    return JSON.parse(logs[0]!).output
  }
  for (const args of [["usage", "--json"], ["--json", "usage"]]) {
    const { days } = await usage(...args)
    assert.equal(days.length, 60)
    assert.ok(days.some((row: { day: string }) => row.day === "2026-03-01"))
  }
  assert.equal((await usage("--from", "2026-02-01", "usage", "--page", "1")).days.length, 29)
  const input = Readable.from([JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1, params: { name: "get_local_usage" } }) + "\n"])
  const output = new PassThrough()
  await main(["mcp"], { env, input, output })
  const report = JSON.parse(JSON.parse(output.read().toString()).result.content[0].text)
  assert.equal(report.days.length, 50)
  assert.equal(report.nextPage, 2)
})

test("sample one call per three for each skill, keeping adjacent tools in the same local session", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-review-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data") }
  const folder = join(env.EVERYPLACE_HOME, "usage", "inbox")
  mkdirSync(folder, { recursive: true })
  const day = "2026-01-03"
  const events = [
    { name: "Read", kind: "tool" },
    { name: "review", error: true },
    { name: "unrelated", kind: "tool", session: "elsewhere" },
    { name: "Edit", kind: "tool" },
    { name: "review" }, { name: "review" }, { name: "review" },
    { name: "notes", session: undefined },
  ].map((event, i) => ({ v: 1, id: String(i), session: "private-id", ts: Date.parse(day) + i, kind: "skill", ...event }))
  writeFileSync(join(folder, "calls.jsonl"), events.map(e => JSON.stringify(e)).join("\n") + "\n")
  const logs: string[] = []
  await main(["usage", "--sample-skills", "--json", "--from", day], { env, log: (s: string) => logs.push(s) })
  const report = JSON.parse(logs[0]!).output
  assert.deepEqual(report.samples.map((r: { at: string }) => r.at), [7, 6, 1].map(i => new Date(Date.parse(day) + i).toISOString()))
  assert.deepEqual(report.samples.map((row: { assessment: string }) => row.assessment), ["unconfirmed", "repeated", "failed"])
  assert.equal(report.samples[2].error, true)
  assert.equal(report.samples[2].previous, "Read")
  assert.equal(report.samples[2].next, "Edit")
  assert.equal(report.samples[0].previous, null)
  assert.doesNotMatch(logs[0]!, /private-id|elsewhere|unrelated/)
  const input = Readable.from([JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1,
    params: { name: "get_local_usage", arguments: { sampleSkills: true, from: day } } }) + "\n"])
  const output = new PassThrough()
  await main(["mcp"], { env, input, output })
  assert.deepEqual(JSON.parse(JSON.parse(output.read().toString()).result.content[0].text), report)
})

test("the optional auditor summarizes current sampled skills without exposing their text", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-audit-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const plugin = join(home, "audit.mjs")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: home, EVERYPLACE_SKILL_AUDITOR: plugin }
  const folder = join(home, "usage", "inbox")
  const skill = join(home, "workspace", "skills", "notes")
  mkdirSync(folder, { recursive: true })
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, "SKILL.md"), "private instructions")
  writeFileSync(plugin, `export function audit([{ text }]) {
    return { clauses: 2, review: { total: 1 }, diagnostics: [{ code: "logic.conflict", message: text }] }
  }`)
  const events = ["notes", "missing"].map(name => ({ v: 1, id: name, ts: Date.now(), durationMs: 20, kind: "skill", name }))
  writeFileSync(join(folder, "calls.jsonl"), events.map(e => JSON.stringify(e)).join("\n") + "\n")
  const logs: string[] = []
  await main(["usage", "--sample-skills", "--json"], { env, log: (s: string) => logs.push(s) })
  const report = JSON.parse(logs[0]!).output
  assert.deepEqual(report.currentSkills, [{ name: "notes", clauses: 2, conflicts: 1, review: 1 }])
  assert.equal(report.samples[0].assessment, "completed")
  assert.doesNotMatch(logs[0]!, /private instructions|audit.mjs|SKILL.md/)
  const input = Readable.from([JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1,
    params: { name: "get_local_usage", arguments: { sampleSkills: true } } }) + "\n"])
  const output = new PassThrough()
  await main(["mcp"], { env, input, output })
  assert.deepEqual(JSON.parse(JSON.parse(output.read().toString()).result.content[0].text), report)
})

test("a failing auditor never echoes its own message", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-audit-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const plugin = join(home, "audit.mjs")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: home, EVERYPLACE_SKILL_AUDITOR: plugin }
  const folder = join(home, "usage", "inbox")
  const skill = join(home, "workspace", "skills", "notes")
  mkdirSync(folder, { recursive: true })
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, "SKILL.md"), "private instructions")
  writeFileSync(join(folder, "calls.jsonl"), JSON.stringify({ v: 1, id: "notes", ts: Date.now(), durationMs: 20, kind: "skill", name: "notes" }) + "\n")
  const call = async () => {
    const input = Readable.from([JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1,
      params: { name: "get_local_usage", arguments: { sampleSkills: true } } }) + "\n"])
    const output = new PassThrough()
    await main(["mcp"], { env, input, output })
    return JSON.parse(output.read().toString()).result
  }
  for (const source of [
    `export function audit([{ path, text }]) { throw new Error(path + " " + text) }`,
    `throw new Error("private instructions at load")`,
  ]) {
    writeFileSync(plugin, source)
    const result = await call()
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /get_local_usage failed: The skill auditor in EVERYPLACE_SKILL_AUDITOR failed\./)
    assert.doesNotMatch(result.content[0].text, /private instructions|SKILL\.md|audit\.mjs/)
  }
})

test("Codex skill samples skip their own tool call, not separate calls at the same time", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-codex-review-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data") }
  const folder = join(home, ".codex", "sessions")
  mkdirSync(folder, { recursive: true })
  const timestamp = "2026-01-03T12:00:00.000Z"
  const call = (call_id: string, name: string, args = "{}") => ({
    timestamp, type: "response_item", payload: { type: "function_call", call_id, name, arguments: args },
  })
  const result = (call_id: string, output: string) => ({
    timestamp, type: "response_item", payload: { type: "function_call_output", call_id, output },
  })
  const events = [
    { timestamp, type: "session_meta", payload: { id: "local-session" } },
    call("a", "list_files"),
    call("b", "exec_command", '{"cmd":"cat skills/review/SKILL.md"}'),
    result("b", "Chunk ID: abc\nWall time: 0.1 seconds\nProcess exited with code 1\nOriginal token count: 2\nOutput:\nnot found"),
    call("c", "exec_command", '{"cmd":"cat skills/notes/SKILL.md"}'),
    result("c", "Chunk ID: def\nWall time: 0.1 seconds\nOutput:\nExit code: 1\nProcess exited with code 1"),
    call("d", "run_checks"),
  ]
  writeFileSync(join(folder, "rollout-review.jsonl"), events.map(event => JSON.stringify(event)).join("\n") + "\n")
  const samples = async () => {
    const logs: string[] = []
    await main(["usage", "--sample-skills", "--json"], { env, log: (line: string) => logs.push(line) })
    assert.equal(JSON.parse(logs[0]!).output.samples[1].assessment, "read-failed")
    const report = JSON.parse(logs[0]!).output
    assert.equal(report.samples[0].assessment, "inferred")
    return report.samples.map(({ name, previous, next }: { name: string, previous: string | null, next: string | null }) => [name, previous, next])
  }
  const expected = [
    ["notes", "review", "run_checks"],
    ["review", "list_files", "notes"],
  ]
  assert.deepEqual(await samples(), expected)
  const { DatabaseSync } = await import("node:sqlite")
  const database = join(env.EVERYPLACE_HOME, "usage", "usage.db")
  const db = new DatabaseSync(database)
  db.exec("UPDATE events SET error = 0; UPDATE files SET cursor = json_remove(cursor, '$.parserVersion')")
  db.close()
  const input = Readable.from([JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1,
    params: { name: "get_local_usage", arguments: { sampleSkills: true } } }) + "\n"])
  const output = new PassThrough()
  await main(["mcp"], { env, input, output })
  const report = JSON.parse(JSON.parse(output.read().toString()).result.content[0].text)
  assert.deepEqual(report.samples.map((row: { assessment: string }) => row.assessment), ["inferred", "read-failed"])
  const legacyDb = new DatabaseSync(database)
  legacyDb.exec("DROP INDEX IF EXISTS events_invocation; ALTER TABLE events DROP COLUMN invocation_id; PRAGMA user_version = 1")
  legacyDb.close()
  assert.deepEqual(await samples(), expected)
})

test("uploadUsage skips idle watch ticks and still uploads after failed uploads, day rollover, usageDays change, or external db writes", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-usage-idle-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const data = join(home, "data")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data }
  const where = paths(env)
  const config = { server: "https://example.test", token: "tok_usage", machineId: "mc_usage", workspaceId: "ws_u" }
  mkdirSync(data, { recursive: true })
  writeFileSync(where.config, JSON.stringify(config))
  const folder = join(home, ".claude", "projects", "proj-idle")
  mkdirSync(folder, { recursive: true })
  const DAY = 86_400_000
  const day0 = Math.floor(Date.now() / DAY) * DAY - 2 * DAY + 12 * 3_600_000
  const makeEvent = (id: string, ts: number, sessionId = "sess-1") => JSON.stringify({
    type: "assistant",
    sessionId,
    timestamp: new Date(ts).toISOString(),
    message: { content: [{ type: "tool_use", id, name: "Read", input: {} }] },
  })
  const transcript = join(folder, "session.jsonl")
  writeFileSync(transcript, makeEvent("t1", day0) + "\n")

  let uploads = 0
  let failNext = false
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    assert.equal(url.pathname, "/api/device/usage")
    uploads++
    if (failNext) return Response.json({ message: "unavailable" }, { status: 503 })
    return Response.json({ stored: true })
  })

  const cache: Record<string, unknown> = {}
  // Startup tick always runs sharedSummary + shareUsage.
  assert.equal(await uploadUsage(where, config, 30, cache, day0), true)
  assert.equal(uploads, 1)

  // Idle tick on same UTC day with 0 new records skips sharedSummary + shareUsage.
  assert.equal(await uploadUsage(where, config, 30, cache, day0 + 30_000), false)
  assert.equal(uploads, 1)

  // Changing usageDays forces a run; next idle tick skips again.
  assert.equal(await uploadUsage(where, config, 90, cache, day0 + 60_000), true)
  assert.equal(await uploadUsage(where, config, 90, cache, day0 + 90_000), false)

  // Failed upload on new records must retry on the next idle tick even though collect() now sees 0 records.
  writeFileSync(transcript, makeEvent("t1", day0) + "\n" + makeEvent("t2", day0 + 1000) + "\n")
  failNext = true
  await assert.rejects(uploadUsage(where, config, 90, cache, day0 + 120_000), /unavailable/)
  failNext = false
  assert.equal(await uploadUsage(where, config, 90, cache, day0 + 150_000), true)
  assert.equal(uploads, 3)
  assert.equal(await uploadUsage(where, config, 90, cache, day0 + 180_000), false)

  // UTC day rollover runs again.
  const day1 = day0 + 86_400_000
  assert.equal(await uploadUsage(where, config, 90, cache, day1), true)
  assert.equal(await uploadUsage(where, config, 90, cache, day1 + 30_000), false)

  // External write to usage.db (e.g. from `everyplace usage`) is detected even when collect() finds 0 new records.
  writeFileSync(transcript, makeEvent("t1", day0) + "\n" + makeEvent("t2", day0 + 1000) + "\n" + makeEvent("t3", day1 + 5000, "sess-2") + "\n")
  const ext = await collect({ ...where, now: day1 + 10_000 })
  assert.ok(ext.records > 0)
  assert.equal(await uploadUsage(where, config, 90, cache, day1 + 60_000), true)
  assert.equal(uploads, 4)

  // A second collector commits after the summary is built but before the POST finishes.
  writeFileSync(transcript, makeEvent("t4", day1 + 7000, "sess-3") + "\n", { flag: "a" })
  t.mock.method(globalThis, "fetch", async () => {
    uploads++
    if (uploads === 5) {
      writeFileSync(transcript, makeEvent("t5", day1 + 8000, "sess-4") + "\n", { flag: "a" })
      assert.ok((await collect({ ...where, now: day1 + 90_000 })).records > 0)
    }
    return Response.json({ stored: true })
  })
  assert.equal(await uploadUsage(where, config, 90, cache, day1 + 90_000), true)
  assert.equal(await uploadUsage(where, config, 90, cache, day1 + 120_000), true)
  assert.equal(uploads, 6)
  assert.equal(await uploadUsage(where, config, 90, cache, day1 + 150_000), false)
})

test("CLI usage costs matches across actor, project, session, run, and pr with measured and estimated totals", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-costs-cli-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const data = join(home, "data")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data }
  const repoA = join(home, "repo-a")
  const repoB = join(home, "repo-b")
  mkdirSync(join(repoA, ".git"), { recursive: true })
  mkdirSync(join(repoB, ".git"), { recursive: true })
  const claudeDir = join(home, ".claude", "projects")
  mkdirSync(claudeDir, { recursive: true })
  const nowIso = new Date(Date.now() - 2000).toISOString()
  writeFileSync(join(claudeDir, "session-a.jsonl"), [
    { type: "user", sessionId: "s-a", uuid: "u-a", cwd: repoA, timestamp: nowIso, message: { role: "user", content: "hello" } },
    { type: "assistant", sessionId: "s-a", cwd: repoA, costUSD: 0.05, timestamp: nowIso, message: {
      id: "m-a", model: "claude-sonnet-4-5", usage: { input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 100 },
    } },
  ].map(e => JSON.stringify(e)).join("\n") + "\n")
  writeFileSync(join(claudeDir, "session-b.jsonl"), [
    { type: "user", sessionId: "s-b", uuid: "u-b", cwd: repoB, timestamp: nowIso, message: { role: "user", content: "[T3 Code: scheduled task check]" } },
    { type: "assistant", sessionId: "s-b", cwd: repoB, timestamp: nowIso, message: {
      id: "m-b", model: "claude-opus-4-5", usage: { input_tokens: 500, cache_read_input_tokens: 500, output_tokens: 50 },
    } },
  ].map(e => JSON.stringify(e)).join("\n") + "\n")
  writeFileSync(join(claudeDir, "session-none.jsonl"), [
    { type: "assistant", sessionId: "s-none", timestamp: nowIso, message: {
      id: "m-c", model: "claude-sonnet-4-5", usage: { input_tokens: 200, cache_read_input_tokens: 0, output_tokens: 20 },
    } },
  ].map(e => JSON.stringify(e)).join("\n") + "\n")

  const costs = async (...args: string[]) => {
    const logs: string[] = []
    assert.equal(await main(["usage", "costs", "--json", ...args], { env, log: (s: string) => logs.push(s) }), 0)
    return JSON.parse(logs[0]!).output
  }

  const byActor = await costs("--group-by", "actor")
  assert.deepEqual(byActor.map((r: any) => r.key).sort(), ["automation", "human", "unknown"])
  assert.equal(byActor.find((r: any) => r.key === "human").measuredUsd, 0.05)
  assert.equal(byActor.find((r: any) => r.key === "human").estimatedUsd, null)
  assert.ok(byActor.find((r: any) => r.key === "automation").estimatedUsd > 0)
  assert.equal(byActor.find((r: any) => r.key === "unknown").calls, 1)

  const byProject = await costs("--group-by", "project")
  assert.deepEqual(byProject.map((r: any) => r.key).sort(), ["repo-a", "repo-b", "unknown"])
  assert.equal(byProject.find((r: any) => r.key === "repo-a").measuredUsd, 0.05)
  assert.ok(byProject.find((r: any) => r.key === "repo-b").estimatedUsd > 0)

  const bySession = await costs("--group-by", "session")
  assert.equal(bySession.length, 3)
  assert.equal(bySession.reduce((sum: number, r: any) => sum + r.calls, 0), 3)

  const byRun = await costs("--group-by", "run")
  assert.equal(byRun.length, 3)
  assert.equal(byRun.filter((r: any) => r.key === "unknown").length, 1)

  const byPr = await costs("--group-by", "pr")
  assert.equal(byPr.length, 1)
  assert.equal(byPr[0].key, "unknown")
  assert.equal(byPr[0].calls, 3)

  assert.deepEqual(await costs("--group-by", "actor", "--from", "2020-01-01", "--to", "2020-01-02"), [])
})
