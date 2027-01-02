import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { PassThrough, Readable } from "node:stream"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { forgetLimitations, localLimitations, workflowClient, workflowDays } from "../cli/src/usage/workflows.mjs"
// @ts-expect-error plain JavaScript package
import { workflowReport } from "../cli/src/usage/workflow-report.mjs"
// @ts-expect-error plain JavaScript package
import { workflowFolder } from "../cli/src/files.mjs"

const project = "/private-project"
const flags = ["--workflow-project", project, "--workflow-tool", "drop.publish"]
const secret = /private-|uploadUrl|https:/
const timestamp = new Date().toISOString()
const messages = (...rows: object[]) => rows.map(row => JSON.stringify({ timestamp, ...row }) + "\n").join("")

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "workflows-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const data = join(home, "data")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data }
  const collect = async (...args: string[]) => {
    const lines: string[] = []
    assert.equal(await main(["workflows", ...args], { env, log: (line: string) => lines.push(line) }), 0)
    assert.doesNotMatch(lines.join(""), secret)
    return JSON.parse(lines[0]!)
  }
  async function mcp(name: string, enabled = true) {
    const input = Readable.from([JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } }) + "\n"])
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    await main(enabled ? ["mcp", "--workflows"] : ["mcp"], { env, input, output })
    assert.doesNotMatch(text, secret)
    const { error, result } = JSON.parse(text)
    return error ?? JSON.parse(result.content[0].text)
  }
  function checkFiles() {
    const folder = join(data, "workflows")
    for (const file of readdirSync(folder, { recursive: true, withFileTypes: true }))
      if (file.isFile()) assert.doesNotMatch(readFileSync(join(file.parentPath, file.name), "latin1"), secret)
  }
  return { home, data, collect, mcp, checkFiles }
}

test("gateway bursts commit each count and release the workflow database even under steady traffic", t => {
  const { data } = fixture(t)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const client = workflowClient({ data }, null, { "collect-workflows": true }, () => {})
  t.after(() => client.close())
  const file = join(data, "workflows", "local", "workflows.db")
  const record = () => client.record(Date.now(), [{ server: "docs", tool: "read", status: "success", clientStatus: "success" }])
  record()
  assert.ok(existsSync(file + "-wal"))
  t.mock.timers.tick(200)
  record()
  const reader = new DatabaseSync(file, { readOnly: true })
  assert.equal(reader.prepare("SELECT count(*) AS n FROM runs").get()!.n, 2)
  reader.close()
  t.mock.timers.tick(50)
  assert.ok(!existsSync(file + "-wal"))
  record()
  client.close()
  assert.ok(!existsSync(file + "-wal"))
})

test("only an explicit local read sees workflow data and pairings never inherit it", async t => {
  const { home, data, collect, mcp, checkFiles } = fixture(t)
  assert.equal((await mcp("get_workflows", false)).code, -32602)
  assert.deepEqual((await mcp("get_workflows")).rows, [])
  assert.ok(!existsSync(join(data, "workflows")))
  const folder = join(home, ".claude", "projects")
  mkdirSync(folder, { recursive: true })
  const file = join(folder, "private-file.jsonl")
  const sessionId = "private-session"
  const assistant = { type: "assistant", sessionId, message: { content: [{ type: "tool_use", name: "mcp__drop__publish", id: "private-call", input: { file: "private-body" } }] } }
  writeFileSync(file, messages(
    { type: "user", uuid: "private-user", sessionId, cwd: project, message: { content: "publish private-text" } },
    assistant,
  ))
  for (const [i, cwd] of ["/elsewhere", undefined].entries())
    writeFileSync(join(folder, `other${i}.jsonl`), messages({ ...assistant, sessionId: String(i), cwd }))
  const scan = () => collect(...flags, "--workflow-source", "claude")
  const first = await scan()
  assert.equal(first.rows.length, 1)
  assert.equal(first.rows[0].attempts, 1)
  assert.equal(first.rows[0].unknown, 1)
  assert.deepEqual(await scan(), first)
  appendFileSync(file, messages({ type: "user", sessionId, message: { content: [{ type: "tool_result", tool_use_id: "private-call", is_error: true, content: "private-error" }] } }))
  const updated = await scan()
  assert.equal(updated.rows[0].unknown, 0)
  assert.equal(updated.rows[0].failedRuns, 1)
  assert.deepEqual(await mcp("get_workflows"), updated)
  assert.equal((await mcp("get_tool_friction")).rows[0].failures, 1)
  checkFiles()
  writeFileSync(join(data, "config.json"), JSON.stringify({ workspaceId: "another", token: "fake", machineId: "machine", server: "https://example.test" }))
  assert.deepEqual((await mcp("get_workflows")).rows, [])
})

test("T3 changes replace a whole run on its first UTC day, deletions retract and offline scans never erase", async t => {
  const { home, collect, mcp, checkFiles } = fixture(t)
  const folder = join(home, ".t3", "userdata")
  mkdirSync(folder, { recursive: true })
  const file = join(folder, "statev2.sqlite")
  const db = new DatabaseSync(file)
  const threads = "orchestration_v2_projection_threads"
  const items = "orchestration_v2_projection_turn_items"
  db.exec(`
    CREATE TABLE projection_projects(project_id,workspace_root,deleted_at);
    CREATE TABLE ${threads}(thread_id,project_id,updated_at,deleted_at,payload_json);
    CREATE TABLE orchestration_v2_projection_messages(message_id,thread_id,run_id,role,created_at,updated_at,payload_json);
    CREATE TABLE ${items}(thread_id,run_id,turn_item_id,ordinal,type,status,updated_at,payload_json);
    INSERT INTO projection_projects VALUES('a','${project}',NULL),('b','/other',NULL);
    INSERT INTO ${threads} VALUES('private-thread','a','${timestamp}',NULL,'{}'),('foreign','b','${timestamp}',NULL,'{}');
    INSERT INTO orchestration_v2_projection_messages VALUES('m','private-thread','private-run','user','${timestamp}','${timestamp}','{"createdBy":"user","text":"publish private-body"}');
  `)
  const put = (thread: string, ordinal: number, outcome: string) => {
    const toolCalls = [{ name: "tools.drop.publish", outcome }]
    const value = { path: "tools.drop.publish", value: { structuredContent: { id: "private-id", version: 1 } } }
    const payload = { toolName: "executor.execute", output: { structuredContent: { execution: { toolCalls, value } } } }
    db.prepare(`INSERT INTO ${items} VALUES(?, 'private-run', ?, ?, 'dynamic_tool','completed', ?, ?)`).run(thread, String(ordinal), ordinal, timestamp, JSON.stringify(payload))
  }
  put("private-thread", 1, "failure")
  put("foreign", 1, "success")
  const scan = () => collect(...flags, "--workflow-source", "t3")
  const first = await scan()
  assert.equal(first.rows.length, 1)
  assert.equal(first.rows[0].attempts, 1)
  assert.equal(first.rows[0].recoveredRuns, 0)
  put("private-thread", 2, "success")
  const recovered = await scan()
  assert.equal(recovered.rows[0].attempts, 2)
  assert.equal(recovered.rows[0].recoveredRuns, 1)
  assert.equal(recovered.rows[0].confirmed, 1)
  assert.deepEqual(await scan(), recovered)
  checkFiles()
  renameSync(file, file + ".offline")
  await assert.rejects(scan)
  assert.deepEqual((await mcp("get_workflows")).rows, recovered.rows)
  renameSync(file + ".offline", file)
  db.exec(`UPDATE ${threads} SET deleted_at='${timestamp}' WHERE thread_id='private-thread'`)
  db.close()
  assert.deepEqual((await scan()).rows, [])
  const store = new DatabaseSync(join(home, "data", "workflows", "local", "workflows.db"), { readOnly: true })
  t.after(() => store.close())
  for (const table of ["runs", "unrelated"]) assert.deepEqual(store.prepare(`SELECT * FROM ${table}`).all(), [])
})

test("Codex reads only the selected directory and tool, keeping run boundaries", async t => {
  const { home, collect, checkFiles } = fixture(t)
  const dir = join(home, ".codex", "sessions")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "rollout-private-test.jsonl")
  const event = (payload: object) => ({ type: "event_msg", payload })
  const finish = (id: string, result: object, tool = "publish") => event({
    type: "mcp_tool_call_end", call_id: id, invocation: { server: "drop", tool }, result,
  })
  writeFileSync(file, messages(
    { type: "session_meta", payload: { id: "private-session", cwd: project } },
    event({ type: "task_started", turn_id: "private-1" }),
    finish("private-a", { Err: "private-error" }),
    event({ type: "task_started", turn_id: "private-2" }),
    finish("private-b", { Ok: {} }),
    finish("private-c", { Ok: {} }, "private-tool"),
  ))
  const args = [...flags, "--workflow-source", "codex"]
  const { rows } = await collect(...args)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].attempts, 2)
  assert.equal(rows[0].recoveredRuns, 0)
  checkFiles()
  rmSync(file)
  assert.deepEqual((await collect(...args)).rows, [])
})

for (const selectPrevious of [false, true]) {
  test(`Codex attributes retries after a cwd change (previous directory ${selectPrevious ? "selected" : "unselected"})`, async t => {
    const { home, collect } = fixture(t)
    const dir = join(home, ".codex", "sessions")
    mkdirSync(dir, { recursive: true })
    const previous = "/previous-project"
    const event = (payload: object) => ({ type: "event_msg", payload })
    const finish = (call_id: string, result: object) => event({
      type: "mcp_tool_call_end", call_id, invocation: { server: "drop", tool: "publish" }, result,
    })
    writeFileSync(join(dir, "rollout-resumed.jsonl"), messages(
      { type: "session_meta", payload: { id: "private-session", cwd: previous } },
      event({ type: "task_started", turn_id: "private-resumed", started_at: Math.floor(Date.parse(timestamp) / 1000) }),
      { type: "turn_context", payload: { turn_id: "private-resumed", cwd: project } },
      finish("private-fail", { Err: "private-error" }),
      finish("private-retry", { Ok: {} }),
      event({ type: "task_complete", turn_id: "private-resumed" }),
    ))
    const { rows, coverage } = await collect(...flags, "--workflow-source", "codex",
      ...(selectPrevious ? ["--workflow-project", previous] : []))
    assert.equal(rows.length, 1)
    assert.equal(rows[0].attempts, 2)
    assert.equal(coverage.unattributed, 0)
    assert.equal(rows[0].repeatedRuns, 1)
    assert.equal(rows[0].recoveredRuns, 1)
  })
}

test("T3 bulk revision scan detects item updates, deletions and message edits", async t => {
  const { home, collect } = fixture(t)
  const folder = join(home, ".t3", "userdata")
  mkdirSync(folder, { recursive: true })
  const file = join(folder, "statev2.sqlite")
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  const threads = "orchestration_v2_projection_threads"
  const items = "orchestration_v2_projection_turn_items"
  const msgs = "orchestration_v2_projection_messages"
  db.exec(`
    CREATE TABLE projection_projects(project_id,workspace_root,deleted_at);
    CREATE TABLE ${threads}(thread_id,project_id,updated_at,deleted_at,payload_json);
    CREATE TABLE ${msgs}(message_id,thread_id,run_id,role,created_at,updated_at,payload_json);
    CREATE TABLE ${items}(thread_id,run_id,turn_item_id,ordinal,type,status,updated_at,payload_json);
    INSERT INTO projection_projects VALUES('a','${project}',NULL);
    INSERT INTO ${threads} VALUES('t1','a','${timestamp}',NULL,'{}');
    INSERT INTO ${msgs} VALUES('m1','t1','r1','user','${timestamp}','${timestamp}','{"createdBy":"user","text":"publish note"}');
  `)
  const payload = (outcome: string) => JSON.stringify({
    toolName: "executor.execute",
    output: { structuredContent: { execution: { toolCalls: [{ name: "tools.drop.publish", outcome }], value: {} } } },
  })
  db.prepare(`INSERT INTO ${items} VALUES('t1','r1','i1',1,'dynamic_tool','completed',?,?)`).run(timestamp, payload("failure"))
  const scan = () => collect(...flags, "--workflow-source", "t3")
  assert.equal((await scan()).rows[0].failedRuns, 1)
  // Item edit (updated_at + payload outcome) triggers re-read even when thread.updated_at is unchanged.
  const later = new Date(Date.parse(timestamp) + 1000).toISOString()
  db.prepare(`UPDATE ${items} SET updated_at=?, payload_json=? WHERE turn_item_id='i1'`).run(later, payload("success"))
  assert.equal((await scan()).rows[0].failedRuns, 0)
  // Message edit triggers re-read.
  db.prepare(`UPDATE ${msgs} SET updated_at=?, payload_json=? WHERE message_id='m1'`).run(later, JSON.stringify({ createdBy: "user", text: "unrelated" }))
  assert.equal((await scan()).rows[0].intent, "unknown")
  // Item deletion retracts the tool run (prompt-only run with unknown intent stays or leaves no drop.publish row).
  db.exec(`DELETE FROM ${items} WHERE turn_item_id='i1'`)
  assert.equal((await scan()).rows.filter((r: { tool: string }) => r.tool === "publish").length, 0)
})

test("transcript pre-filtering preserves mid-file cwd switches for Claude and Codex", async t => {
  const { home, collect } = fixture(t)
  const claudeDir = join(home, ".claude", "projects")
  mkdirSync(claudeDir, { recursive: true })
  const tool = { type: "tool_use", name: "mcp__drop__publish", id: "c1", input: {} }
  const result = { type: "tool_result", tool_use_id: "c1", content: "ok" }
  writeFileSync(join(claudeDir, "switch.jsonl"), messages(
    { type: "user", uuid: "u1", sessionId: "s1", cwd: "/unrelated", message: { content: "ignore" } },
    { type: "assistant", sessionId: "s1", cwd: "/unrelated", message: { content: [tool] } },
    { type: "assistant", sessionId: "s1", message: { content: [{ type: "text", text: "noise" }] } },
    { type: "user", uuid: "u2", sessionId: "s1", cwd: project, message: { content: "publish doc" } },
    { type: "assistant", sessionId: "s1", cwd: project, message: { content: [tool] } },
    { type: "user", sessionId: "s1", cwd: project, message: { content: [result] } },
    { type: "user", uuid: "u3", sessionId: "s1", cwd: "/unrelated", message: { content: "back out" } },
    { type: "assistant", sessionId: "s1", cwd: "/unrelated", message: { content: [tool] } },
  ))
  const claudeReport = await collect(...flags, "--workflow-source", "claude")
  assert.equal(claudeReport.rows.length, 1)
  assert.equal(claudeReport.rows[0].attempts, 1)
  assert.equal(claudeReport.rows[0].intent, "publish")
})

test("a malformed transcript replacement fails closed and keeps prior snapshots intact", async t => {
  const { home, collect, mcp } = fixture(t)
  const claudeDir = join(home, ".claude", "projects")
  mkdirSync(claudeDir, { recursive: true })
  const claudeFile = join(claudeDir, "session.jsonl")
  const tool = { type: "tool_use", name: "mcp__drop__publish", id: "c1", input: {} }
  writeFileSync(claudeFile, messages(
    { type: "user", uuid: "u1", sessionId: "s1", cwd: project, message: { content: "publish doc" } },
    { type: "assistant", sessionId: "s1", cwd: project, message: { content: [tool] } },
  ))
  const first = await collect(...flags, "--workflow-source", "claude")
  assert.equal(first.rows.length, 1)
  // Replacing with corrupt non-JSON text must throw instead of retracting prior runs.
  writeFileSync(claudeFile, "not-json\n")
  await assert.rejects(collect(...flags, "--workflow-source", "claude"), /Could not parse/)
  assert.deepEqual((await mcp("get_workflows")).rows, first.rows)

  // Same for Codex: corrupt line after an unrelated session_meta must also fail closed.
  const codexDir = join(home, ".codex", "sessions")
  mkdirSync(codexDir, { recursive: true })
  const codexFile = join(codexDir, "rollout-corrupt.jsonl")
  writeFileSync(codexFile, messages(
    { type: "session_meta", payload: { id: "s2", cwd: project } },
    { type: "event_msg", payload: { type: "mcp_tool_call_end", call_id: "c2", invocation: { server: "drop", tool: "publish" }, result: { Ok: {} } } },
  ))
  const codexFirst = await collect(...flags, "--workflow-source", "codex")
  assert.equal(codexFirst.rows.length, 2)
  writeFileSync(codexFile, messages({ type: "session_meta", payload: { id: "s2", cwd: "/unrelated" } }) + "not-json\n")
  await assert.rejects(collect(...flags, "--workflow-source", "codex"), /Could not parse/)
  assert.deepEqual((await mcp("get_workflows")).rows, codexFirst.rows)
})

test("daily workflow summaries cache per day, invalidate on run mutations, and read legacy stores", async t => {
  const { home, data, collect } = fixture(t)
  const folder = join(home, ".claude", "projects")
  mkdirSync(folder, { recursive: true })
  const file = join(folder, "cached.jsonl")
  const sessionId = "cached-session"
  writeFileSync(file, messages(
    { type: "user", uuid: "u1", sessionId, cwd: project, message: { content: "publish note" } },
    { type: "assistant", sessionId, cwd: project, message: { content: [{ type: "tool_use", name: "mcp__drop__publish", id: "c1", input: {} }] } },
    { type: "user", sessionId, cwd: project, message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "ok" }] } },
  ))
  const first = await collect(...flags, "--workflow-source", "claude")
  assert.equal(first.rows.length, 1)
  assert.equal(first.rows[0].attempts, 1)

  const dbFolder = join(data, "workflows", "local")
  const dbPath = join(dbFolder, "workflows.db")
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  const day = timestamp.slice(0, 10)
  const cachedRow = db.prepare("SELECT summary FROM day_summaries WHERE day = ?").get(day) as { summary: string } | undefined
  assert.ok(cachedRow, "refresh should populate day_summaries")
  assert.equal(JSON.parse(cachedRow.summary).length, 1)

  // Reading via workflowDays and localLimitations (with server filter) uses the cache and matches uncached output.
  const cachedDays = workflowDays(dbFolder)
  const cachedLim = localLimitations({ data }, null, { days: 7, server: "drop" })

  // Direct INSERT, UPDATE, and DELETE on runs must invalidate the cached day via triggers.
  const extraRun = {
    key: "extra", day, source: "gateway", attributed: true, intent: "publish", actor: "agent",
    attempts: [{ key: "a1", server: "docs", tool: "read", status: "success", clientStatus: "success" }],
  }
  db.prepare("INSERT INTO runs VALUES ('extra', NULL, ?, ?)").run(day, JSON.stringify(extraRun))
  assert.equal(db.prepare("SELECT count(*) AS n FROM day_summaries WHERE day = ?").get(day)!.n, 0)
  assert.equal(workflowDays(dbFolder)[0].rows.length, 2)

  // Repopulate cache via refresh, then verify UPDATE and DELETE triggers invalidate it.
  await collect(...flags, "--workflow-source", "claude")
  assert.equal(db.prepare("SELECT count(*) AS n FROM day_summaries WHERE day = ?").get(day)!.n, 1)
  db.prepare("UPDATE runs SET evidence = ? WHERE id = 'extra'").run(JSON.stringify({
    ...extraRun,
    attempts: [...extraRun.attempts, { key: "a2", server: "docs", tool: "read", status: "failure", clientStatus: "failure" }],
  }))
  assert.equal(db.prepare("SELECT count(*) AS n FROM day_summaries WHERE day = ?").get(day)!.n, 0)

  await collect(...flags, "--workflow-source", "claude")
  assert.equal(db.prepare("SELECT count(*) AS n FROM day_summaries WHERE day = ?").get(day)!.n, 1)
  db.prepare("DELETE FROM runs WHERE id = 'extra'").run()
  assert.equal(db.prepare("SELECT count(*) AS n FROM day_summaries WHERE day = ?").get(day)!.n, 0)
  const afterDelete = workflowDays(dbFolder)
  assert.deepEqual(afterDelete.map((d: { day: string, rows: unknown[] }) => ({ day: d.day, rows: d.rows })),
    cachedDays.map((d: { day: string, rows: unknown[] }) => ({ day: d.day, rows: d.rows })))
  assert.deepEqual(localLimitations({ data }, null, { days: 7, server: "drop" }).rows, cachedLim.rows)
  assert.deepEqual(localLimitations({ data }, null, { days: 7, server: "drop" }).observed.rows, cachedLim.observed.rows)

  // A legacy workflows.db without day_summaries still reads cleanly and migrates on the next write.
  db.exec("DROP TRIGGER run_inserted; DROP TRIGGER run_updated; DROP TRIGGER run_deleted; DROP TRIGGER day_deleted; DROP TABLE day_summaries")
  assert.deepEqual(workflowDays(dbFolder), afterDelete)
  assert.deepEqual(localLimitations({ data }, null, { days: 7, server: "drop" }).observed.rows, cachedLim.observed.rows)
  await collect(...flags, "--workflow-source", "claude")
  assert.equal(db.prepare("SELECT count(*) AS n FROM day_summaries WHERE day = ?").get(day)!.n, 1)

  // Clearing workflows invalidates cached summaries and returns empty rows.
  const cleared = await collect("--clear-workflows")
  assert.deepEqual(cleared.rows, [])
  assert.deepEqual(workflowDays(dbFolder)[0].rows, [])
})

test("unchanged workflow grants write nothing, expansion persists and narrowing is rejected", async t => {
  const { home, data } = fixture(t)
  mkdirSync(join(home, ".claude", "projects"), { recursive: true })
  const scan = (...tools: string[]) => workflowClient({ home, data }, null, {
    "workflow-source": ["claude"], "workflow-project": [project], "workflow-tool": tools,
  }, () => {}).refresh()
  await scan("drop.publish")
  const file = join(data, "workflows", "local", "workflows.db")
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  const scope = () => JSON.parse(String(db.prepare("SELECT scope FROM grants WHERE source = 'claude'").get()!.scope))
  assert.equal(scope().length, 2)
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
  const version = db.prepare("PRAGMA data_version")
  const before = version.get()!.data_version
  await scan("drop.publish")
  assert.equal(version.get()!.data_version, before)
  assert.equal(statSync(file + "-wal").size, 0)

  await scan("drop.publish", "drop.read")
  const expanded = scope()
  assert.equal(expanded.length, 3)
  await assert.rejects(scan("drop.publish"), /previously selected/)
  assert.deepEqual(scope(), expanded)
})

test("incremental collect with zero dropped inputs skips scanning runs while file removal retracts via run_origin index", async t => {
  const { home, data, collect } = fixture(t)
  const claudeDir = join(home, ".claude", "projects")
  mkdirSync(claudeDir, { recursive: true })
  const makeSession = (sessionId: string, callId: string) => messages(
    { type: "user", uuid: `u-${sessionId}`, sessionId, cwd: project, message: { content: "publish note" } },
    { type: "assistant", sessionId, cwd: project, message: { content: [{ type: "tool_use", name: "mcp__drop__publish", id: callId, input: {} }] } },
    { type: "user", sessionId, message: { content: [{ type: "tool_result", tool_use_id: callId, content: "ok" }] } },
  )
  const fileA = join(claudeDir, "a.jsonl")
  const fileB = join(claudeDir, "b.jsonl")
  writeFileSync(fileA, makeSession("sess-a", "call-a"))
  writeFileSync(fileB, makeSession("sess-b", "call-b"))

  const codexDir = join(home, ".codex", "sessions")
  mkdirSync(codexDir, { recursive: true })
  writeFileSync(join(codexDir, "rollout-keep.jsonl"), messages(
    { type: "session_meta", payload: { id: "codex-keep", cwd: project } },
    { type: "event_msg", payload: { type: "mcp_tool_call_end", call_id: "c-keep", invocation: { server: "drop", tool: "publish" }, result: { Ok: {} } } },
  ))

  const initial = await collect(...flags, "--workflow-source", "claude", "--workflow-source", "codex")
  assert.equal(initial.rows.reduce((n: number, r: { attempts: number }) => n + r.attempts, 0), 3)

  const dbPath = join(data, "workflows", "local", "workflows.db")
  const check = new DatabaseSync(dbPath, { readOnly: true })
  const plan = check.prepare("EXPLAIN QUERY PLAN DELETE FROM runs WHERE origin IN (SELECT value FROM json_each(?))")
    .all('["origin-1"]')
    .map(row => String(row.detail))
    .join(" | ")
  check.close()
  assert.match(plan, /SEARCH runs USING COVERING INDEX run_origin/)

  // Spy on SQL executed during incremental collect with 0 dropped inputs.
  const runDeletes: string[] = []
  const origExec = DatabaseSync.prototype.exec
  const origPrepare = DatabaseSync.prototype.prepare
  t.after(() => {
    DatabaseSync.prototype.exec = origExec
    DatabaseSync.prototype.prepare = origPrepare
  })
  DatabaseSync.prototype.exec = function (sqlText: string) {
    if (sqlText.includes("DELETE FROM runs")) runDeletes.push(sqlText)
    return origExec.call(this, sqlText)
  }
  DatabaseSync.prototype.prepare = function (sqlText: string) {
    if (sqlText.includes("DELETE FROM runs") && !sqlText.includes("origin = ?") && !sqlText.includes("day < ?")) {
      runDeletes.push(sqlText)
    }
    return origPrepare.call(this, sqlText)
  }

  const unchanged = await collect(...flags, "--workflow-source", "claude")
  assert.equal(unchanged.rows.reduce((n: number, r: { attempts: number }) => n + r.attempts, 0), 3)
  assert.deepEqual(runDeletes, [], "incremental collect with 0 dropped inputs must not run orphan delete on runs")

  // Removing one Claude file retracts only its runs via json_each(dropped), keeping fileB and codex intact.
  rmSync(fileA)
  const afterRemove = await collect(...flags, "--workflow-source", "claude")
  assert.equal(afterRemove.rows.reduce((n: number, r: { attempts: number }) => n + r.attempts, 0), 2)
  assert.equal(runDeletes.length, 1)
  assert.match(runDeletes[0]!, /DELETE FROM runs WHERE origin IN \(SELECT value FROM json_each\(\?\)\)/)
  assert.ok(!runDeletes.some(s => s.includes("NOT IN (SELECT id FROM inputs)")))
})

test("pooled workflow handle skips redundant DDL, maintenance, salt and statement prepares, and --clear-workflows resets salt", async t => {
  const { data, collect } = fixture(t)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const client = workflowClient({ data }, null, { "collect-workflows": true }, () => {})
  t.after(() => client.close())

  let ddlCount = 0
  let maintainCount = 0
  let saltCount = 0
  let putPrepareCount = 0
  let touchPrepareCount = 0
  const origExec = DatabaseSync.prototype.exec
  const origPrepare = DatabaseSync.prototype.prepare
  t.after(() => {
    DatabaseSync.prototype.exec = origExec
    DatabaseSync.prototype.prepare = origPrepare
  })
  DatabaseSync.prototype.exec = function (sqlText: string) {
    if (sqlText.includes("CREATE TABLE IF NOT EXISTS meta")) ddlCount++
    if (sqlText.includes("CREATE TABLE IF NOT EXISTS store_maintenance")) maintainCount++
    return origExec.call(this, sqlText)
  }
  DatabaseSync.prototype.prepare = function (sqlText: string) {
    if (sqlText.includes("SELECT value FROM meta WHERE key = 'salt'")) saltCount++
    if (sqlText === "INSERT OR REPLACE INTO runs VALUES (?, ?, ?, ?)") putPrepareCount++
    if (sqlText === "INSERT OR REPLACE INTO days VALUES (?, ?)") touchPrepareCount++
    return origPrepare.call(this, sqlText)
  }

  for (let i = 0; i < 5; i++) {
    client.record(Date.now() + i, [{ server: "docs", tool: "read", status: "success", clientStatus: "success" }])
  }
  assert.equal(ddlCount, 1, "DDL should run once per pooled handle")
  assert.equal(maintainCount, 1, "maintain should run once per pooled handle within the hour")
  assert.equal(saltCount, 1, "salt query should run once per pooled handle")
  assert.equal(putPrepareCount, 1, "runs INSERT should be prepared once per pooled handle")
  assert.equal(touchPrepareCount, 1, "days INSERT should be prepared once per pooled handle")

  const file = join(data, "workflows", "local", "workflows.db")
  const reader = new DatabaseSync(file, { readOnly: true })
  const firstSalt = (reader.prepare("SELECT value FROM meta WHERE key = 'salt'").get() as { value: string }).value
  assert.equal(reader.prepare("SELECT count(*) AS n FROM runs").get()!.n, 5)
  reader.close()

  // Clear through a second connection while the recorder keeps its pooled handle.
  await collect("--clear-workflows")
  const afterClear = new DatabaseSync(file, { readOnly: true })
  assert.equal(afterClear.prepare("SELECT value FROM meta WHERE key = 'salt'").get(), undefined)
  assert.equal(afterClear.prepare("SELECT count(*) AS n FROM runs").get()!.n, 0)
  afterClear.close()

  client.record(Date.now(), [{ server: "docs", tool: "read", status: "success", clientStatus: "success" }])
  const afterRecord = new DatabaseSync(file, { readOnly: true })
  const nextSalt = (afterRecord.prepare("SELECT value FROM meta WHERE key = 'salt'").get() as { value: string }).value
  assert.notEqual(nextSalt, firstSalt)
  assert.equal(afterRecord.prepare("SELECT count(*) AS n FROM runs").get()!.n, 1)
  afterRecord.close()
})

test("limitation_day_summaries caches per-day counts, preserves parity across filters, invalidates on mutations, and reads legacy stores", async t => {
  const { data, collect } = fixture(t)
  const config = { workspaceId: "ws-lim", machineId: "mc-lim", token: "tok", server: "https://example.test" }
  const dbFolder = join(data, "workflows", "local")
  const dbPath = join(dbFolder, "workflows.db")
  const client = workflowClient({ data }, null, {}, () => {})
  t.after(() => client.close())

  const samples = [
    { feedback_type: "issue", tool_name: "drop.publish", summary: "private-1", details: "d1", task_completed: false },
    { feedback_type: "issue", tool_name: "drop.publish", summary: "private-2", details: "d2", task_completed: true },
    { feedback_type: "missing_capability", tool_name: "drop.publish", summary: "private-3" },
    { feedback_type: "issue", tool_name: "dropbox.publish", summary: "private-4", task_completed: false },
    { feedback_type: "praise", tool_name: "github.search", summary: "private-5", task_completed: true },
    { feedback_type: "issue", summary: "private-6", task_completed: false },
    { feedback_type: "issue", tool_name: "plaintool", summary: "private-7", task_completed: true },
  ]
  for (const report of samples) await client.saveReport(report)

  const db = new DatabaseSync(dbPath)
  let dbOpen = true
  t.after(() => { if (dbOpen) db.close() })
  const today = new Date().toISOString().slice(0, 10)
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
  const cachedRow = db.prepare("SELECT summary FROM limitation_day_summaries WHERE day = ?").get(today) as { summary: string } | undefined
  assert.ok(cachedRow, "saveLimitation should populate limitation_day_summaries")
  assert.equal(JSON.parse(cachedRow.summary).length, 6)

  // Add an older uncached day directly in SQL to verify cache miss parity and write-path population.
  db.prepare("INSERT INTO limitation_days VALUES (?, ?)").run(yesterday, Date.now() - 86_400_000)
  db.prepare("INSERT INTO limitations VALUES (?, ?)").run(yesterday, JSON.stringify({
    feedback_type: "issue", tool_name: "drop.publish", summary: "private-old", task_completed: false, at: Date.now() - 86_400_000,
  }))
  assert.equal(db.prepare("SELECT count(*) AS n FROM limitation_day_summaries WHERE day = ?").get(yesterday)!.n, 0)

  const cachedAll = localLimitations({ data }, null, { days: 7 })
  const cachedDrop = localLimitations({ data }, null, { days: 7, server: "drop" })
  const detailedAll = localLimitations({ data }, null, { days: 7, includeDetails: true })
  const detailedDrop = localLimitations({ data }, null, { days: 7, server: "drop", includeDetails: true })
  const stripExamples = (report: { rows: Record<string, unknown>[], praise: Record<string, unknown>[] }) => ({
    rows: report.rows.map(({ examples: _e, ...rest }) => rest),
    praise: report.praise.map(({ examples: _e, ...rest }) => rest),
  })
  assert.deepEqual(stripExamples(cachedAll), stripExamples(detailedAll))
  assert.deepEqual(stripExamples(cachedDrop), stripExamples(detailedDrop))
  assert.ok(cachedDrop.rows.every((row: { server: string | null }) => row.server === "drop"))
  assert.equal(detailedDrop.rows[0].examples.length, 2)

  // Sharing with --limitation-tool (allowed filter) populates missing day caches and matches uncached rows.
  const sentCached: { day: string, limitations: { rows: unknown[] } }[] = []
  const pairedClient = workflowClient(
    { data },
    config,
    { "share-limitations": true, "limitation-tool": ["drop.publish"] },
    () => {},
    async (_cfg: unknown, body: { day: string, limitations: { rows: unknown[] } }) => {
      sentCached.push(body)
      return { stored: true }
    },
  )
  t.after(() => pairedClient.close())
  for (const report of samples) await pairedClient.saveReport(report)
  const pairedFolder = join(data, "workflows", readdirSync(join(data, "workflows")).find(name => name !== "local")!)
  const pairedDbPath = join(pairedFolder, "workflows.db")
  const pairedDb = new DatabaseSync(pairedDbPath)
  t.after(() => pairedDb.close())
  await pairedClient.refresh()
  assert.equal(sentCached.length, 1)
  assert.equal(pairedDb.prepare("SELECT count(*) AS n FROM limitation_day_summaries WHERE day = ?").get(today)!.n, 1)

  // Drop summary cache and share-tracking DB to compare allowed-filtered output against uncached recomputation.
  pairedDb.exec("DELETE FROM limitation_day_summaries")
  rmSync(join(pairedFolder, "limitations-shared.db"), { force: true })
  const sentUncached: { day: string, limitations: { rows: unknown[] } }[] = []
  const uncachedClient = workflowClient(
    { data },
    config,
    { "share-limitations": true, "limitation-tool": ["drop.publish"] },
    () => {},
    async (_cfg: unknown, body: { day: string, limitations: { rows: unknown[] } }) => {
      sentUncached.push(body)
      return { stored: true }
    },
  )
  t.after(() => uncachedClient.close())
  await uncachedClient.refresh()
  assert.equal(sentUncached.length, 1)
  assert.deepEqual(sentUncached[0]!.limitations.rows, sentCached[0]!.limitations.rows)
  assert.equal(pairedDb.prepare("SELECT count(*) AS n FROM limitation_day_summaries WHERE day = ?").get(today)!.n, 1)

  // Direct SQL INSERT, UPDATE, DELETE on limitations and DELETE on limitation_days invalidate limitation_day_summaries.
  db.prepare("INSERT INTO limitations VALUES (?, ?)").run(today, JSON.stringify({
    feedback_type: "issue", tool_name: "drop.publish", summary: "direct", task_completed: false, at: Date.now(),
  }))
  assert.equal(db.prepare("SELECT count(*) AS n FROM limitation_day_summaries WHERE day = ?").get(today)!.n, 0)
  // Next saveReport rebuilds the invalidated day from raw rows + the new report.
  await client.saveReport({ feedback_type: "issue", tool_name: "drop.publish", summary: "after-direct", task_completed: true })
  assert.equal(db.prepare("SELECT count(*) AS n FROM limitation_day_summaries WHERE day = ?").get(today)!.n, 1)
  const rebuilt = localLimitations({ data }, null, { days: 7, server: "drop" })
  const rebuiltIssue = rebuilt.rows.find((r: { feedback_type: string }) => r.feedback_type === "issue")
  assert.equal(rebuiltIssue.reports, 5)
  assert.equal(rebuiltIssue.completed, 2)
  assert.equal(rebuiltIssue.blocked, 3)

  db.prepare("UPDATE limitations SET report = report WHERE day = ?").run(today)
  assert.equal(db.prepare("SELECT count(*) AS n FROM limitation_day_summaries WHERE day = ?").get(today)!.n, 0)
  await client.saveReport({ feedback_type: "issue", tool_name: "drop.publish", summary: "after-update", task_completed: false })
  assert.equal(db.prepare("SELECT count(*) AS n FROM limitation_day_summaries WHERE day = ?").get(today)!.n, 1)
  db.prepare("DELETE FROM limitations WHERE rowid = (SELECT max(rowid) FROM limitations WHERE day = ?)").run(today)
  assert.equal(db.prepare("SELECT count(*) AS n FROM limitation_day_summaries WHERE day = ?").get(today)!.n, 0)

  // Legacy DB without limitation_day_summaries reads cleanly in read-only mode and auto-migrates on next write.
  const expectedBeforeLegacy = localLimitations({ data }, null, { days: 7 })
  const expectedDropBeforeLegacy = localLimitations({ data }, null, { days: 7, server: "drop" })
  db.exec(`
    DROP TRIGGER limitation_inserted; DROP TRIGGER limitation_updated;
    DROP TRIGGER limitation_deleted; DROP TRIGGER limitation_day_deleted;
    DROP TABLE limitation_day_summaries;
  `)
  assert.deepEqual(localLimitations({ data }, null, { days: 7 }), expectedBeforeLegacy)
  assert.deepEqual(localLimitations({ data }, null, { days: 7, server: "drop" }), expectedDropBeforeLegacy)
  await client.saveReport({ feedback_type: "other", tool_name: "drop.publish", summary: "migrated" })
  assert.equal(db.prepare("SELECT count(*) AS n FROM limitation_day_summaries WHERE day = ?").get(today)!.n, 1)

  // Deleting a day from limitation_days removes its summary row via trigger.
  db.prepare("INSERT OR REPLACE INTO limitation_day_summaries VALUES (?, '[]')").run(yesterday)
  db.prepare("DELETE FROM limitation_days WHERE day = ?").run(yesterday)
  assert.equal(db.prepare("SELECT count(*) AS n FROM limitation_day_summaries WHERE day = ?").get(yesterday)!.n, 0)

  // --clear-limitations clears cached summaries and returns empty rows.
  await collect("--clear-limitations")
  assert.deepEqual(localLimitations({ data }, null, { days: 7 }).rows, [])
  assert.deepEqual(localLimitations({ data }, null, { days: 7, includeDetails: true }).rows, [])

  // forgetLimitations removes limitation_days and limitation_day_summaries cleanly.
  await client.saveReport({ feedback_type: "issue", tool_name: "drop.publish", summary: "to-forget", task_completed: false })
  assert.equal(db.prepare("SELECT count(*) AS n FROM limitation_day_summaries").get()!.n, 1)
  dbOpen = false
  db.close()
  let disconnected = false
  forgetLimitations({ data }, null, () => { disconnected = true })
  assert.equal(disconnected, true)
  const afterForget = new DatabaseSync(dbPath, { readOnly: true })
  t.after(() => afterForget.close())
  assert.equal(afterForget.prepare("SELECT count(*) AS n FROM limitation_days").get()!.n, 0)
  assert.equal(afterForget.prepare("SELECT count(*) AS n FROM limitation_day_summaries").get()!.n, 0)
})

test("incremental gateway day_summaries maintain exact parity across external mutations, duplicate keys, UTC midnight rollover, clear, and server-filtered limitations", async t => {
  const { data, collect } = fixture(t)
  const dbFolder = join(data, "workflows", "local")
  const dbPath = join(dbFolder, "workflows.db")
  const client = workflowClient({ data }, null, { "collect-workflows": true }, () => {})
  t.after(() => client.close())

  // Use UTC timestamps straddling midnight (yesterday 23:59:59 UTC and today 00:00:01 UTC).
  const todayStart = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate())
  const beforeMidnight = todayStart - 1_000
  const afterMidnight = todayStart + 1_000
  const dayBefore = new Date(beforeMidnight).toISOString().slice(0, 10)
  const dayAfter = new Date(afterMidnight).toISOString().slice(0, 10)

  const checkParity = () => {
    const cachedDays = workflowDays(dbFolder)
    const cachedWorkflows = client.report("get_workflows", { days: 7 })
    const cachedFriction = client.report("get_tool_friction", { days: 7 })
    const cachedLimAll = localLimitations({ data }, null, { days: 7 })
    const cachedLimDrop = localLimitations({ data }, null, { days: 7, server: "drop" })
    const cachedLimDocs = localLimitations({ data }, null, { days: 7, server: "docs" })

    const db = new DatabaseSync(dbPath)
    const savedSummaries = db.prepare("SELECT day, summary FROM day_summaries ORDER BY day").all()
    try {
      db.exec("DELETE FROM day_summaries")
      assert.deepEqual(workflowDays(dbFolder), cachedDays)
      assert.deepEqual(client.report("get_workflows", { days: 7 }), cachedWorkflows)
      assert.deepEqual(client.report("get_tool_friction", { days: 7 }), cachedFriction)
      assert.deepEqual(localLimitations({ data }, null, { days: 7 }), cachedLimAll)
      assert.deepEqual(localLimitations({ data }, null, { days: 7, server: "drop" }), cachedLimDrop)
      assert.deepEqual(localLimitations({ data }, null, { days: 7, server: "docs" }), cachedLimDocs)
    } finally {
      const restore = db.prepare("INSERT OR REPLACE INTO day_summaries VALUES (?, ?)")
      for (const row of savedSummaries) restore.run(String(row.day), String(row.summary))
      db.close()
    }
  }

  // Record a variety of gateway outcomes across UTC midnight rollover.
  client.record(beforeMidnight, [
    { server: "everyplace", tool: "search", status: "empty" },
    { server: "drop", tool: "publish", status: "failure", errorClass: "tool", durationMs: 42 },
    { server: "drop", tool: "publish", status: "success", durationMs: 85, delivery: "confirmed" },
  ])
  client.record(afterMidnight, [
    { server: "docs", tool: "read", status: "success", durationMs: 12 },
    { server: "dropbox", tool: "publish", status: "failure", errorClass: "transport", durationMs: 300 },
  ])
  client.record(afterMidnight + 5_000, [
    { server: "drop", tool: "publish", status: "success", durationMs: 60, delivery: "pending" },
    { server: "docs", tool: "read", status: "skipped" },
    { server: "docs", tool: "read", status: "unknown" },
  ])
  await client.saveReport({ feedback_type: "issue", tool_name: "drop.publish", summary: "slow publish", task_completed: false })
  await client.saveReport({ feedback_type: "issue", tool_name: "docs.read", summary: "truncated doc", task_completed: true })
  await client.saveReport({ feedback_type: "issue", tool_name: "dropbox.publish", summary: "prefix check", task_completed: false })

  // Both UTC days must have populated day_summaries immediately after gateway record().
  const inspect = new DatabaseSync(dbPath)
  t.after(() => inspect.close())
  assert.equal(inspect.prepare("SELECT count(*) AS n FROM day_summaries WHERE day IN (?, ?)").get(dayBefore, dayAfter)!.n, 2)
  checkParity()

  // Duplicate run.key overwrite via record() must never double-count.
  const fixedUuid = "11111111-1111-4111-8111-111111111111"
  const uuidMock = t.mock.method(crypto, "randomUUID", () => fixedUuid)
  try {
    client.record(afterMidnight + 10_000, [{ server: "docs", tool: "read", status: "success", durationMs: 10 }])
    const runsAfterFirst = client.report("get_workflows", { days: 7 }).rows.find((r: { server: string; tool: string }) => r.server === "docs" && r.tool === "read").runs
    client.record(afterMidnight + 10_000, [{ server: "docs", tool: "read", status: "failure", errorClass: "tool", durationMs: 25 }])
    const docsAfterDup = client.report("get_workflows", { days: 7 }).rows.find((r: { server: string; tool: string }) => r.server === "docs" && r.tool === "read")
    assert.equal(docsAfterDup.runs, runsAfterFirst, "duplicate run.key must overwrite, not double-count")
    assert.equal(docsAfterDup.failedRuns, 1)
  } finally {
    uuidMock.mock.restore()
  }
  checkParity()

  // External UPDATE and DELETE on runs invalidate day_summaries via SQLite triggers, and the next record() rebuilds cleanly.
  const sampleRow = inspect.prepare("SELECT rowid, id, evidence FROM runs WHERE day = ? ORDER BY rowid DESC LIMIT 1").get(dayAfter)
  assert.ok(sampleRow)
  const parsedEvidence = JSON.parse(String(sampleRow.evidence))
  parsedEvidence.attempts = [{ key: "mutated", server: "docs", tool: "read", status: "failure", errorClass: "transport", durationMs: 99 }]
  inspect.prepare("UPDATE runs SET evidence = ? WHERE rowid = ?").run(JSON.stringify(parsedEvidence), Number(sampleRow.rowid))
  assert.equal(inspect.prepare("SELECT count(*) AS n FROM day_summaries WHERE day = ?").get(dayAfter)!.n, 0)
  client.record(afterMidnight + 20_000, [{ server: "docs", tool: "read", status: "success", durationMs: 5 }])
  assert.equal(inspect.prepare("SELECT count(*) AS n FROM day_summaries WHERE day = ?").get(dayAfter)!.n, 1)
  checkParity()

  inspect.prepare("DELETE FROM runs WHERE rowid = ?").run(Number(sampleRow.rowid))
  assert.equal(inspect.prepare("SELECT count(*) AS n FROM day_summaries WHERE day = ?").get(dayAfter)!.n, 0)
  client.record(afterMidnight + 30_000, [{ server: "drop", tool: "publish", status: "success", durationMs: 15, delivery: "confirmed" }])
  assert.equal(inspect.prepare("SELECT count(*) AS n FROM day_summaries WHERE day = ?").get(dayAfter)!.n, 1)
  checkParity()

  // --clear-workflows clears day_summaries and subsequent gateway record() rebuilds cleanly from zero.
  await collect("--clear-workflows")
  assert.deepEqual(client.report("get_workflows", { days: 7 }).rows, [])
  client.record(afterMidnight + 40_000, [{ server: "drop", tool: "publish", status: "success", durationMs: 20, delivery: "confirmed" }])
  assert.equal(inspect.prepare("SELECT count(*) AS n FROM day_summaries WHERE day = ?").get(dayAfter)!.n, 1)
  const postClearRows = client.report("get_workflows", { days: 7 }).rows
  assert.equal(postClearRows.length, 1)
  assert.equal(postClearRows[0].runs, 1)
  assert.equal(postClearRows[0].confirmed, 1)
  checkParity()
})

test("a refresh reads the 7 days it reports, a server report skips days without that server, and sharing and clearing cover all 90", async t => {
  const { data } = fixture(t)
  const folder = join(data, "workflows", "local")
  const open = (values: object, config: object | null = null, send: (config: unknown, body: any) => unknown = () => {}) => workflowClient({ data }, config, values, () => {}, send)
  // The first write creates the tables.
  const recorder = open({ "collect-workflows": true })
  recorder.record(Date.now(), [{ server: "drop", tool: "publish", status: "success", clientStatus: "success" }])
  recorder.close()
  const db = new DatabaseSync(join(folder, "workflows.db"))
  t.after(() => db.close())
  const [today] = workflowDays(folder)
  const [sample] = today.rows
  const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10)
  const row = (server: string, tool = "read") => ({ ...sample, server, tool })
  const put = (ago: number, rows: object[] | string) => {
    db.prepare("INSERT OR REPLACE INTO days VALUES (?, 1)").run(day(ago))
    db.prepare("INSERT OR REPLACE INTO day_summaries VALUES (?, ?)").run(day(ago), typeof rows === "string" ? rows : JSON.stringify(rows))
  }
  for (let ago = 1; ago < 90; ago++) put(ago, [row("common"), row("Common"), row("docs", ago % 2 ? "rare" : "read"), ...(ago === 3 ? [row("rare")] : [])])
  db.prepare("DELETE FROM day_summaries WHERE day = ?").run(day(0)) // one day without a cached summary

  for (const server of ["common", "Common", "COMMON", "comm", "rare", "absent", "drop", "publish"]) {
    for (const days of [1, 7, 30]) {
      for (const name of ["get_workflows", "get_tool_friction"])
        assert.deepEqual(open({}).report(name, { server, days }), workflowReport(name, workflowDays(folder), { server, days }), `${name} ${server} ${days}`)
    }
  }
  assert.equal(open({}).report("get_workflows", { server: "absent" }).coverage.completeDays, 7)
  for (const server of ["", "two words", 'a"b', "a\\b"]) assert.throws(() => open({}).report("get_workflows", { server }), /Check the server or page/)

  // JSON escapes some names. The match uses the escaped form, so no such row is lost.
  const odd = ['a"b', "a\\b", "tab\there", "ñandú", "日本", "\u{1F600}", "\uD800", "\u2028"]
  put(2, odd.map(server => row(server)))
  for (const server of [...odd, "a", "b", "\\", '"']) {
    const all = workflowDays(folder)
    assert.deepEqual(workflowDays(folder, undefined, server), all.map((entry: any) => ({ ...entry, rows: entry.rows.filter((r: any) => r.server === server) })), JSON.stringify(server))
  }
  put(2, [row("common")])

  const expected = workflowReport("get_workflows", workflowDays(folder), {})
  assert.deepEqual(await open({}).refresh(), expected)
  const sent: string[] = []
  const share = () => open({ "share-workflows": true }, { machineId: "test" }, (_config, body) => {
    sent.push(body.day, ...(body.emptyDays ?? []))
    return { stored: true }
  })
  // A paired computer keeps its days in a folder of its own.
  const paired = workflowFolder({ data }, { machineId: "test" })
  mkdirSync(paired, { recursive: true })
  db.exec(`VACUUM INTO '${join(paired, "workflows.db")}'`)
  assert.deepEqual((await share().refresh()).rows, expected.rows)
  assert.equal(new Set(sent).size, 90)

  // A day outside the report is never parsed.
  put(20, "{broken")
  assert.deepEqual(await open({}).refresh(), expected)
  const cleared = await open({ "clear-workflows": true }).refresh()
  assert.deepEqual(cleared.rows, [])
  assert.equal(cleared.coverage.completeDays, 7)
  assert.equal(workflowDays(folder).length, 90)
  assert.ok(workflowDays(folder).every((entry: any) => !entry.rows.length))
})

for (const source of ["claude", "codex"] as const) {
  const sessionId = "private-session"
  const padding = " ".repeat(1 << 20) + "\n"
  const event = (payload: object) => ({ type: "event_msg", payload })
  const publish = (id: string) => source === "claude"
    ? { type: "assistant", sessionId, message: { content: [{ type: "tool_use", name: "mcp__drop__publish", id, input: {} }] } }
    : event({ type: "mcp_tool_call_end", call_id: id, invocation: { server: "drop", tool: "publish" }, result: { Ok: {} } })
  const enter = (cwd: string) => source === "claude"
    ? { type: "user", uuid: `turn-${cwd}`, sessionId, cwd, message: { content: "publish it" } }
    : { type: "turn_context", payload: { cwd } }
  const start = (cwd: string) => source === "claude" ? enter(cwd) : { type: "session_meta", payload: { id: sessionId, cwd } }

  const turn = (id: string, at = timestamp, session = sessionId) => source === "claude"
    ? [{ type: "user", uuid: id, timestamp: at, sessionId: session, cwd: project, message: { content: "publish it" } }]
    : [
        { ...event({ type: "task_started", turn_id: id, started_at: 1 }), timestamp: at },
        { ...event({ type: "user_message", message: "publish it" }), timestamp: at },
      ]

  /** A transcript over 1 MiB, by default outside the selected project, and a scan that reports the transcript bytes it read. */
  const unrelated = (t: TestContext, lines: object[] = [start("/private-other"), publish("first")]) => {
    // Keep incremental and full scans in the same UTC reporting window across midnight.
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(timestamp) })
    const { home, data, checkFiles } = fixture(t)
    const dir = join(home, source === "claude" ? ".claude/projects" : ".codex/sessions")
    mkdirSync(dir, { recursive: true })
    const file = join(dir, "rollout-private.jsonl")
    writeFileSync(file, messages(...lines) + padding)
    const values = { "workflow-source": [source], "workflow-project": [project], "workflow-tool": ["drop.publish"] }
    const refresh = (folder: string, extra = {}) =>
      workflowClient({ home, data: folder }, null, { ...values, ...extra }, () => {}).refresh()
    let fresh = 0
    const query = (sql: string, folder = data) => {
      const db = new DatabaseSync(join(folder, "workflows", "local", "workflows.db"))
      try {
        return db.prepare(sql).all()
      } finally {
        db.close()
      }
    }
    return {
      data, file, query, checkFiles,
      async scan(extra = {}) {
        let bytes = 0
        const readSync = fs.readSync
        const spy = t.mock.method(fs, "readSync", (...args: unknown[]) => {
          const n = Reflect.apply(readSync, fs, args)
          bytes += n
          return n
        })
        syncBuiltinESMExports()
        try {
          return { report: await refresh(data, extra), bytes }
        } finally {
          spy.mock.restore()
          syncBuiltinESMExports()
        }
      },
      /** What a store with no cursor reports, or the error it throws. */
      full: (extra = {}) => refresh(join(data, `fresh-${fresh++}`), extra),
      /** The saved runs in report order. Their hashed keys differ between stores, so each store numbers its own. */
      runs: (folder = data) => {
        const keys = new Map<string, number>()
        const number = (key: string) => keys.get(key) ?? keys.set(key, keys.size).get(key)
        return query("SELECT day, evidence FROM runs ORDER BY rowid", folder).map(row => {
          const run = JSON.parse(String(row.evidence))
          return { ...run, key: number(run.key), attempts: run.attempts.map((step: { key: string }) => ({ ...step, key: number(step.key) })) }
        })
      },
    }
  }
  const counts = ({ rows, coverage }: { rows: unknown[], coverage: object }) => ({ rows, coverage: { ...coverage, cutoff: 0 } })

  test(`${source}: a large transcript outside the selected project reads only its new lines`, async t => {
    const { file, scan, full, query, checkFiles } = unrelated(t)
    assert.ok((await scan()).bytes > 1 << 20)
    const [first] = query("SELECT * FROM unrelated")
    assert.equal(JSON.parse(String(first!.cursor)).offset, statSync(file).size)
    for (let i = 0; i < 2; i++) {
      const added = messages(publish(`more-${i}`), enter("/private-third"))
      appendFileSync(file, added)
      const { report, bytes } = await scan()
      // Two hashes of 1 KiB check the old cursor and two make the next one.
      assert.ok(bytes >= added.length && bytes <= added.length + 4096, `read ${bytes} bytes for ${added.length} new ones`)
      assert.deepEqual(report.rows, [])
      assert.deepEqual(counts(report), counts(await full()))
      const rows = query("SELECT * FROM unrelated")
      assert.equal(rows.length, 1)
      assert.equal(JSON.parse(String(rows[0]!.cursor)).offset, statSync(file).size)
    }
    checkFiles()
  })

  test(`${source}: an unrelated transcript that enters the project is read whole and then resumes as an active one`, async t => {
    const { file, scan, full, query } = unrelated(t)
    const versions = () => query("SELECT cursor FROM unrelated").map(row => JSON.parse(String(row.cursor)).v)
    // Codex opens the turn before it enters the project, so the run needs a line from before the cursor.
    if (source === "codex") appendFileSync(file, messages(event({ type: "task_started", turn_id: "private-turn", started_at: 1 })))
    await scan()
    assert.equal(query("SELECT 1 FROM unrelated").length, 1)
    appendFileSync(file, messages(enter(project), publish("selected")))
    const { report, bytes } = await scan()
    assert.ok(bytes > 1 << 20)
    assert.equal(report.rows.length, 1)
    assert.equal(report.rows[0].attempts, 1)
    assert.equal(report.coverage.unattributed, 0)
    assert.deepEqual(counts(report), counts(await full()))
    assert.deepEqual(versions(), [2])
    // It stays related after it leaves the project again.
    appendFileSync(file, messages(enter("/private-other"), publish("outside")))
    assert.deepEqual(counts((await scan()).report), counts(await full()))
    assert.deepEqual(versions(), [2])
  })

  for (const [name, tail] of Object.entries({
    "text that is not JSON": "not-json\n",
    "a line that is not a record": "[]\n",
    "an invalid timestamp": '{"timestamp":{},"type":"user"}\n',
    "a missing payload": '{"type":"turn_context"}\n',
    "an invalid turn": messages(event({ type: "task_started", turn_id: 9, started_at: 1 })),
    "an unfinished line": '{"type":"user"',
    ...(source === "claude" && { "an invalid session": messages({ type: "user", sessionId: 7 }, event({ type: "task_started" })) }),
  })) {
    for (const inside of [false, true]) {
      test(`${source}: ${name} after the cursor of ${inside ? "an active" : "an unrelated"} transcript fails like a full read and keeps the cursor`, async t => {
        const { file, scan, full, query } = unrelated(t, inside ? [start(project), ...turn("private-1"), publish("first")] : undefined)
        await scan()
        const state = () => [query("SELECT * FROM unrelated"), query("SELECT * FROM inputs"), query("SELECT rowid, * FROM runs"), query("SELECT * FROM days")]
        const before = state()
        assert.equal(before[0]!.length, 1)
        appendFileSync(file, tail)
        const message = async (run: Promise<unknown>) => run.then(() => assert.fail("expected an error"), (error: Error) => error.message)
        const expected = await message(full())
        assert.match(expected, /Could not parse a workflow source|transcript is incomplete/)
        assert.equal(await message(scan()), expected)
        assert.deepEqual(state(), before)
      })
    }
  }

  test(`${source}: a truncated or rewritten transcript ignores its cursor`, async t => {
    const { file, scan, full, query } = unrelated(t)
    await scan()
    // Longer than before and with the same first KiB, so only the hash before the cursor tells it apart.
    const head = messages(start("/private-other")) + " ".repeat(1024) + "\n"
    writeFileSync(file, head + padding)
    await scan()
    writeFileSync(file, head + messages(enter(project), publish("rewritten")) + padding.repeat(2))
    const rewritten = await scan()
    assert.ok(rewritten.bytes > 2 << 20)
    assert.equal(rewritten.report.rows[0].attempts, 1)
    assert.deepEqual(counts(rewritten.report), counts(await full()))
    writeFileSync(file, messages(start("/private-other")) + padding)
    assert.deepEqual((await scan()).report.rows, [])
    assert.equal(query("SELECT 1 FROM unrelated").length, 1)
    // Below 1 MiB there is no cursor to keep.
    writeFileSync(file, messages(start("/private-other")))
    assert.deepEqual((await scan()).report.rows, [])
    assert.deepEqual(query("SELECT * FROM unrelated"), [])
  })

  test(`${source}: selecting another project or tool reads an unrelated transcript whole again`, async t => {
    const { file, scan, full, query } = unrelated(t)
    await scan()
    const [before] = query("SELECT scope FROM unrelated")
    const tools = { "workflow-tool": ["drop.publish", "drop.read"] }
    appendFileSync(file, messages(publish("tool")))
    assert.ok((await scan(tools)).bytes > 1 << 20)
    const [after] = query("SELECT scope FROM unrelated")
    assert.notEqual(after!.scope, before!.scope)
    // The lines before the cursor belong to the project selected now.
    const wider = { ...tools, "workflow-project": [project, "/private-other"] }
    appendFileSync(file, messages(publish("project")))
    const { report } = await scan(wider)
    assert.equal(report.rows.reduce((n: number, row: { attempts: number }) => n + row.attempts, 0), 3)
    assert.deepEqual(counts(report), counts(await full(wider)))
    // The Claude turn is open since the first line, so there is nothing to skip next time.
    assert.deepEqual(query("SELECT cursor FROM unrelated").map(row => JSON.parse(String(row.cursor)).v), source === "claude" ? [] : [2])
  })

  test(`${source}: an unrelated cursor goes with its transcript, an orphaned input and --clear-workflows`, async t => {
    const { data, file, scan, query } = unrelated(t)
    await scan()
    rmSync(file)
    await scan()
    assert.deepEqual(query("SELECT * FROM inputs"), [])
    assert.deepEqual(query("SELECT * FROM unrelated"), [])

    writeFileSync(file, messages(start("/private-other")) + padding)
    await scan()
    // An older CLI drops the input and knows nothing about the cursor. The next hourly pass removes it.
    query("INSERT INTO unrelated VALUES ('orphan', 'scope', '{}')")
    await scan()
    assert.equal(query("SELECT 1 FROM unrelated").length, 2)
    query("UPDATE store_maintenance SET at = 0")
    await scan()
    assert.equal(query("SELECT 1 FROM unrelated").length, 1)
    assert.deepEqual(query("SELECT * FROM unrelated WHERE id = 'orphan'"), [])

    // An older CLI's clear leaves the cursors without an inputs table, so that pass has nothing to compare with.
    query("DROP TABLE inputs")
    query("UPDATE store_maintenance SET at = 0")
    await scan()
    assert.equal(query("SELECT 1 FROM unrelated").length, 1)

    await workflowClient({ data }, null, { "clear-workflows": true }, () => {}).refresh()
    assert.deepEqual(query("SELECT name FROM sqlite_master WHERE name IN ('unrelated', 'inputs')"), [])
    assert.ok((await scan()).bytes > 1 << 20)
    assert.equal(query("SELECT 1 FROM unrelated").length, 1)
  })

  /** A scan of an active transcript and its saved runs must match what an empty store gets from the whole file. */
  const head = source === "codex" ? [start(project)] : [] // a Claude prompt names its session and directory itself
  const active = (t: TestContext) => {
    const store = unrelated(t, [...head, ...turn("private-1"), publish("first"), ...turn("private-2"), publish("second")])
    let checks = 0
    return {
      ...store,
      cursor: () => store.query("SELECT cursor FROM unrelated").map(row => JSON.parse(String(row.cursor)))[0],
      async check() {
        const result = await store.scan()
        assert.deepEqual(counts(result.report), counts(await store.full()))
        assert.deepEqual(store.runs(), store.runs(join(store.data, `fresh-${checks++}`)))
        store.checkFiles()
        return result
      },
    }
  }

  test(`${source}: an active transcript resumes at its open turn and matches a full read`, async t => {
    const { file, check, cursor, runs } = active(t)
    assert.ok((await check()).bytes > 1 << 20)
    assert.equal(cursor().v, 2)
    appendFileSync(file, messages(...turn("private-3"), publish("third")))
    await check()
    for (const added of [
      [publish("third-again")],
      [publish("third-more"), ...turn("private-4")],
      [publish("fourth")],
      [enter("/private-other"), publish("outside")],
      [enter(project), ...turn("private-5"), ...turn("private-6"), publish("sixth")],
      [event({ type: "task_complete" })],
      [publish("unattributed")],
    ]) {
      const { offset } = cursor()
      appendFileSync(file, messages(...added))
      const { bytes } = await check()
      // Beyond the open turn it reads four hashes of 1 KiB and the line that names the session.
      assert.ok(bytes <= statSync(file).size - offset + 4096 + 512, `read ${bytes} bytes`)
      assert.equal(cursor().v, 2)
    }
    assert.ok(runs().length >= 6)
  })

  test(`${source}: a late result replaces the run of the open turn after a resume`, async t => {
    const call = source === "claude" ? publish("pending")
      : { type: "response_item", payload: { type: "function_call", call_id: "pending", namespace: "mcp__drop", name: "publish" } }
    const result = source === "claude"
      ? { type: "user", sessionId, message: { content: [{ type: "tool_result", tool_use_id: "pending", is_error: true, content: "private-error" }] } }
      : event({ type: "mcp_tool_call_end", call_id: "pending", invocation: { server: "drop", tool: "publish" }, result: { Err: "private-error" } })
    const { file, check, runs } = active(t)
    appendFileSync(file, messages(...turn("private-3"), call))
    await check()
    assert.deepEqual(runs().map(run => run.attempts[0].status).slice(2), ["unknown"])
    appendFileSync(file, messages(result))
    assert.ok((await check()).bytes < 1 << 20)
    assert.deepEqual(runs().map(run => run.attempts[0].status).slice(2), ["failure"])
  })

  test(`${source}: a run key that repeats in a file keeps no cursor`, async t => {
    const { file, check, cursor } = active(t)
    await check()
    appendFileSync(file, messages(...turn("private-1"), publish("repeated"), ...turn("private-3")))
    await check()
    assert.equal(cursor(), undefined)
    appendFileSync(file, messages(publish("more")))
    assert.ok((await check()).bytes > 1 << 20)
    assert.equal(cursor(), undefined)
  })

  test(`${source}: a run dated in the future keeps no cursor, so a later read still records it`, async t => {
    const { file, check, cursor, runs } = active(t)
    await check()
    appendFileSync(file, messages(...turn("private-future", new Date(Date.now() + 600_000).toISOString()), publish("future"), ...turn("private-next"), publish("next")))
    await check()
    assert.equal(runs().length, 3)
    assert.equal(cursor(), undefined)
    t.mock.timers.setTime(Date.now() + 400_000)
    appendFileSync(file, messages(publish("later")))
    assert.ok((await check()).bytes > 1 << 20)
    assert.equal(runs().length, 4)
    assert.equal(cursor().v, 2)
  })

  test(`${source}: two copies of a run report the copy of the transcript read last`, async t => {
    const { file, scan, query } = active(t)
    // The copies differ in a closed turn, so only the order of the kept runs decides the report.
    const copy = file.replace("private.jsonl", "private-copy.jsonl")
    writeFileSync(copy, messages(...head, ...turn("private-1"), publish("first"), publish("extra"), ...turn("private-2"), publish("second")) + padding)
    await scan()
    for (const [path, attempts] of [[file, 2], [copy, 3], [file, 2], [copy, 3]] as const) {
      const before = query("SELECT id FROM runs ORDER BY rowid").map(row => row.id)
      appendFileSync(path, " \n")
      const { report, bytes } = await scan()
      assert.ok(bytes > 1 << 20 && bytes < 2 << 20, `read ${bytes} bytes`) // one open turn, not both files
      assert.equal(report.rows.reduce((sum: number, row: { attempts: number }) => sum + row.attempts, 0), attempts)
      assert.deepEqual(query("SELECT id FROM runs ORDER BY rowid").map(row => row.id), before)
    }
  })

  test(`${source}: a truncated or rewritten active transcript is read whole`, async t => {
    const { file, check, cursor } = active(t)
    await check()
    const before = readFileSync(file, "utf8")
    writeFileSync(file, messages(...head, ...turn("private-9"), publish("rewritten")) + padding.repeat(2))
    assert.ok((await check()).bytes > 2 << 20)
    writeFileSync(file, before)
    await check()
    assert.equal(cursor().v, 2)
    writeFileSync(file, before.slice(0, before.indexOf(messages(...turn("private-2")))))
    await check()
    assert.equal(cursor(), undefined)
  })

  test(`${source}: another session inside an active transcript matches a full read`, async t => {
    const { file, check, cursor } = active(t)
    appendFileSync(file, messages(...turn("private-3")))
    await check()
    const foreign = source === "claude"
      ? { type: "user", uuid: "foreign", sessionId: "private-foreign", cwd: "/private-other", message: { content: "publish it" } }
      : { type: "session_meta", payload: { id: "private-foreign", cwd: "/private-other" } }
    for (const added of [[foreign], [publish("after")], [...turn("private-4", timestamp, "private-foreign"), publish("fourth")], [...turn("private-5"), publish("fifth")]]) {
      appendFileSync(file, messages(...added))
      assert.ok((await check()).bytes < 1 << 20)
      assert.equal(cursor().v, 2)
    }
  })

  test(`${source}: an active cursor that another CLI version left or wrote is not trusted`, async t => {
    const { file, check, cursor, query } = active(t)
    await check()
    for (const change of [
      // A CLI from before these cursors records the file again or drops its runs, and leaves the cursor.
      ["UPDATE inputs SET stamp = 'older'", "DELETE FROM runs"],
      ["DELETE FROM inputs", "DELETE FROM runs"],
      // A CLI that knows only version 1 reads the file whole and drops the cursor.
      ["DELETE FROM unrelated"],
      // An unknown version is read whole, as that CLI does with version 2.
      ["UPDATE unrelated SET cursor = json_set(cursor, '$.v', 3)"],
    ]) {
      for (const sql of change) query(sql)
      appendFileSync(file, messages(publish("more")))
      assert.ok((await check()).bytes > 1 << 20)
      assert.equal(cursor().v, 2)
    }
  })
}
