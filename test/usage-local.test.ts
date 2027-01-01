import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { activitySessions, closeUsagePool, collect, localUsage, recent, sharedSummary, summary, usageCosts } from "../cli/src/usage/index.mjs"
// @ts-expect-error plain JavaScript package
import { claudeLine, codexLine, codexOutput, label } from "../cli/src/usage/parse.mjs"
// @ts-expect-error plain JavaScript package
import { dailyCacheReady, dailyModelCostsQuery, dailySummaryQuery, dailyTokensQuery, groupedModelCostsQuery, hasher, open as openUsage, rebuildDailyCacheInTx, skillSamplesQuery, summaryQuery, tokensQuery } from "../cli/src/usage/store.mjs"
// @ts-expect-error plain JavaScript package
import { aggregateUsage } from "../cli/src/usage/model-library.mjs"
// @ts-expect-error plain JavaScript package
import { attribution } from "../cli/src/usage/attribution.mjs"
// @ts-expect-error plain JavaScript package
import { claudeMessages } from "../cli/src/usage/workflow-library.mjs"

const NOW = Date.now()
const at = (ms: number) => new Date(NOW - 60_000 + ms).toISOString()
const day = new Date(NOW - 60_000).toISOString().slice(0, 10)
const SECRETS = ["sk-ant-api03-PLANTEDsecret1234567890", "ghp_PLANTEDtoken0987654321abcdef", "hunter2-planted-password", "/home/victim/private-project", "raw-claude-session-1111", "raw-codex-session-2222"]
const jsonl = (lines: object[]) => lines.map((l) => JSON.stringify(l)).join("\n") + "\n"

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "everyplace-usage-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const data = join(home, "data")
  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  return { home, data, write }
}

test("hourly usage maintenance skips a pinned small WAL but truncates after pruning, cache repair or WAL growth", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const { data } = setup(t)
  const file = join(data, "usage", "usage.db")
  const db = openUsage(data)
  t.after(() => db.close())
  const walSize = () => statSync(file + "-wal").size
  const reopen = () => {
    db.exec("UPDATE store_maintenance SET at = 0")
    const next = openUsage(data)
    next.close()
    assert.ok(db.prepare("SELECT at FROM store_maintenance WHERE name = 'usage'").get().at > 0)
  }

  const reader = new DatabaseSync(file, { readOnly: true })
  reader.exec("BEGIN")
  reader.prepare("SELECT * FROM meta").all()
  const exec = t.mock.method(DatabaseSync.prototype, "exec")
  try {
    reopen()
    assert.ok(walSize() > 0)
    assert.ok(!exec.mock.calls.some(call => /wal_checkpoint/i.test(call.arguments[0])))
  } finally {
    exec.mock.restore()
    reader.close()
  }

  db.exec("INSERT INTO events(id, source, kind, ts) VALUES ('old', 'claude', 'tool', 0)")
  reopen()
  assert.equal(db.prepare("SELECT count(*) AS n FROM events").get().n, 0)
  assert.equal(walSize(), 0)

  db.exec("DELETE FROM meta WHERE key = 'daily_cache_ok'")
  reopen()
  assert.equal(dailyCacheReady(db), true)
  assert.equal(walSize(), 0)

  db.exec("PRAGMA wal_autocheckpoint = 0; CREATE TABLE fixture(x BLOB); INSERT INTO fixture VALUES (zeroblob(5242880))")
  assert.ok(walSize() > 4 * 1024 * 1024)
  reopen()
  assert.equal(walSize(), 0)
})

const claudeSession = [
  { type: "user", sessionId: "raw-claude-session-1111", timestamp: at(0), cwd: "/home/victim/private-project", message: { role: "user", content: "use hunter2-planted-password" } },
  { type: "assistant", sessionId: "raw-claude-session-1111", timestamp: at(1000), message: { content: [
    { type: "text", text: "sk-ant-api03-PLANTEDsecret1234567890" },
    { type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "curl -H 'Bearer ghp_PLANTEDtoken0987654321abcdef' /home/victim/private-project" } },
    { type: "tool_use", id: "toolu_skill", name: "Skill", input: { skill: "pdf-tools" } },
    { type: "tool_use", id: "toolu_mcp", name: "mcp__github__create_issue", input: { body: "hunter2-planted-password" } },
    { type: "tool_use", id: "toolu_bad", name: "ghp_PLANTEDtoken0987654321abcdef", input: {} },
  ] } },
  { type: "user", sessionId: "raw-claude-session-1111", timestamp: at(1200), message: { content: [{ type: "tool_result", tool_use_id: "toolu_skill", content: "skill body" }] } },
  { type: "user", sessionId: "raw-claude-session-1111", timestamp: at(2500), message: { content: [{ type: "tool_result", tool_use_id: "toolu_bash", content: "sk-ant-api03-PLANTEDsecret1234567890" }] } },
  { type: "user", sessionId: "raw-claude-session-1111", timestamp: at(4000), message: { content: [{ type: "tool_result", tool_use_id: "toolu_mcp", is_error: true, content: "denied" }] } },
]

const codexSession = [
  { timestamp: at(0), type: "session_meta", payload: { id: "raw-codex-session-2222", cwd: "/home/victim/private-project" } },
  { timestamp: at(1000), type: "response_item", payload: { type: "function_call", name: "shell", call_id: "call_shell", arguments: JSON.stringify({ command: ["cat", "/home/victim/.agents/skills/deploy/SKILL.md", "hunter2-planted-password"] }) } },
  { timestamp: at(3500), type: "response_item", payload: { type: "function_call_output", call_id: "call_shell", output: "Exit code: 1\nWall time: 2.5 seconds\nOutput:\nsk-ant-api03-PLANTEDsecret1234567890" } },
  { timestamp: at(4000), type: "response_item", payload: { type: "function_call", name: "linear__list_issues", call_id: "call_mcp", arguments: "{\"q\":\"hunter2-planted-password\"}" } },
  { timestamp: at(4000), type: "event_msg", payload: { type: "mcp_tool_call_begin", call_id: "call_mcp", invocation: { server: "linear", tool: "list_issues", arguments: { q: "x" } } } },
  { timestamp: at(5500), type: "event_msg", payload: { type: "mcp_tool_call_end", call_id: "call_mcp", invocation: { server: "linear", tool: "list_issues" }, duration: { secs: 1, nanos: 500_000_000 }, result: { Err: "ghp_PLANTEDtoken0987654321abcdef" } } },
]

const proxyCalls = [
  { v: 1, id: "p-1", ts: at(0), kind: "mcp", server: "drop", name: "publish", durationMs: 800, error: false, session: "proxy-s" },
  { v: 1, id: "p-2", ts: at(1000), kind: "mcp", server: "drop", name: "publish", durationMs: 1200, error: true, session: "proxy-s" },
  { v: 1, id: "p-3", ts: at(0), kind: "nope", name: "x" },
  { v: 2, id: "p-4", ts: at(0), kind: "tool", name: "x" },
]

const row = (rows: any[], kind: string, name: string, server = "") => rows.find((r) => r.kind === kind && r.name === name && r.server === server)

test("one transcript that cannot be opened leaves the rest of the report", { skip: process.getuid?.() === 0 && "root reads every file" }, async t => {
  const { home, data, write } = setup(t)
  const locked = join(home, ".claude", "projects", "work", "locked.jsonl")
  write(join(home, ".claude", "projects", "work", "session.jsonl"), jsonl(claudeSession))
  write(locked, jsonl(claudeSession))
  write(join(home, ".codex", "sessions", "rollout-one.jsonl"), jsonl(codexSession))
  const lockedFolder = join(home, ".codex", "sessions", "locked")
  write(join(lockedFolder, "rollout-hidden.jsonl"), jsonl(codexSession))
  chmodSync(locked, 0o000)
  chmodSync(lockedFolder, 0o400)
  const warned = t.mock.method(console, "error", () => {})
  // @ts-expect-error plain JavaScript package
  const { usage } = await import("../cli/src/operations-cli.mjs")
  const ctx = { app: { where: { home, data }, usage: { collectedAt: 0 } }, caller: "mcp" }
  const report = await usage.run({}, ctx)
  assert.deepEqual((await usage.run({ page: 2 }, ctx)).skipped, report.skipped)
  await collect({ home, data })
  await collect({ home, data })
  chmodSync(lockedFolder, 0o700)
  assert.deepEqual(report.skipped, { count: 2, reasons: ["EACCES"] })
  assert.deepEqual(warned.mock.calls.map(call => call.arguments[0]), ["Not counted: 2 transcripts or folders that could not be opened (EACCES)."])
  assert.deepEqual([...new Set(report.recent.map((event: { source: string }) => event.source))].sort(), ["claude", "codex"])
})

test("replays skill-sampling v2 cursors once without changing events or losing missing logs", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const { home, data, write } = setup(t)
  const cwd = join(home, "demo")
  mkdirSync(join(cwd, ".git"), { recursive: true })
  const available = join(home, ".claude", "projects", "demo.jsonl")
  const missing = join(home, ".claude", "projects", "missing.jsonl")
  write(available, jsonl([
    { type: "assistant", sessionId: "available", timestamp: at(0), cwd, message: { content: [{ type: "tool_use", id: "call", name: "Read" }] } },
    { type: "assistant", sessionId: "available", timestamp: at(1000), message: { stop_reason: "end_turn" } },
  ]))
  write(missing, jsonl([{ type: "user", sessionId: "missing", timestamp: at(2000) }]))
  await collect({ home, data, now: NOW })
  const database = join(data, "usage", "usage.db")
  const db = new DatabaseSync(database)
  const events = db.prepare("SELECT * FROM events ORDER BY id").all()
  db.exec("DROP TABLE session_state; PRAGMA user_version = 2")
  db.close()
  rmSync(missing)

  assert.equal((await collect({ home, data, now: NOW })).lines, 2)
  assert.equal((await collect({ home, data, now: NOW })).lines, 0)
  const [unavailable, restored] = activitySessions(data, NOW)
  assert.equal(unavailable.status, "idle")
  assert.equal(restored.status, "done")
  assert.equal(restored.project, "demo")
  const upgraded = new DatabaseSync(database, { readOnly: true })
  try {
    assert.deepEqual(upgraded.prepare("SELECT * FROM events ORDER BY id").all(), events)
  } finally {
    upgraded.close()
  }
})

test("a Claude turn duration completes a turn without an end_turn stop reason", async t => {
  const { home, data, write } = setup(t)
  const transcript = join(home, ".claude", "projects", "demo.jsonl")
  const sessionId = "claude-turn"
  write(transcript, jsonl([
    { type: "assistant", sessionId, timestamp: at(0), message: { content: [{ type: "tool_use", id: "call", name: "Read" }] } },
    { type: "assistant", sessionId, timestamp: at(1000), message: { stop_reason: null, content: [{ type: "text", text: "Done" }] } },
  ]))
  await collect({ home, data, now: NOW })
  assert.equal(activitySessions(data, NOW)[0].status, "running")
  appendFileSync(transcript, jsonl([{ type: "system", subtype: "turn_duration", sessionId, timestamp: at(2000), durationMs: 2000 }]))
  await collect({ home, data, now: NOW })
  assert.equal(activitySessions(data, NOW)[0].status, "done")
})

test("records Claude, Codex and proxy calls with timing, outcome and daily totals", async (t) => {
  const { home, data, write } = setup(t)
  write(join(home, ".claude", "projects", "-home-victim-private-project", "a.jsonl"), jsonl(claudeSession))
  write(join(home, ".codex", "sessions", "2026", "12", "12", "rollout-2026-12-12T10-00-00-0199aaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl"), jsonl(codexSession))
  write(join(data, "usage", "inbox", "proxy.jsonl"), jsonl(proxyCalls))
  await collect({ home, data, now: NOW })
  const rows = summary(data, { now: NOW })
  assert.ok(rows.every((r: any) => r.day === day))
  assert.deepEqual(row(rows, "session", "claude"), { day, kind: "session", name: "claude", server: "", calls: 1, errors: 0, timed: 1, durationMs: 4000 })
  assert.deepEqual(row(rows, "session", "codex"), { day, kind: "session", name: "codex", server: "", calls: 1, errors: 0, timed: 1, durationMs: 5500 })
  assert.equal(row(rows, "session", "proxy").calls, 1)
  assert.deepEqual(row(rows, "tool", "Bash"), { day, kind: "tool", name: "Bash", server: "", calls: 1, errors: 0, timed: 1, durationMs: 1500 })
  assert.deepEqual(row(rows, "skill", "pdf-tools"), { day, kind: "skill", name: "pdf-tools", server: "", calls: 1, errors: 0, timed: 1, durationMs: 200 })
  assert.deepEqual(row(rows, "mcp", "create_issue", "github"), { day, kind: "mcp", name: "create_issue", server: "github", calls: 1, errors: 1, timed: 1, durationMs: 3000 })
  assert.equal(row(rows, "tool", "other").calls, 1)
  assert.equal(row(rows, "tool", "other").timed, 0)
  assert.deepEqual(row(rows, "tool", "shell"), { day, kind: "tool", name: "shell", server: "", calls: 1, errors: 1, timed: 1, durationMs: 2500 })
  assert.deepEqual(row(rows, "skill", "deploy"), { day, kind: "skill", name: "deploy", server: "", calls: 1, errors: 0, timed: 0, durationMs: 0 })
  assert.deepEqual(row(rows, "mcp", "list_issues", "linear"), { day, kind: "mcp", name: "list_issues", server: "linear", calls: 1, errors: 1, timed: 1, durationMs: 1500 })
  assert.deepEqual(row(rows, "mcp", "publish", "drop"), { day, kind: "mcp", name: "publish", server: "drop", calls: 2, errors: 1, timed: 2, durationMs: 2000 })
  assert.equal(rows.filter((r: any) => r.kind !== "session").reduce((n: number, r: any) => n + r.calls, 0), 9)

  const events = recent(data, 3)
  assert.equal(events.length, 3)
  assert.ok(events[0].at >= events[1].at && events[1].at >= events[2].at)
  for (const e of recent(data, 100)) {
    assert.deepEqual(Object.keys(e).sort(), ["at", "durationMs", "error", "kind", "name", "server", "session", "source"])
    assert.match(e.session ?? "0".repeat(24), /^[0-9a-f]{24}$/)
  }
})

test("never stores text, arguments, outputs, paths, raw session ids or token-like names", async (t) => {
  const { home, data, write } = setup(t)
  write(join(home, ".claude", "projects", "-home-victim-private-project", "a.jsonl"), jsonl(claudeSession))
  write(join(home, ".codex", "sessions", "rollout-x-0199aaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl"), jsonl(codexSession))
  write(join(data, "usage", "inbox", "p.jsonl"), jsonl([
    ...proxyCalls,
    { v: 1, id: "p-9", ts: at(0), kind: "tool", name: "sk-ant-api03-PLANTEDsecret1234567890", session: "raw-claude-session-1111" },
    { v: 1, id: "p-10", ts: at(0), kind: "mcp", name: "search", server: "AKIAABCDEFGHIJKLMNOP" },
  ]))
  await collect({ home, data, now: NOW })
  const stored = readFileSync(join(data, "usage", "usage.db")).toString("latin1") + JSON.stringify(summary(data, { now: NOW })) + JSON.stringify(recent(data, 1000))
  for (const secret of [...SECRETS, home, "PLANTED", "toolu_", "call_shell", "victim"]) assert.ok(!stored.includes(secret), `stored ${secret}`)
  assert.doesNotMatch(stored, /AKIA/)
  assert.equal(row(summary(data, { now: NOW }), "mcp", "search", "other").calls, 1)
  for (const bad of ["sk-ant-x", "ghp_x", "a/b", "../x", "", "x".repeat(65), "abc123def456ghi789jkl0", "has space"]) assert.equal(label(bad), "other")
  for (const good of ["Bash", "create_issue", "plugin:skill", "pdf-tools", "list_issues"]) assert.equal(label(good), good)
})

test("waits for partial lines and never double counts replays, truncation or rotation", async (t) => {
  const { home, data, write } = setup(t)
  const file = join(home, ".claude", "projects", "p", "s.jsonl")
  const lines = jsonl(claudeSession)
  const cut = lines.length - 30 // inside the last line, the failed MCP result
  write(file, lines.slice(0, cut))
  await collect({ home, data, now: NOW })
  assert.equal(row(summary(data, { now: NOW }), "mcp", "create_issue", "github").errors, 0)
  appendFileSync(file, lines.slice(cut))
  await collect({ home, data, now: NOW })
  const full = summary(data, { now: NOW })
  assert.equal(row(full, "mcp", "create_issue", "github").errors, 1)
  assert.equal(row(full, "mcp", "create_issue", "github").calls, 1)

  await collect({ home, data, now: NOW })
  assert.deepEqual(summary(data, { now: NOW }), full)
  writeFileSync(file, lines.slice(0, 100))
  await collect({ home, data, now: NOW })
  writeFileSync(file, lines)
  await collect({ home, data, now: NOW })
  assert.deepEqual(summary(data, { now: NOW }), full)
  renameSync(file, file + ".old.jsonl")
  write(file, jsonl(claudeSession.slice(0, 2)))
  await collect({ home, data, now: NOW })
  assert.deepEqual(summary(data, { now: NOW }), full)
})

test("backfills old files and keeps local history after rotation while sharing only 30 UTC days", async (t) => {
  const { home, data, write } = setup(t)
  const dayMs = 86_400_000
  const old = new Date(NOW - 500 * dayMs)
  const file = join(data, "usage", "inbox", "archive.jsonl")
  write(file, jsonl([{ ...proxyCalls[0], id: "old", ts: old.toISOString() }]))
  utimesSync(file, old, old)
  write(join(data, "usage", "inbox", "current.jsonl"), jsonl([proxyCalls[1]]))
  await collect({ home, data, now: NOW })
  assert.equal(summary(data)[0].day, old.toISOString().slice(0, 10))
  assert.equal(sharedSummary(data, NOW).length, 1)
  rmSync(file)
  const later = NOW + 100 * dayMs
  await collect({ home, data, now: later })
  assert.equal(summary(data, { now: later }).length, 3)
  assert.equal(recent(data, 10).length, 3)
  assert.deepEqual(sharedSummary(data, later), [])
  assert.deepEqual(summary(join(home, "missing"), { now: NOW }), [])
})

test("upgrading a 30-day cursor replays a mixed-age file just once", async (t) => {
  const { home, data, write } = setup(t)
  const { DatabaseSync } = await import("node:sqlite")
  write(join(data, "usage", "inbox", "mixed.jsonl"), jsonl([
    { ...proxyCalls[0], id: "old", ts: NOW - 400 * 86_400_000 }, proxyCalls[1],
  ]))
  await collect({ home, data })
  const db = new DatabaseSync(join(data, "usage", "usage.db"))
  db.exec("DROP INDEX IF EXISTS events_invocation; ALTER TABLE events DROP COLUMN invocation_id; PRAGMA user_version = 0; DELETE FROM events WHERE duration_ms = 800")
  db.close()
  assert.equal((await collect({ home, data })).lines, 2)
  assert.equal((await collect({ home, data })).lines, 0)
  assert.equal(recent(data).length, 3)
})

test("failed writes leave the cursor in place and idle polls don't write", async (t) => {
  const { home, data, write } = setup(t)
  const { DatabaseSync } = await import("node:sqlite")
  const file = join(data, "usage", "inbox", "calls.jsonl")
  write(file, jsonl([proxyCalls[0]!]))
  await collect({ home, data })
  const db = new DatabaseSync(join(data, "usage", "usage.db"))
  t.after(() => db.close())
  const version = () => db.prepare("PRAGMA data_version").get()!.data_version
  const first = version()
  assert.equal((await collect({ home, data })).files, 0)
  assert.equal(version(), first)
  appendFileSync(file, jsonl([proxyCalls[1]!]))
  db.exec("CREATE TRIGGER broken BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk full'); END")
  await assert.rejects(collect({ home, data }), /disk full/)
  db.exec("DROP TRIGGER broken")
  await collect({ home, data })
  assert.equal(row(summary(data), "mcp", "publish", "drop").calls, 2)
})

test("skill sampling keeps session context across pages with tied timestamps", async t => {
  const { home, data, write } = setup(t)
  const calls = Array.from({ length: 154 }, (_, i) => {
    const base = { v: 1, ts: NOW - 1000, session: i ? `session-${i}` : undefined }
    return [
      { ...base, id: `before-${i}`, kind: "tool", name: `read-${i}` },
      { ...base, id: `skill-${i}`, kind: "skill", name: "review" },
      { ...base, id: `after-${i}`, kind: "tool", name: `edit-${i}` },
    ]
  })
  write(join(data, "usage", "inbox", "calls.jsonl"), jsonl(calls.flat()))
  const page = await localUsage({ home, data }, { sampleSkills: true, page: 2 })
  assert.equal(page.nextPage, null)
  assert.equal(page.samples.length, 2)
  assert.deepEqual([page.samples[0].previous, page.samples[0].next], ["read-3", "edit-3"])
  assert.deepEqual([page.samples[1].previous, page.samples[1].next], [null, null])
})

test("a proxy can report a native call without doubling the session or the tool", async (t) => {
  const { home, data, write } = setup(t)
  write(join(home, ".claude", "projects", "p", "s.jsonl"), jsonl(claudeSession))
  write(join(data, "usage", "inbox", "p.jsonl"), jsonl([{
    v: 1, source: "claude", session: "raw-claude-session-1111", id: "toolu_mcp", ts: at(1000),
    kind: "mcp", server: "github", name: "create_issue", durationMs: 1800, error: true,
  }]))
  await collect({ home, data })
  const rows = summary(data)
  assert.equal(row(rows, "session", "claude").calls, 1)
  assert.equal(rows.filter((r: any) => r.kind === "session").length, 1)
  assert.equal(row(rows, "mcp", "create_issue", "github").calls, 1)
  assert.equal(row(rows, "mcp", "create_issue", "github").durationMs, 1800)
})

test("Codex distinguishes shell redirection and whitespace from Windows path components", () => {
  const cmd = [
    "cat <skills/review/SKILL.md",
    "cat C:\\tools\\nskills\\extra\\SKILL.md C:\\tools\\tskills\\other\\SKILL.md C:\\tools\\rskills\\more\\SKILL.md",
    "cat skills/folder/SKILL.md\\notes",
    "cat\tskills/check/SKILL.md",
    "skills/run/SKILL.md",
  ].join("\n")
  for (const payload of [
    { type: "function_call", arguments: JSON.stringify({ cmd }) },
    { type: "custom_tool_call", input: cmd },
    { type: "local_shell_call", action: { command: ["sh", "-c", cmd] } },
  ]) {
    const skills: string[] = []
    codexLine({ type: "response_item", timestamp: at(0), payload: { ...payload, call_id: "call", name: "shell" } }, { session: "s" }, (row: { kind: string, name: string }) => {
      if (row.kind === "skill") skills.push(row.name)
    })
    assert.deepEqual(skills, ["review", "check", "run"])
  }
})

test("Codex counts each distinct skill file in a command once, even after archiving", async t => {
  const { home, data, write } = setup(t)
  const cmd = [
    "cat C:\\tools\\skills\\review\\SKILL.md",
    "skills/deploy/SKILL.md skills/deploy/SKILL.md",
    "skills/check/SKILL.md myskills/extra/SKILL.md skills/backup/SKILL.md.bak",
  ].join(" ")
  const contents = jsonl([
    codexSession[0]!,
    { timestamp: at(0), type: "response_item", payload: { type: "function_call", call_id: "call_shell", name: "shell", arguments: JSON.stringify({ cmd }) } },
    codexSession[2]!,
  ])
  for (const folder of ["sessions", "archived_sessions"]) {
    write(join(home, ".codex", folder, "rollout-skills.jsonl"), contents)
    const { samples } = await localUsage({ home, data }, { sampleSkills: true })
    assert.deepEqual(samples.map((s: any) => s.assessment), ["read-failed", "read-failed", "read-failed"])
    const skills = summary(data).filter((r: any) => r.kind === "skill")
    assert.deepEqual(skills.map((r: any) => [r.name, r.calls]), [["check", 1], ["deploy", 1], ["review", 1]])
  }
})

test("Codex item_completed corrects an earlier generic call even after archiving the rollout", async (t) => {
  const { home, data, write } = setup(t)
  const file = join(home, ".codex", "sessions", "rollout-active.jsonl")
  write(file, jsonl([
    codexSession[0]!,
    { timestamp: at(0), type: "response_item", payload: { type: "function_call", call_id: "c1", name: "search" } },
    { timestamp: at(500), type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "Wall time: 0.5 seconds" } },
  ]))
  await collect({ home, data })
  const archive = join(home, ".codex", "archived_sessions")
  mkdirSync(archive)
  const moved = join(archive, "rollout-archived.jsonl")
  renameSync(file, moved)
  appendFileSync(moved, jsonl([
    { timestamp: at(550), type: "event_msg", payload: { type: "item_completed", item: {
      type: "McpToolCall", id: "c1", server: "github", tool: "search", status: "failed",
      duration: { secs: 0, nanos: 80_000_000 }, arguments: { password: "private-sentinel" }, error: { message: "private-sentinel" },
    } } },
  ]))
  await collect({ home, data })
  assert.deepEqual(summary(data).filter((r: any) => r.kind !== "session"), [
    { day, kind: "mcp", server: "github", name: "search", calls: 1, durationMs: 80, timed: 1, errors: 1 },
  ])
  assert.ok(!readFileSync(join(data, "usage", "usage.db")).includes("private-sentinel"))
})

test("rotation with the same long header and inode still imports replaced lines", async (t) => {
  const { home, data, write } = setup(t)
  const file = join(data, "usage", "inbox", "archive.jsonl")
  const header = { v: 1, ignored: "x".repeat(1500) }
  write(file, jsonl([header, proxyCalls[0]!]))
  await collect({ home, data })
  write(file, jsonl([header, { ...proxyCalls[0], id: "replacement" }, proxyCalls[1]!]))
  await collect({ home, data })
  assert.equal(row(summary(data), "mcp", "publish", "drop").calls, 3)
})

test("project lookup memoizes git repos across thousands of paths and respects the cache bound", (t) => {
  const { home } = setup(t)
  const repo = join(home, "alpha-repo")
  const plain = join(home, "plain-folder")
  mkdirSync(join(repo, ".git"), { recursive: true })
  mkdirSync(plain, { recursive: true })
  const projectCache = new Map<string, string | null>()
  const projectOf = (cwd: string) => {
    let seen: string | null | undefined
    claudeLine({ type: "user", sessionId: "s", timestamp: at(0), cwd }, {}, (row: { project?: string | null }) => { seen = row.project }, projectCache)
    return seen
  }
  assert.equal(projectOf(repo), "alpha-repo")
  assert.equal(projectOf(plain), null)
  assert.equal(projectOf(join(home, "sk-ant-api03-secret1234567890")), null)
  // Overflow the 2,048-entry cache with distinct missing paths and ensure lookups stay accurate.
  for (let i = 0; i < 2100; i++) {
    assert.equal(projectOf(join(home, `missing-dir-${i}`)), null)
  }
  assert.equal(projectCache.size, 2048)
  assert.equal(projectOf(repo), "alpha-repo")
  assert.equal(projectOf(plain), null)
})

test("new sessions pick up Git repositories created between collections", async t => {
  const { home, data, write } = setup(t)
  const cwd = join(home, "demo")
  mkdirSync(cwd)
  for (const [i, sessionId] of ["before", "after"].entries()) {
    if (i) mkdirSync(join(cwd, ".git"))
    write(join(home, ".claude", "projects", sessionId + ".jsonl"), jsonl([
      { type: "user", sessionId, timestamp: at(i * 1000), cwd },
    ]))
    await collect({ home, data, now: NOW })
  }
  assert.equal(activitySessions(data, NOW)[0].project, "demo")
})

test("skillSamplesQuery uses partial indexes without full events scans and matches unindexed results", async t => {
  const { home, data, write } = setup(t)
  write(join(home, ".codex", "sessions", "rollout-skills.jsonl"), jsonl([
    codexSession[0]!,
    { timestamp: at(0), type: "response_item", payload: { type: "function_call", call_id: "c_before", name: "list_files", arguments: "{}" } },
    { timestamp: at(50), type: "response_item", payload: { type: "function_call_output", call_id: "c_before", output: "ok" } },
    { timestamp: at(100), type: "response_item", payload: { type: "function_call", call_id: "c_shell", name: "shell", arguments: JSON.stringify({ cmd: "cat skills/review/SKILL.md" }) } },
    { timestamp: at(150), type: "response_item", payload: { type: "function_call_output", call_id: "c_shell", output: "Exit code: 1\nOutput:\nerr" } },
    { timestamp: at(200), type: "response_item", payload: { type: "function_call", call_id: "c_after", name: "run_checks", arguments: "{}" } },
    { timestamp: at(250), type: "response_item", payload: { type: "function_call_output", call_id: "c_after", output: "ok" } },
  ]))
  await collect({ home, data, now: NOW })
  const db = openUsage(data)
  t.after(() => db.close())
  const end = NOW + 86_400_000
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${skillSamplesQuery}`).all(0, end, 51, 0)
    .map((row: any) => String(row.detail))
  assert.ok(plan.some((line: string) => line.includes("events_skill_name_ts")), `expected events_skill_name_ts in plan: ${plan.join(" | ")}`)
  assert.ok(plan.some((line: string) => line.includes("events_invocation")), `expected events_invocation in plan: ${plan.join(" | ")}`)
  assert.ok(plan.some((line: string) => line.includes("events_session_activity")), `expected events_session_activity in plan: ${plan.join(" | ")}`)
  assert.equal(plan.filter((line: string) => line.includes("USE TEMP B-TREE")).length, 1, `expected only final LIMIT sort temp B-tree: ${plan.join(" | ")}`)
  assert.ok(!plan.some((line: string) => /\bSCAN (?:events|e)\b/.test(line)), `unexpected full events scan: ${plan.join(" | ")}`)

  const indexed = db.prepare(skillSamplesQuery).all(0, end, 51, 0)
  assert.equal(indexed.length, 1)
  assert.equal(indexed[0].name, "review")
  assert.equal(indexed[0].previous, "list_files")
  assert.equal(indexed[0].next, "run_checks")
  assert.equal(indexed[0].read_error, 1)

  // Read-only queries against a legacy DB without the new partial indexes return identical rows.
  db.exec("DROP INDEX events_skill_name_ts; DROP INDEX events_invocation; DROP INDEX events_session_activity")
  assert.deepEqual(db.prepare(skillSamplesQuery).all(0, end, 51, 0), indexed)
})

test("no-op collect takes no SQLite write lock and yields during large unchanged scans", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const { home, data, write } = setup(t)
  const root = join(home, ".claude", "projects")
  const oldTime = new Date(NOW - 3 * 3_600_000)
  const dirTime = new Date(NOW - 10_000)
  for (let d = 0; d < 50; d++) {
    const dir = join(root, `proj-${d}`)
    for (let f = 0; f < 30; f++) {
      const file = join(dir, `sess-${f}.jsonl`)
      write(file, "")
      utimesSync(file, oldTime, oldTime)
    }
    utimesSync(dir, dirTime, dirTime)
  }
  utimesSync(root, dirTime, dirTime)

  const initial = await collect({ home, data, now: NOW })
  assert.equal(initial.files, 1500)

  // Hold an exclusive write lock on a separate connection; a no-op collect must succeed without blocking.
  const holder = new DatabaseSync(join(data, "usage", "usage.db"))
  try {
    holder.exec("BEGIN IMMEDIATE")
    holder.prepare("UPDATE meta SET value = value WHERE key = 'salt'").run()
    assert.deepEqual(await collect({ home, data, now: NOW }), { files: 0, lines: 0, records: 0 })
    holder.exec("ROLLBACK")
  } finally {
    holder.close()
  }

  // A large unchanged full scan must yield to the event loop at least once.
  let ticks = 0
  let active = true
  const pump = () => {
    if (!active) return
    ticks++
    setImmediate(pump)
  }
  setImmediate(pump)
  try {
    const sweep = await collect({ home, data, now: NOW + 6 * 60_000 })
    assert.deepEqual(sweep, { files: 0, lines: 0, records: 0 })
  } finally {
    active = false
  }
  assert.ok(ticks >= 1, `expected event loop to tick during 1500-file unchanged scan, got ${ticks}`)
})

test("warm collect detects added, modified, deleted files, settled edits on sweep, and external DB writes", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const { home, data, write } = setup(t)
  const projectDir = join(home, ".claude", "projects", "warm-proj")
  const settledFile = join(projectDir, "settled.jsonl")
  const recentFile = join(projectDir, "recent.jsonl")
  const addedFile = join(projectDir, "added.jsonl")
  const toolLine = (sessionId: string, id: string, name: string, offsetMs: number) => jsonl([
    { type: "assistant", sessionId, timestamp: at(offsetMs), message: { content: [{ type: "tool_use", id, name, input: {} }] } },
  ])

  write(settledFile, toolLine("s-settled", "t-1", "Read", 0))
  write(recentFile, toolLine("s-recent", "t-2", "Edit", 100))
  const threeHoursAgo = new Date(NOW - 3 * 3_600_000)
  const tenSecondsAgo = new Date(NOW - 10_000)
  utimesSync(settledFile, threeHoursAgo, threeHoursAgo)
  utimesSync(projectDir, tenSecondsAgo, tenSecondsAgo)

  const cold = await collect({ home, data, now: NOW })
  assert.equal(cold.files, 2)
  assert.equal(cold.lines, 2)
  assert.deepEqual(await collect({ home, data, now: NOW }), { files: 0, lines: 0, records: 0 })

  // Added file in a settled directory is detected immediately.
  write(addedFile, toolLine("s-added", "t-3", "Grep", 200))
  const afterAdd = await collect({ home, data, now: NOW })
  assert.equal(afterAdd.files, 1)
  assert.equal(row(summary(data, { now: NOW }), "tool", "Grep").calls, 1)

  // Appending to a recent file is detected immediately.
  appendFileSync(recentFile, toolLine("s-recent", "t-4", "Glob", 300))
  const afterModify = await collect({ home, data, now: NOW })
  assert.equal(afterModify.files, 1)
  assert.equal(row(summary(data, { now: NOW }), "tool", "Glob").calls, 1)

  // Deleting a file removes it cleanly and re-creating it is detected.
  rmSync(addedFile)
  assert.deepEqual(await collect({ home, data, now: NOW }), { files: 0, lines: 0, records: 0 })
  write(addedFile, toolLine("s-added-2", "t-5", "Write", 400))
  assert.equal((await collect({ home, data, now: NOW })).files, 1)
  assert.equal(row(summary(data, { now: NOW }), "tool", "Write").calls, 1)

  // Re-settle the directory and modify the old settled file in place; the 5-minute full sweep picks it up.
  utimesSync(projectDir, tenSecondsAgo, tenSecondsAgo)
  await collect({ home, data, now: NOW })
  appendFileSync(settledFile, toolLine("s-settled", "t-6", "Bash", 500))
  const afterSweep = await collect({ home, data, now: NOW + 5 * 60_000 + 1000 })
  assert.equal(afterSweep.files, 1)
  assert.equal(row(summary(data, { now: NOW }), "tool", "Bash").calls, 1)

  const expectedSummary = summary(data, { now: NOW })
  const dbPath = join(data, "usage", "usage.db")

  // External DB modification (closed connection) invalidates the cache and replays cleanly with exact parity.
  const extClosed = new DatabaseSync(dbPath)
  extClosed.exec("UPDATE files SET cursor = json_remove(cursor, '$.parserVersion')")
  extClosed.close()
  assert.equal((await collect({ home, data, now: NOW + 5 * 60_000 + 1000 })).files, 3)
  assert.deepEqual(summary(data, { now: NOW }), expectedSummary)

  // External DB modification (still-open connection writing to WAL) also invalidates the cache.
  const extOpen = new DatabaseSync(dbPath)
  try {
    extOpen.exec("DELETE FROM files")
    assert.equal((await collect({ home, data, now: NOW + 5 * 60_000 + 1000 })).files, 3)
    assert.deepEqual(summary(data, { now: NOW }), expectedSummary)

    // External same-length cursor update on an open WAL connection invalidates the cache.
    extOpen.exec("UPDATE files SET cursor = json_set(cursor, '$.parserVersion', 3)")
    assert.equal((await collect({ home, data, now: NOW + 5 * 60_000 + 1000 })).files, 3)
    assert.deepEqual(summary(data, { now: NOW }), expectedSummary)
  } finally {
    extOpen.close()
  }

  // External same-length cursor update on a closed connection invalidates the cache.
  const extSameLen = new DatabaseSync(dbPath)
  extSameLen.exec("UPDATE files SET cursor = json_set(cursor, '$.parserVersion', 3)")
  extSameLen.close()
  assert.equal((await collect({ home, data, now: NOW + 5 * 60_000 + 1000 })).files, 3)
  assert.deepEqual(summary(data, { now: NOW }), expectedSummary)
})

test("collect preserves in-process SQLite POSIX locks across cold and warm polls", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const { home, data, write } = setup(t)
  write(join(home, ".claude", "projects", "lock-proj", "sess.jsonl"), "")
  await collect({ home, data, now: NOW })
  const dbPath = join(data, "usage", "usage.db")

  const probeWriteLock = () => {
    const child = spawnSync(process.execPath, [
      "--input-type=module",
      "-e",
      `import { DatabaseSync } from "node:sqlite"
       const db = new DatabaseSync(process.argv[1])
       db.exec("PRAGMA busy_timeout = 0")
       try {
         db.exec("BEGIN IMMEDIATE")
         db.exec("ROLLBACK")
         process.stdout.write("ACQUIRED")
       } catch (error) {
         process.stdout.write(error?.message ?? "LOCKED")
       } finally {
         db.close()
       }`,
      dbPath,
    ], { encoding: "utf8" })
    assert.equal(child.status, 0, child.stderr)
    return child.stdout.trim()
  }

  const holder = new DatabaseSync(dbPath)
  try {
    // Commit one write first so -wal is non-empty and WAL locks live on -shm, then hold a second write transaction.
    holder.exec("BEGIN IMMEDIATE")
    holder.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('lock_probe', '1')").run()
    holder.exec("COMMIT")
    holder.exec("BEGIN IMMEDIATE")
    holder.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('lock_probe', '2')").run()

    assert.match(probeWriteLock(), /database is locked/i)
    assert.deepEqual(await collect({ home, data, now: NOW }), { files: 0, lines: 0, records: 0 })
    assert.match(probeWriteLock(), /database is locked/i)
    assert.deepEqual(await collect({ home, data, now: NOW }), { files: 0, lines: 0, records: 0 })
    assert.match(probeWriteLock(), /database is locked/i)
    holder.exec("ROLLBACK")
  } finally {
    holder.close()
  }
  assert.equal(probeWriteLock(), "ACQUIRED")
})

test("concurrent external cursor updates during a yielding collect do not poison the scan cache", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const { home, data, write } = setup(t)
  const root = join(home, ".claude", "projects")
  const oldTime = new Date(NOW - 3 * 3_600_000)
  const dirTime = new Date(NOW - 10_000)
  for (let d = 0; d < 50; d++) {
    const dir = join(root, `proj-${d}`)
    for (let f = 0; f < 30; f++) {
      const file = join(dir, `sess-${f}.jsonl`)
      write(file, "")
      utimesSync(file, oldTime, oldTime)
    }
    utimesSync(dir, dirTime, dirTime)
  }
  utimesSync(root, dirTime, dirTime)

  const initial = await collect({ home, data, now: NOW })
  assert.equal(initial.files, 1500)
  const dbPath = join(data, "usage", "usage.db")

  // Trigger an external cursor strip while a full sweep is yielded mid-scan.
  let mutated = false
  const sweepAt = NOW + 6 * 60_000
  const pending = collect({ home, data, now: sweepAt })
  setImmediate(() => {
    const ext = new DatabaseSync(dbPath)
    try {
      ext.exec("UPDATE files SET cursor = json_remove(cursor, '$.parserVersion')")
      mutated = true
    } finally {
      ext.close()
    }
  })
  await pending
  assert.equal(mutated, true)

  // The very next collect must see the invalidated cursors and re-parse all 1500 files.
  const replayed = await collect({ home, data, now: sweepAt })
  assert.equal(replayed.files, 1500)
  // Once replayed, subsequent warm polls return to no-op immediately.
  assert.deepEqual(await collect({ home, data, now: sweepAt }), { files: 0, lines: 0, records: 0 })
})

test("daily_summary and daily_tokens match raw events across ranges, mutations, legacy DBs, and midnight spans", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const { home, data, write } = setup(t)
  const DAY = 86_400_000
  const todayMid = Math.floor(NOW / DAY) * DAY
  const d0 = todayMid - 40 * DAY
  const d1 = todayMid - 10 * DAY
  const d2 = todayMid - 1 * DAY

  const claudeFile = join(home, ".claude", "projects", "p", "multi.jsonl")
  write(claudeFile, jsonl([
    { type: "user", sessionId: "s-multi", timestamp: new Date(d0 + 3_600_000).toISOString(), message: { role: "user", content: "hi" } },
    { type: "assistant", sessionId: "s-multi", timestamp: new Date(d0 + 3_601_000).toISOString(), message: {
      id: "m0", model: "claude-sonnet-4-5-20250929",
      usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 300, output_tokens: 40 },
      content: [
        { type: "tool_use", id: "t0", name: "Bash", input: {} },
        { type: "tool_use", id: "t1", name: "mcp__github__search", input: {} },
      ],
    } },
    { type: "user", sessionId: "s-multi", timestamp: new Date(d0 + 3_602_500).toISOString(), message: {
      content: [
        { type: "tool_result", tool_use_id: "t0", content: "ok" },
        { type: "tool_result", tool_use_id: "t1", is_error: true, content: "err" },
      ],
    } },
    // Midnight-spanning tool call: tool_use on d1 23:59:59, tool_result arrives later on d1+1 00:00:02.
    { type: "assistant", sessionId: "s-mid", timestamp: new Date(d1 + DAY - 1000).toISOString(), message: {
      id: "m1", model: "claude-opus-4-1",
      usage: { input_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 10, output_tokens: 15 },
      content: [{ type: "tool_use", id: "t-mid", name: "Read", input: {} }],
    } },
  ]))
  write(join(data, "usage", "inbox", "proxy.jsonl"), jsonl([
    { v: 1, id: "p-zero", ts: d2 + 1000, kind: "tool", name: "Instant", durationMs: 0, error: false },
    { v: 1, id: "p-null", ts: d2 + 2000, kind: "skill", name: "review" },
  ]))

  await collect({ home, data, now: NOW })

  const assertParity = (labelTag: string) => {
    const db = openUsage(data, { create: false })
    try {
      const rawSummary = (start: number, end: number, limit = -1, offset = 0) =>
        db.prepare(summaryQuery).all(start, end, limit, offset).map((r: any) => ({ ...r }))
      const rawTokens = (start: number, end: number) =>
        db.prepare(tokensQuery).all(start, end).map((r: any) => ({ ...r }))
      const end = todayMid + DAY

      for (const [name, opts] of [
        ["all-time", { start: 0, end }],
        ["end-infinity", { start: 0, end: Infinity }],
        ["7d", { start: end - 7 * DAY, end }],
        ["30d", { start: end - 30 * DAY, end }],
        ["90d", { start: end - 90 * DAY, end }],
        ["paginated", { start: 0, end, limit: 2, offset: 1 }],
        ["non-utc-boundary", { start: d0 + 3_601_500, end: d2 + 1500 }],
      ] as const) {
        const expected = rawSummary(opts.start, opts.end === Infinity ? Number.MAX_SAFE_INTEGER : opts.end, "limit" in opts ? opts.limit : -1, "offset" in opts ? opts.offset : 0)
        assert.deepStrictEqual(summary(data, opts), expected, `${labelTag}: summary ${name}`)
      }
      for (const days of [7, 30, 90]) {
        const start = end - days * DAY
        const expectedModels = rawTokens(start, end).map(({ calls, input, cacheRead, cacheWrite, output, ...rest }: any) => ({
          ...rest, kind: "model", server: "", calls, errors: 0, timed: 0, durationMs: 0, tokens: { input, cacheRead, cacheWrite, output },
        }))
        assert.deepStrictEqual(sharedSummary(data, NOW, days), [...rawSummary(start, end), ...expectedModels], `${labelTag}: sharedSummary ${days}d`)
      }
    } finally {
      db.close()
    }
  }

  // Verify cache is active and uses primary key index scans.
  const dbPath = join(data, "usage", "usage.db")
  const check = new DatabaseSync(dbPath, { readOnly: true })
  assert.equal(dailyCacheReady(check), true)
  const sumPlan = check.prepare(`EXPLAIN QUERY PLAN ${dailySummaryQuery}`).all("1970-01-01", "2099-01-01", -1, 0).map((r: any) => String(r.detail)).join(" | ")
  const tokPlan = check.prepare(`EXPLAIN QUERY PLAN ${dailyTokensQuery}`).all("1970-01-01", "2099-01-01").map((r: any) => String(r.detail)).join(" | ")
  assert.match(sumPlan, /SEARCH daily_summary USING PRIMARY KEY/)
  assert.match(tokPlan, /SEARCH daily_tokens USING PRIMARY KEY/)
  check.close()
  assertParity("initial")

  // Incremental 1-day dirty refresh: append midnight-spanning tool_result on d1+1 00:00:02 -> must update d1!
  appendFileSync(claudeFile, jsonl([
    { type: "user", sessionId: "s-mid", timestamp: new Date(d1 + DAY + 2000).toISOString(), message: {
      content: [{ type: "tool_result", tool_use_id: "t-mid", is_error: true, content: "late fail" }],
    } },
  ]))
  await collect({ home, data, now: NOW })
  assertParity("midnight-spanning-result")
  const midRow = summary(data, { start: d1, end: d1 + DAY }).find((r: any) => r.kind === "tool" && r.name === "Read")
  assert.equal(midRow.errors, 1)
  assert.equal(midRow.timed, 1)
  assert.equal(midRow.durationMs, 3000)

  // Out-of-order event moving from d2 to d1 refreshes BOTH d1 and d2!
  const moveFile = join(home, ".codex", "sessions", "rollout-move.jsonl")
  write(moveFile, jsonl([
    { timestamp: new Date(d2 + 5000).toISOString(), type: "session_meta", payload: { id: "move-sess" } },
    { timestamp: new Date(d2 + 6000).toISOString(), type: "event_msg", payload: { type: "item_completed", item: {
      type: "McpToolCall", id: "moved-call", server: "drop", tool: "publish", status: "completed", duration: 120,
    } } },
  ]))
  await collect({ home, data, now: NOW })
  assertParity("before-day-move")
  appendFileSync(moveFile, jsonl([
    { timestamp: new Date(d1 + 5000).toISOString(), type: "response_item", payload: { type: "function_call", call_id: "moved-call", name: "drop__publish", arguments: "{}" } },
  ]))
  await collect({ home, data, now: NOW })
  assertParity("after-day-move")

  // Legacy cache versions and external event mutations invalidate the daily cache,
  // read-only queries seamlessly fall back to raw events, and next write-open rebuilds.
  for (const [op, mutation] of [
    ["legacy-attribution", "DELETE FROM daily_summary; UPDATE meta SET value = '1' WHERE key = 'daily_cache_ok'"],
    ["insert-null-server-and-null-tokens", `
      INSERT INTO events (id, source, kind, name, server, ts, end_ts, duration_ms, error)
        VALUES ('ext-tool', 'proxy', 'tool', 'Instant', NULL, ${d2 + 3000}, ${d2 + 3500}, NULL, 1);
      INSERT INTO events (id, source, kind, name, ts, input, cache_read, cache_write, output)
        VALUES ('ext-model', 'claude', 'model', 'null-tokens-model', ${d2 + 3000}, NULL, NULL, NULL, NULL);
    `],
    ["update", `UPDATE events SET error = 0, duration_ms = 42 WHERE id = 'ext-tool'`],
    ["delete", `DELETE FROM events WHERE id = 'ext-tool'`],
  ] as const) {
    const ext = new DatabaseSync(dbPath)
    ext.exec(mutation)
    assert.equal(dailyCacheReady(ext), false, `cache must be invalid on ${op}`)
    ext.close()
    assertParity(`external-${op}-readonly-fallback`)
    // Next write-mode open rebuilds and re-enables the cache.
    openUsage(data).close()
    const verify = new DatabaseSync(dbPath, { readOnly: true })
    assert.equal(dailyCacheReady(verify), true, `open() must restore daily_cache_ok after ${op}`)
    verify.close()
    assertParity(`external-${op}-rebuilt`)
  }

  // Legacy DB without daily_summary / daily_tokens / daily_model_costs works in read-only mode and auto-migrates on write.
  const legacy = new DatabaseSync(dbPath)
  legacy.exec(`
    DROP TRIGGER events_daily_insert; DROP TRIGGER events_daily_update; DROP TRIGGER events_daily_delete;
    DROP TRIGGER model_attribution_daily_insert; DROP TRIGGER model_attribution_daily_update; DROP TRIGGER model_attribution_daily_delete;
    DROP TRIGGER session_state_daily_insert; DROP TRIGGER session_state_daily_update; DROP TRIGGER session_state_daily_delete;
    DROP TABLE daily_summary; DROP TABLE daily_tokens; DROP TABLE daily_model_costs;
    DELETE FROM meta WHERE key = 'daily_cache_ok';
  `)
  assert.equal(dailyCacheReady(legacy), false)
  legacy.close()
  assertParity("legacy-readonly")
  const skipResult = await localUsage({ home, data }, { skipCollect: true })
  assert.ok(skipResult.days.length > 0)

  await collect({ home, data, now: NOW })
  const migrated = new DatabaseSync(dbPath, { readOnly: true })
  assert.equal(dailyCacheReady(migrated), true)
  migrated.close()
  assertParity("legacy-auto-migrated")
})

test("codexOutput fast path matches full JSON.parse across normal, huge, nested, and invalid outputs", () => {
  const duration = (value: number) => (Number.isFinite(value) && value >= 0 && value < 86_400_000 ? Math.round(value) : null)
  const reference = (output: unknown) => {
    if (typeof output !== "string") return {}
    if (output.startsWith("{") && output.length < 1 << 20) {
      try {
        const meta = JSON.parse(output).metadata
        if (meta) return { error: Number.isInteger(meta.exit_code) ? meta.exit_code !== 0 : undefined, durationMs: duration(meta.duration_seconds * 1000) }
      } catch {}
    }
    const [header] = output.slice(0, 4096).split(/^(?:Final output|Output):/m, 1)
    const code = /^(?:Exit code:|Process exited with code) (-?\d+)\r?$/m.exec(header)
    const wall = /^Wall time: ([\d.]+) seconds\r?$/m.exec(header)
    return { error: code ? Number(code[1]) !== 0 : undefined, durationMs: wall ? duration(Number(wall[1]) * 1000) : null }
  }

  const big = "x".repeat(500_000)
  const cases: unknown[] = [
    null,
    undefined,
    123,
    "Exit code: 0\nWall time: 1.25 seconds\nOutput:\nok",
    "Process exited with code 2\nWall time: 0.4 seconds\nFinal output:\nboom",
    JSON.stringify({ output: big }), // 500 KB JSON without "metadata"
    JSON.stringify({ metadata: { duration_seconds: { toString: null } } }),
    JSON.stringify({ output: big, metadata: { duration_seconds: { toString: null } } }),
    JSON.stringify({ output: big, metadata: { exit_code: 0, duration_seconds: 1.234 } }),
    JSON.stringify({ output: big, metadata: { exit_code: 1, duration_seconds: 0 } }),
    JSON.stringify({ output: big, metadata: { exit_code: -1, duration_seconds: -0.5 } }),
    JSON.stringify({ output: big, metadata: { exit_code: 1.5, duration_seconds: 2.6 } }),
    JSON.stringify({ output: big, metadata: { exit_code: 0, duration_seconds: 99_999, note: "braces } { inside \"string\"" } }),
    `{"output":"${big}", "metadata" : { "exit_code" : 0 , "duration_seconds" : 0.75 } }\n`,
    JSON.stringify({ metadata: { exit_code: 1, duration_seconds: 0.3 }, output: big }), // metadata first, not trailing
    JSON.stringify({ output: big, nested: { metadata: { exit_code: 1, duration_seconds: 0.5 } } }), // nested object
    JSON.stringify({ output: `${big} "metadata":{"exit_code":1,"duration_seconds":0.5}` }), // inside JSON string
    JSON.stringify({ output: big, key: "metadata" }), // string value
    JSON.stringify({ output: big, metadata: null }),
    JSON.stringify({ output: big, metadata: false }),
    JSON.stringify({ output: big, metadata: {} }),
    "{invalid json",
    `{invalid ${"x".repeat(5000)} "metadata":{"exit_code":1}}`,
    `{"output":"${"x".repeat(5000)}","metadata":{bad}}`,
    "{" + "a".repeat(1 << 20) + "}", // >= 1 MiB skipped
  ]
  for (const input of cases) {
    assert.deepStrictEqual(codexOutput(input), reference(input), `mismatch on ${String(input).slice(0, 80)}`)
  }
})

test("collectWith batch coalescing and attribution fast-path match uncoalesced reference bit-for-bit", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const { home, data, write } = setup(t)
  const cwd = join(home, "repo")
  mkdirSync(join(cwd, ".git"), { recursive: true })

  // 1. Attribution parity: compare fast-path attribution() against calling claudeMessages.parseRecord directly.
  const attrRows = [
    { type: "user", sessionId: "s-attr", uuid: "u1", timestamp: at(0), entrypoint: "t3-code", message: { role: "user", content: "Fix the bug" } },
    { type: "user", sessionId: "s-attr", uuid: "u2", timestamp: at(100), toolUseResult: { stdout: "ok" }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
    { type: "user", sessionId: "s-attr", uuid: "u3", timestamp: at(200), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "ok" }] } },
    { type: "attachment", sessionId: "s-attr", uuid: "a1", timestamp: at(300), attachment: { type: "mcp_instructions_delta", addedNames: [] } },
    { type: "attachment", sessionId: "s-attr", uuid: "a2", timestamp: at(400), attachment: { type: "queued_command", prompt: "Follow up", source_uuid: "q1" } },
    { type: "user", sessionId: "s-attr", uuid: "u4", timestamp: at(500), isMeta: true, toolUseResult: {}, message: { role: "user", content: "<command-name>/review</command-name>" } },
    { type: "user", sessionId: "s-attr", uuid: "u5", timestamp: at(600), message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "t3", content: "ok" },
      { type: "text", text: "<task-notification><task-id>1</task-id><status>completed</status><summary>done</summary></task-notification>" },
    ] } },
  ]
  const path = join(home, ".claude", "projects", "repo", "s-attr.jsonl")
  const fakeHash = (...parts: string[]) => parts.join(":")
  const fastAttr = attribution({ home, path, codex: false, hash: fakeHash })
  const fastCtx: Record<string, unknown> = {}
  const refCtx: Record<string, unknown> = {}
  const refState = claudeMessages.initial()
  const refContext = { place: { home, cwd: home, env: {} }, source: claudeMessages.fromPath(path), lineIndex: -1 }
  for (const r of attrRows) {
    const fastRet = fastAttr(r, fastCtx)
    refContext.lineIndex++
    if ((r as any).entrypoint) refCtx.t3 = /^t3[- ]code$/i.test((r as any).entrypoint)
    refState.via = refCtx.t3 ? "t3-code" : "unknown"
    const msg = claudeMessages.parseRecord(r, refState, refContext)[0]?.message
    if (msg?.by === "wake" || ["prompt", "queued", "command", "brief"].includes(msg?.kind)) {
      refCtx.run = typeof r.uuid === "string" ? fakeHash("claude", r.sessionId, "run", r.uuid) : null
      refCtx.actor = msg.by === "wake" ? "automation" : msg.by === "user" ? "human" : "delegated"
    }
    assert.equal(fastRet, true)
    assert.deepStrictEqual(fastCtx, refCtx, `attribution mismatch at ${r.uuid}`)
  }

  // 2. Coalesced collect() parity across streaming models, Claude tool_use->tool_result,
  // Codex MCP function_call->begin->end->output, and item_completed override.
  write(join(home, ".claude", "projects", "repo", "coal.jsonl"), jsonl([
    { type: "user", sessionId: "s-coal", uuid: "u-1", timestamp: at(0), cwd, message: { role: "user", content: "run checks" } },
    { type: "assistant", sessionId: "s-coal", timestamp: at(100), message: {
      id: "msg-stream", model: "claude-sonnet-4-5-20250929",
      usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 2, cost_usd: 0.01 },
      content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: {} }],
    } },
    { type: "assistant", sessionId: "s-coal", timestamp: at(200), message: {
      id: "msg-stream", model: "claude-sonnet-4-5-20250929",
      usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 45, cost_usd: 0.03 },
      content: [{ type: "tool_use", id: "tu-2", name: "Read", input: {} }],
    } },
    { type: "user", sessionId: "s-coal", timestamp: at(400), toolUseResult: { stdout: "ok" }, message: {
      role: "user", content: [{ type: "tool_result", tool_use_id: "tu-1", content: "ok" }],
    } },
    { type: "user", sessionId: "s-coal", timestamp: at(500), message: {
      role: "user", content: [{ type: "tool_result", tool_use_id: "tu-2", is_error: true, content: "fail" }],
    } },
    { type: "assistant", sessionId: "s-coal", timestamp: at(600), message: { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } },
  ]))
  write(join(home, ".codex", "sessions", "rollout-coal.jsonl"), jsonl([
    { timestamp: at(0), type: "session_meta", payload: { id: "codex-coal", cwd } },
    { timestamp: at(50), type: "turn_context", payload: { model: "gpt-5.1-codex" } },
    { timestamp: at(100), type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 30, total_tokens: 530 }, total_token_usage: { total_tokens: 530 } } } },
    { timestamp: at(120), type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 40, total_tokens: 530 }, total_token_usage: { total_tokens: 530 } } } },
    { timestamp: at(200), type: "response_item", payload: { type: "function_call", call_id: "c-mcp", name: "linear__list_issues", arguments: "{}" } },
    { timestamp: at(210), type: "event_msg", payload: { type: "mcp_tool_call_begin", call_id: "c-mcp", invocation: { server: "linear", tool: "list_issues" } } },
    { timestamp: at(360), type: "event_msg", payload: { type: "mcp_tool_call_end", call_id: "c-mcp", invocation: { server: "linear", tool: "list_issues" }, duration: { secs: 0, nanos: 150_000_000 }, result: { Err: "boom" } } },
    { timestamp: at(370), type: "response_item", payload: { type: "function_call_output", call_id: "c-mcp", output: "ok" } },
    { timestamp: at(400), type: "response_item", payload: { type: "function_call", call_id: "c-ovr", name: "generic_call", arguments: "{}" } },
    { timestamp: at(450), type: "event_msg", payload: { type: "item_completed", item: { type: "McpToolCall", id: "c-ovr", server: "github", tool: "search", status: "completed", duration: 77 } } },
  ]))

  const stats = await collect({ home, data, now: NOW })
  // Coalescing must collapse duplicate calls, streaming tokens, and MCP lifecycle steps into fewer DB writes.
  assert.ok(stats.records < stats.lines, `expected coalescing (${stats.records} < ${stats.lines})`)

  const db = new DatabaseSync(join(data, "usage", "usage.db"), { readOnly: true })
  try {
    const events = db.prepare("SELECT source, kind, name, server, duration_ms, error, input, cache_read, cache_write, output FROM events ORDER BY source, kind, name").all()
    const bash = events.find((e: any) => e.name === "Bash")!
    assert.equal(bash.error, 0)
    const readTool = events.find((e: any) => e.name === "Read")!
    assert.equal(readTool.error, 1)
    const claudeModel = events.find((e: any) => e.source === "claude" && e.kind === "model")!
    assert.equal(claudeModel.output, 45)
    const codexModel = events.find((e: any) => e.source === "codex" && e.kind === "model")!
    assert.equal(codexModel.output, 40)
    const linearMcp = events.find((e: any) => e.server === "linear" && e.name === "list_issues")!
    assert.equal(linearMcp.kind, "mcp")
    assert.equal(linearMcp.duration_ms, 150)
    assert.equal(linearMcp.error, 1)
    const githubMcp = events.find((e: any) => e.server === "github" && e.name === "search")!
    assert.equal(githubMcp.kind, "mcp")
    assert.equal(githubMcp.duration_ms, 77)
    assert.equal(githubMcp.error, 0)
    const attr = db.prepare("SELECT actor, cost_usd FROM model_attribution WHERE cost_usd IS NOT NULL").get() as any
    assert.equal(attr.actor, "human")
    assert.equal(attr.cost_usd, 0.03)
  } finally {
    db.close()
  }

  // 3. Bit-exact SQLite table parity: replay the same raw records through uncoalesced writer(db)
  // vs coalesced collect() and assert events, model_attribution, and session_state match row-for-row.
  const { hasher: makeHasher, writer: makeWriter } = await import("../cli/src/usage/store.mjs")
  const refData = join(home, "ref-data")
  const refDb = openUsage(refData)
  t.after(() => refDb.close())
  const coalDb = new DatabaseSync(join(data, "usage", "usage.db"), { readOnly: true })
  t.after(() => coalDb.close())
  // Copy the exact salt so hashed ids match identically.
  const salt = (coalDb.prepare("SELECT value FROM meta WHERE key = 'salt'").get() as any).value
  refDb.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('salt', ?)").run(salt)
  const refHash = makeHasher(refDb)
  const refWrite = makeWriter(refDb)
  const rawFiles: Array<[string, typeof claudeLine, boolean]> = [
    [join(home, ".claude", "projects", "repo", "coal.jsonl"), claudeLine, false],
    [join(home, ".codex", "sessions", "rollout-coal.jsonl"), codexLine, true],
  ]
  const refProjectCache = new Map()
  for (const [filePath, parseFn, codex] of rawFiles) {
    const attrFn = attribution({ home, path: filePath, codex, hash: refHash })
    const ctx: Record<string, unknown> = {}
    for (const line of readFileSync(filePath, "utf8").trim().split("\n")) {
      const obj = JSON.parse(line)
      if (!attrFn(obj, ctx)) continue
      parseFn(obj, ctx, ({ key, invocationKey, session, ...rec }: any) => {
        const sid = session ? refHash(rec.source, "session", session) : null
        const id = rec.kind === "session" ? sid : refHash(rec.source, sid, "call", key)
        const invocationId = invocationKey ? refHash(rec.source, sid, "call", invocationKey) : null
        const atMs = rec.ts ?? rec.endTs
        if (rec.kind === "session" && rec.status) rec.stateAt = atMs
        refWrite({
          ...rec,
          id,
          session: sid,
          invocationId,
          name: rec.name == null ? rec.name : label(rec.name),
          server: rec.server ? label(rec.server) : rec.server,
        })
      }, refProjectCache)
    }
  }
  for (const table of ["events", "model_attribution", "session_state"] as const) {
    const actual = coalDb.prepare(`SELECT * FROM ${table} ORDER BY id`).all().map((r: any) => ({ ...r }))
    const expected = refDb.prepare(`SELECT * FROM ${table} ORDER BY id`).all().map((r: any) => ({ ...r }))
    assert.deepStrictEqual(actual, expected, `table ${table} diverged between coalesced and uncoalesced writes`)
  }
})

test("deferred daily rollup across yieldNow commits maintains mid-collect read accuracy, final parity, and detects external writes", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const { home, data, write } = setup(t)
  const DAY = 86_400_000
  const todayMid = Math.floor(NOW / DAY) * DAY
  const d0 = todayMid - 5 * DAY
  const d1 = todayMid - 3 * DAY
  const d2 = todayMid - 1 * DAY
  const dExt = todayMid - 20 * DAY

  const assertDbParity = (tag: string) => {
    const ro = openUsage(data, { create: false })
    try {
      const end = todayMid + DAY
      const expectedSummary = ro.prepare(summaryQuery).all(0, end, -1, 0).map((r: any) => ({ ...r }))
      const expectedTokens = ro.prepare(tokensQuery).all(0, end).map((r: any) => ({ ...r }))
      assert.deepStrictEqual(summary(data, { start: 0, end }), expectedSummary, `${tag}: summary`)
      const expectedModels = expectedTokens.map(({ calls, input, cacheRead, cacheWrite, output, ...rest }: any) => ({
        ...rest, kind: "model", server: "", calls, errors: 0, timed: 0, durationMs: 0, tokens: { input, cacheRead, cacheWrite, output },
      }))
      assert.deepStrictEqual(sharedSummary(data, NOW, 30), [
        ...ro.prepare(summaryQuery).all(end - 30 * DAY, end, -1, 0).map((r: any) => ({ ...r })),
        ...ro.prepare(tokensQuery).all(end - 30 * DAY, end).map(({ calls, input, cacheRead, cacheWrite, output, ...rest }: any) => ({
          ...rest, kind: "model", server: "", calls, errors: 0, timed: 0, durationMs: 0, tokens: { input, cacheRead, cacheWrite, output },
        })),
      ], `${tag}: sharedSummary`)
      assert.ok(expectedModels.length > 0, `${tag}: expected model rows`)
    } finally {
      ro.close()
    }
  }

  // 1. Exact multiple of 100 files (200 files): triggers intermediate yieldNow() commits at 100 and 200,
  // leaving final commit(true) with !inTransaction && dailyCachePending === true.
  for (let i = 0; i < 200; i++) {
    const dayBase = i % 3 === 0 ? d0 : i % 3 === 1 ? d1 : d2
    const ts = new Date(dayBase + (i + 1) * 1000).toISOString()
    write(join(home, ".claude", "projects", "batch", `s-${String(i).padStart(3, "0")}.jsonl`), jsonl([
      {
        type: "assistant",
        sessionId: `sess-${i}`,
        timestamp: ts,
        message: {
          id: `msg-${i}`,
          model: "claude-sonnet-4-5-20250929",
          usage: { input_tokens: 10 + i, cache_creation_input_tokens: 2, cache_read_input_tokens: 5, output_tokens: 7 },
          content: [{ type: "tool_use", id: `tu-${i}`, name: i % 2 === 0 ? "Read" : "Bash", input: {} }],
        },
      },
      {
        type: "user",
        sessionId: `sess-${i}`,
        timestamp: new Date(dayBase + (i + 1) * 1000 + 250).toISOString(),
        message: { content: [{ type: "tool_result", tool_use_id: `tu-${i}`, is_error: i % 10 === 0, content: "ok" }] },
      },
    ]))
  }

  // Also include a concurrent read-only check during yield ticks mid-collect.
  const dbPath = join(data, "usage", "usage.db")
  let sawYieldUncachedRead = false
  let midReadError: unknown = null
  let collecting = true
  const probeMidCollect = () => {
    if (!collecting) return
    try {
      const ro = openUsage(data, { create: false })
      if (ro) {
        try {
          if (!dailyCacheReady(ro)) {
            sawYieldUncachedRead = true
            const end = todayMid + DAY
            const raw = ro.prepare(summaryQuery).all(0, end, -1, 0).map((r: any) => ({ ...r }))
            assert.deepStrictEqual(summary(data, { start: 0, end }), raw)
          }
        } finally {
          ro.close()
        }
      }
    } catch (err) {
      midReadError = err
    }
    setImmediate(probeMidCollect)
  }
  setImmediate(probeMidCollect)

  const stats1 = await collect({ home, data, now: NOW })
  collecting = false
  if (midReadError) throw midReadError
  assert.equal(stats1.files, 200)
  assert.equal(sawYieldUncachedRead, true, "expected at least one yielded intermediate commit with daily_cache_ok cleared")

  const ro1 = new DatabaseSync(dbPath, { readOnly: true })
  assert.equal(dailyCacheReady(ro1), true, "final commit must restore daily_cache_ok even after trailing yield")
  ro1.close()
  assertDbParity("200-file-cold")

  // 2. External concurrent INSERT into events on an unrelated day between intermediate yield commits:
  // collect must detect PRAGMA data_version shift and rebuild daily_summary/daily_tokens cleanly.
  for (let i = 200; i < 450; i++) {
    const dayBase = i % 2 === 0 ? d1 : d2
    const ts = new Date(dayBase + (i + 1) * 1000).toISOString()
    write(join(home, ".claude", "projects", "batch2", `s-${String(i).padStart(3, "0")}.jsonl`), jsonl([
      {
        type: "assistant",
        sessionId: `sess-${i}`,
        timestamp: ts,
        message: {
          id: `msg-${i}`,
          model: "claude-opus-4-1",
          usage: { input_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 3, output_tokens: 9 },
          content: [{ type: "tool_use", id: `tu-${i}`, name: "Edit", input: {} }],
        },
      },
    ]))
  }

  let injectedExternal = false
  let injectError: unknown = null
  let collecting2 = true
  const injectBetweenYields = () => {
    if (!collecting2 || injectedExternal) return
    try {
      const check = new DatabaseSync(dbPath, { readOnly: true })
      const uncached = !dailyCacheReady(check)
      check.close()
      if (uncached) {
        const ext = new DatabaseSync(dbPath)
        try {
          ext.exec(`
            PRAGMA busy_timeout = 5000;
            INSERT INTO events (id, source, kind, name, server, ts, end_ts, duration_ms, error)
              VALUES ('ext-yield-tool', 'proxy', 'tool', 'ExternalProbe', '', ${dExt + 5000}, ${dExt + 5400}, 400, 1);
            INSERT INTO events (id, source, kind, name, ts, input, cache_read, cache_write, output)
              VALUES ('ext-yield-model', 'claude', 'model', 'ext-model', ${dExt + 6000}, 111, 222, 333, 444);
          `)
          injectedExternal = true
        } finally {
          ext.close()
        }
        return
      }
    } catch (err) {
      injectError = err
      return
    }
    setImmediate(injectBetweenYields)
  }
  setImmediate(injectBetweenYields)

  const stats2 = await collect({ home, data, now: NOW })
  collecting2 = false
  if (injectError) throw injectError
  assert.equal(stats2.files, 250)
  assert.equal(injectedExternal, true, "expected external INSERT to land between yield commits")

  const ro2 = new DatabaseSync(dbPath, { readOnly: true })
  assert.equal(dailyCacheReady(ro2), true)
  const extSummaryRow = ro2.prepare("SELECT calls, errors, duration_ms FROM daily_summary WHERE name = 'ExternalProbe'").get()
  const extTokenRow = ro2.prepare("SELECT calls, input, output FROM daily_tokens WHERE name = 'ext-model'").get()
  ro2.close()
  assert.deepStrictEqual({ ...extSummaryRow }, { calls: 1, errors: 1, duration_ms: 400 })
  assert.deepStrictEqual({ ...extTokenRow }, { calls: 1, input: 111, output: 444 })
  assertDbParity("external-insert-between-yields")
})

test("collect pools usage.db across incremental appends, detects external process writes and file replacement, and exits without hanging", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const { home, data, write } = setup(t)
  t.after(() => closeUsagePool())

  const file = join(home, ".claude", "projects", "pool-proj", "sess.jsonl")
  const toolLine = (id: string, name: string, offsetMs: number) => jsonl([
    { type: "assistant", sessionId: "s-pool", timestamp: at(offsetMs), message: { content: [{ type: "tool_use", id, name, input: {} }] } },
  ])
  write(file, toolLine("t-1", "Read", 0))
  assert.equal((await collect({ home, data, now: NOW })).files, 1)

  // Consecutive 1-line appends reuse the pooled handle with zero DDL, zero reopen, and zero forced wal_checkpoint(TRUNCATE).
  let ddlCount = 0
  let checkpointCount = 0
  let walModeCount = 0
  const origExec = DatabaseSync.prototype.exec
  const origPrepare = DatabaseSync.prototype.prepare
  t.after(() => {
    DatabaseSync.prototype.exec = origExec
    DatabaseSync.prototype.prepare = origPrepare
  })
  DatabaseSync.prototype.exec = function (sqlText: string) {
    if (sqlText.includes("CREATE TABLE IF NOT EXISTS")) ddlCount++
    if (/wal_checkpoint/i.test(sqlText)) checkpointCount++
    if (/journal_mode\s*=\s*WAL/i.test(sqlText)) walModeCount++
    return origExec.call(this, sqlText)
  }
  DatabaseSync.prototype.prepare = function (sqlText: string) {
    if (/wal_checkpoint/i.test(sqlText)) checkpointCount++
    return origPrepare.call(this, sqlText)
  }

  appendFileSync(file, toolLine("t-2", "Edit", 100))
  assert.equal((await collect({ home, data, now: NOW })).lines, 1)
  appendFileSync(file, toolLine("t-3", "Bash", 200))
  assert.equal((await collect({ home, data, now: NOW })).lines, 1)

  DatabaseSync.prototype.exec = origExec
  DatabaseSync.prototype.prepare = origPrepare

  assert.equal(ddlCount, 0, "pooled incremental appends should not re-run DDL")
  assert.equal(checkpointCount, 0, "pooled incremental appends should not force wal_checkpoint")
  assert.equal(walModeCount, 0, "pooled incremental appends should not reopen usage.db")
  assert.equal(row(summary(data, { now: NOW }), "tool", "Read").calls, 1)
  assert.equal(row(summary(data, { now: NOW }), "tool", "Edit").calls, 1)
  assert.equal(row(summary(data, { now: NOW }), "tool", "Bash").calls, 1)

  // External process write bumps PRAGMA data_version on the pooled handle and invalidates scanCache.
  const dbPath = join(data, "usage", "usage.db")
  const extWrite = spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    `import { DatabaseSync } from "node:sqlite"
     const db = new DatabaseSync(process.argv[1])
     db.exec("PRAGMA busy_timeout = 5000; UPDATE files SET cursor = json_remove(cursor, '$.parserVersion')")
     db.close()`,
    dbPath,
  ], { encoding: "utf8" })
  assert.equal(extWrite.status, 0, extWrite.stderr)
  const afterExt = await collect({ home, data, now: NOW })
  assert.equal(afterExt.files, 1)
  assert.equal(afterExt.lines, 3)
  assert.deepEqual(await collect({ home, data, now: NOW }), { files: 0, lines: 0, records: 0 })

  // Unlinking and replacing usage.db changes (dev, ino), forcing the pool to close the stale handle and reopen cleanly.
  const replacementPath = join(data, "usage", "replacement.db")
  const freshDb = new DatabaseSync(replacementPath)
  freshDb.close()
  rmSync(`${dbPath}-wal`, { force: true })
  rmSync(`${dbPath}-shm`, { force: true })
  renameSync(replacementPath, dbPath)
  const afterReplace = await collect({ home, data, now: NOW })
  assert.equal(afterReplace.files, 1)
  assert.equal(afterReplace.lines, 3)
  assert.equal(row(summary(data, { now: NOW }), "tool", "Bash").calls, 1)

  // Unlinking usage.db completely also reopens cleanly.
  rmSync(dbPath, { force: true })
  rmSync(`${dbPath}-wal`, { force: true })
  rmSync(`${dbPath}-shm`, { force: true })
  const afterUnlink = await collect({ home, data, now: NOW })
  assert.equal(afterUnlink.files, 1)
  assert.equal(afterUnlink.lines, 3)

  // A child process that runs collect() exits promptly without waiting for IDLE_CLOSE_MS (unref() timer).
  const modUrl = new URL("../cli/src/usage/index.mjs", import.meta.url).href
  const startedAt = Date.now()
  const child = spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    `import { collect } from ${JSON.stringify(modUrl)}
     await collect({ home: process.argv[1], data: process.argv[2] })`,
    home,
    data,
  ], { encoding: "utf8", timeout: 5000 })
  const elapsedMs = Date.now() - startedAt
  assert.equal(child.status, 0, child.stderr)
  assert.ok(elapsedMs < 2000, `expected process with pooled usage.db handle to exit promptly (<2000ms), took ${elapsedMs}ms`)
})

test("watch ticks reuse cursor stamps until the full sweep", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  closeUsagePool()
  t.after(() => closeUsagePool())
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { home, data, write } = setup(t)
  write(join(home, ".claude", "projects", "watch", "session.jsonl"), "")
  const prepare = t.mock.method(DatabaseSync.prototype, "prepare")
  const loads = () => prepare.mock.calls.filter(call => call.arguments[0] === "SELECT id, cursor FROM files").length
  await collect({ home, data, now: NOW })
  assert.equal(loads(), 1)
  t.mock.timers.tick(30_000)
  await collect({ home, data, now: NOW + 30_000 })
  assert.equal(loads(), 1)
  await collect({ home, data, now: NOW + 300_000 })
  assert.equal(loads(), 2)
})

test("concurrent collectors beyond pool capacity keep active handles open", async t => {
  t.after(() => closeUsagePool())
  const scans = Array.from({ length: 5 }, () => {
    const { home, data, write } = setup(t)
    write(join(home, ".claude", "projects", "parallel", "session.jsonl"), "")
    return collect({ home, data, now: NOW })
  })
  for (const result of await Promise.all(scans)) assert.equal(result.files, 1)
})

test("usageCosts matches raw events across all groupBy modes, mutations, triggers, expiry, and legacy DBs", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const { home, data, write } = setup(t)
  t.after(() => closeUsagePool())
  const DAY = 86_400_000
  const todayMid = Math.floor(NOW / DAY) * DAY
  const d0 = todayMid - 10 * DAY
  const d1 = todayMid - 3 * DAY
  const d2 = todayMid - 1 * DAY
  const dayStr = (ms: number) => new Date(ms).toISOString().slice(0, 10)

  const repoA = join(home, "alpha")
  const repoB = join(home, "beta")
  const noGit = join(home, "scratch")
  mkdirSync(join(repoA, ".git"), { recursive: true })
  mkdirSync(join(repoB, ".git"), { recursive: true })
  mkdirSync(noGit, { recursive: true })

  // Session 1: repoA, human + automation + delegated, unmeasured initially.
  write(join(home, ".claude", "projects", "a.jsonl"), jsonl([
    { type: "user", sessionId: "s-alpha", uuid: "u-a1", cwd: repoA, timestamp: new Date(d0 + 1000).toISOString(), message: { role: "user", content: "hi" } },
    { type: "assistant", sessionId: "s-alpha", cwd: repoA, timestamp: new Date(d0 + 2000).toISOString(), message: {
      id: "m-a1", model: "claude-sonnet-4-5-20250929",
      usage: { input_tokens: 1000, cache_read_input_tokens: 3000, cache_creation_input_tokens: 200, output_tokens: 100 },
    } },
    { type: "user", sessionId: "s-alpha", uuid: "u-a2", cwd: repoA, timestamp: new Date(d1 + 1000).toISOString(), message: { role: "user", content: "[T3 Code: scheduled task daily]" } },
    { type: "assistant", sessionId: "s-alpha", cwd: repoA, timestamp: new Date(d1 + 2000).toISOString(), message: {
      id: "m-a2", model: "claude-opus-4-5",
      usage: { input_tokens: 500, cache_read_input_tokens: 1500, cache_creation_input_tokens: 100, output_tokens: 50 },
    } },
    { type: "assistant", sessionId: "s-alpha", cwd: repoA, isSidechain: true, timestamp: new Date(d1 + 3000).toISOString(), message: {
      id: "m-a3", model: "future-unpriced-model",
      usage: { input_tokens: 400, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 100 },
    } },
  ]))
  // Session 2: repoB, Codex model calls (no measured cost_usd).
  write(join(home, ".codex", "sessions", "rollout-beta.jsonl"), jsonl([
    { type: "session_meta", timestamp: new Date(d1 + 5000).toISOString(), payload: { id: "s-beta", cwd: repoB, originator: "t3-code" } },
    { type: "event_msg", timestamp: new Date(d1 + 5100).toISOString(), payload: { type: "task_started", turn_id: "turn-b1" } },
    { type: "response_item", timestamp: new Date(d1 + 5200).toISOString(), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "build it" }] } },
    { type: "turn_context", timestamp: new Date(d1 + 5300).toISOString(), payload: { model: "gpt-5.5" } },
    { type: "event_msg", timestamp: new Date(d1 + 5400).toISOString(), payload: { type: "token_count", info: {
      last_token_usage: { input_tokens: 800, cached_input_tokens: 600, output_tokens: 80 }, total_token_usage: { total_tokens: 880 },
    } } },
  ]))
  // Session 3: no git repo (null project) and no prompt (null actor / null run).
  write(join(home, ".claude", "projects", "orphan.jsonl"), jsonl([
    { type: "assistant", sessionId: "s-orphan", cwd: noGit, timestamp: new Date(d2 + 1000).toISOString(), message: {
      id: "m-o1", model: "claude-sonnet-4-5",
      usage: { input_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 25 },
    } },
  ]))

  // Set up T3 PR links (s-alpha -> PR #7 unambiguous, s-beta -> ambiguous #8+#9, s-orphan -> unlinked).
  const t3Dir = join(home, ".t3", "userdata")
  mkdirSync(t3Dir, { recursive: true })
  const t3Db = new DatabaseSync(join(t3Dir, "statev2.sqlite"))
  t.after(() => t3Db.close())
  t3Db.exec(`
    CREATE TABLE orchestration_v2_projection_threads(thread_id, payload_json, deleted_at);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id, provider, payload_json);
    INSERT INTO orchestration_v2_projection_provider_threads VALUES
      ('t1', 'claudeAgent', '{"nativeThreadRef":{"nativeId":"s-alpha"}}'),
      ('t2', 'codex', '{"nativeThreadRef":{"nativeId":"s-beta"}}');
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('t1', '{"pullRequests":[{"host":"github.com","repository":"org/alpha","number":7}]}', null),
      ('t2', '{"pullRequests":[{"host":"github.com","repository":"org/beta","number":8},{"host":"github.com","repository":"org/beta","number":9}]}', null);
  `)

  const where = { home, data, now: NOW }
  await collect(where)
  const dbPath = join(data, "usage", "usage.db")

  // Reference raw-events computation matching the original ungrouped implementation.
  const rawUsageCosts = (groupBy: string, start: number, end: number) => {
    const ro = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const h = hasher(ro)
      const links = groupBy === "pr" ? new Map<string, string | null>([
        [h("claude", "session", "s-alpha"), h("pr", "github.com", "org/alpha", 7)],
      ]) : null
      const dim = new Map([
        ["actor", "a.actor"], ["run", "a.run"], ["project", "s.project"], ["session", "e.session"], ["pr", "e.session"],
      ]).get(groupBy)
      const stmt = ro.prepare(`
        SELECT e.source, e.name AS model, a.cost_usd AS costUsd, ${dim ? `${dim},` : ""}
          e.input, e.cache_read AS cacheRead, e.cache_write AS cacheWrite, e.output
        FROM events e LEFT JOIN model_attribution a ON a.id = e.id LEFT JOIN session_state s ON s.id = e.session
        WHERE e.kind = 'model' AND e.ts >= ? AND e.ts < ?`)
      function* recs() {
        for (const r of stmt.iterate(start, end) as Iterable<any>) {
          r.tokens = { input: r.input, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite, output: r.output }
          if (links) r.pr = links.get(r.session)
          yield r
        }
      }
      return aggregateUsage(recs(), { groupBy })
    } finally {
      ro.close()
    }
  }

  const assertCostRowsEqual = (actual: any[], expected: any[], msg: string) => {
    assert.equal(actual.length, expected.length, `${msg}: length mismatch`)
    for (let i = 0; i < expected.length; i++) {
      const a = actual[i]
      const e = expected[i]
      assert.equal(a.key, e.key, `${msg}[${i}].key`)
      assert.equal(a.calls, e.calls, `${msg}[${i}].calls`)
      assert.deepStrictEqual(a.tokens, e.tokens, `${msg}[${i}].tokens`)
      assert.equal(a.totalTokens, e.totalTokens, `${msg}[${i}].totalTokens`)
      assert.equal(a.cacheHitRate, e.cacheHitRate, `${msg}[${i}].cacheHitRate`)
      assert.equal(a.unpricedTokens, e.unpricedTokens, `${msg}[${i}].unpricedTokens`)
      for (const field of ["measuredUsd", "estimatedUsd"] as const) {
        if (e[field] === null) assert.equal(a[field], null, `${msg}[${i}].${field}`)
        else {
          assert.equal(typeof a[field], "number", `${msg}[${i}].${field}`)
          assert.ok(Math.abs(a[field] - e[field]) <= 1e-12 * Math.max(1, Math.abs(e[field])), `${msg}[${i}].${field}: ${a[field]} vs ${e[field]}`)
        }
      }
    }
  }

  const allModes = ["actor", "project", "session", "run", "pr", "source", "model"] as const
  const from = dayStr(d0)
  const to = dayStr(todayMid)
  const rangeStart = Date.parse(from)
  const rangeEnd = Date.parse(to) + DAY

  const checkAllModes = async (tag: string, skipCollect = false) => {
    for (const groupBy of allModes) {
      const actual = await usageCosts(where, { groupBy, from, to, skipCollect })
      const expected = rawUsageCosts(groupBy, rangeStart, rangeEnd)
      assertCostRowsEqual(actual, expected, `${tag} (${groupBy})`)
    }
  }

  // 1. No measured cost_usd anywhere (exercises the skip-model_attribution fast path for session/pr).
  await checkAllModes("no-measured-costs")
  // Empty date range returns [].
  for (const groupBy of allModes) {
    assert.deepStrictEqual(await usageCosts(where, { groupBy, from: "2020-01-01", to: "2020-01-02" }), [], `empty (${groupBy})`)
  }

  // Verify EXPLAIN QUERY PLAN for daily_model_costs, covering events_model_ts_cov, and model_attribution_measured.
  const roPlan = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.equal(dailyCacheReady(roPlan), true)
    const actorPlan = roPlan.prepare(`EXPLAIN QUERY PLAN ${dailyModelCostsQuery("actor")}`).all(from, to).map((r: any) => String(r.detail)).join(" | ")
    const projPlan = roPlan.prepare(`EXPLAIN QUERY PLAN ${dailyModelCostsQuery("project")}`).all(from, to).map((r: any) => String(r.detail)).join(" | ")
    const sessNoAttrPlan = roPlan.prepare(`EXPLAIN QUERY PLAN ${groupedModelCostsQuery({ dimExpr: "e.session", joinAttribution: false, joinSession: false })}`).all(rangeStart, rangeEnd).map((r: any) => String(r.detail)).join(" | ")
    const runPlan = roPlan.prepare(`EXPLAIN QUERY PLAN ${groupedModelCostsQuery({ dimExpr: "a.run", joinAttribution: true, joinSession: false })}`).all(rangeStart, rangeEnd).map((r: any) => String(r.detail)).join(" | ")
    const measPlan = roPlan.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM model_attribution WHERE cost_usd IS NOT NULL LIMIT 1").all().map((r: any) => String(r.detail)).join(" | ")
    assert.match(actorPlan, /SEARCH daily_model_costs USING PRIMARY KEY/)
    assert.match(projPlan, /SEARCH daily_model_costs USING PRIMARY KEY/)
    assert.match(sessNoAttrPlan, /SEARCH e USING COVERING INDEX events_model_ts_cov/)
    assert.doesNotMatch(sessNoAttrPlan, /model_attribution|session_state/)
    assert.match(runPlan, /SEARCH e USING COVERING INDEX events_model_ts_cov/)
    assert.match(measPlan, /model_attribution_measured/)
  } finally {
    roPlan.close()
  }

  // 2. Append measured cost_usd (both positive and 0) mixed with estimated calls on the same day/model/actor/project.
  appendFileSync(join(home, ".claude", "projects", "a.jsonl"), jsonl([
    { type: "user", sessionId: "s-alpha", uuid: "u-a3", cwd: repoA, timestamp: new Date(d0 + 4000).toISOString(), message: { role: "user", content: "more" } },
    { type: "assistant", sessionId: "s-alpha", cwd: repoA, costUSD: 0.045, timestamp: new Date(d0 + 5000).toISOString(), message: {
      id: "m-a4", model: "claude-sonnet-4-5-20250929",
      usage: { input_tokens: 2000, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 200 },
    } },
    { type: "assistant", sessionId: "s-alpha", cwd: repoA, costUSD: 0, timestamp: new Date(d0 + 6000).toISOString(), message: {
      id: "m-a5", model: "claude-sonnet-4-5-20250929",
      usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 },
    } },
  ]))
  await collect(where)
  await checkAllModes("mixed-measured-and-estimated")
  const alphaActor = (await usageCosts(where, { groupBy: "actor", from, to })).find((r: any) => r.key === "human")!
  assert.equal(alphaActor.measuredUsd, 0.045)
  assert.ok(alphaActor.estimatedUsd > 0)

  // 3. Direct SQL INSERT / UPDATE / DELETE on events, model_attribution, and session_state
  // must invalidate daily_cache_ok via triggers, fall back cleanly on read-only, and rebuild on write-open.
  const mutations: Array<[string, string]> = [
    ["events-insert", `INSERT INTO events (id, source, session, kind, name, ts, input, cache_read, cache_write, output)
      VALUES ('sql-m1', 'claude', 'sql-s1', 'model', 'claude-sonnet-4-5', ${d2 + 2000}, 300, 100, 50, 40)`],
    ["events-update", `UPDATE events SET input = 600, output = 80 WHERE id = 'sql-m1'`],
    ["attr-insert", `INSERT INTO model_attribution VALUES ('sql-m1', 'automation', 'sql-run-1', 0.12)`],
    ["attr-update", `UPDATE model_attribution SET actor = 'delegated', cost_usd = 0.25 WHERE id = 'sql-m1'`],
    ["session-insert", `INSERT INTO session_state VALUES ('sql-s1', 'gamma', 'done', ${d2 + 2000})`],
    ["session-update", `UPDATE session_state SET project = 'delta' WHERE id = 'sql-s1'`],
    ["session-delete", `DELETE FROM session_state WHERE id = 'sql-s1'`],
    ["attr-delete", `DELETE FROM model_attribution WHERE id = 'sql-m1'`],
    ["events-delete", `DELETE FROM events WHERE id = 'sql-m1'`],
  ]
  for (const [labelTag, sqlText] of mutations) {
    const ext = new DatabaseSync(dbPath)
    ext.exec(sqlText)
    assert.equal(dailyCacheReady(ext), false, `cache must be invalid on ${labelTag}`)
    ext.close()
    await checkAllModes(`readonly-fallback-${labelTag}`, true)
    openUsage(data).close()
    const verify = new DatabaseSync(dbPath, { readOnly: true })
    assert.equal(dailyCacheReady(verify), true, `open() must rebuild daily_cache_ok after ${labelTag}`)
    verify.close()
    await checkAllModes(`rebuilt-${labelTag}`, true)
  }

  // 4. Multi-day session gaining a project on a later day refreshes all affected days in daily_model_costs.
  const multiDir = join(home, "late-proj")
  mkdirSync(multiDir, { recursive: true })
  const multiFile = join(home, ".claude", "projects", "late.jsonl")
  write(multiFile, jsonl([
    { type: "user", sessionId: "s-late", uuid: "u-l1", cwd: multiDir, timestamp: new Date(d0 + 9000).toISOString(), message: { role: "user", content: "day0" } },
    { type: "assistant", sessionId: "s-late", cwd: multiDir, timestamp: new Date(d0 + 9100).toISOString(), message: {
      id: "m-l1", model: "claude-haiku-4-5", usage: { input_tokens: 500, output_tokens: 50 },
    } },
  ]))
  await collect(where)
  mkdirSync(join(multiDir, ".git"), { recursive: true })
  appendFileSync(multiFile, jsonl([
    { type: "assistant", sessionId: "s-late", cwd: multiDir, timestamp: new Date(d2 + 9100).toISOString(), message: {
      id: "m-l2", model: "claude-haiku-4-5", usage: { input_tokens: 500, output_tokens: 50 },
    } },
  ]))
  await collect(where)
  await checkAllModes("multiday-session-late-project")

  // 5. Read-only legacy DB lacking daily_model_costs and events_model_ts_cov (with stale daily_cache_ok='1' and old events_model_ts)
  // falls back cleanly on read-only and auto-migrates + rebuilds on next write-open.
  closeUsagePool()
  const legacy = new DatabaseSync(dbPath)
  legacy.exec(`
    DROP TRIGGER model_attribution_daily_insert; DROP TRIGGER model_attribution_daily_update; DROP TRIGGER model_attribution_daily_delete;
    DROP TRIGGER session_state_daily_insert; DROP TRIGGER session_state_daily_update; DROP TRIGGER session_state_daily_delete;
    DROP TABLE daily_model_costs;
    DROP INDEX events_model_ts_cov;
    DROP INDEX model_attribution_measured;
    CREATE INDEX events_model_ts ON events (ts) WHERE kind = 'model';
    INSERT OR REPLACE INTO meta (key, value) VALUES ('daily_cache_ok', '1');
  `)
  assert.equal(dailyCacheReady(legacy), false, "legacy DB without daily_model_costs must report dailyCacheReady=false")
  legacy.exec("ALTER TABLE model_attribution RENAME TO saved_attribution")
  try {
    for (const groupBy of ["actor", "run"]) {
      const rows = await usageCosts(where, { groupBy, from, to, skipCollect: true })
      assert.deepEqual(rows.map((row: any) => row.key), ["unknown"])
      assert.ok(rows[0].calls > 0)
    }
  } finally {
    legacy.exec("ALTER TABLE saved_attribution RENAME TO model_attribution")
    legacy.close()
  }
  await checkAllModes("legacy-readonly-fallback", true)

  openUsage(data).close()
  const migrated = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.equal(dailyCacheReady(migrated), true, "write-open must recreate and rebuild daily_model_costs even when daily_cache_ok was 1")
    const indexes = migrated.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r: any) => r.name)
    assert.ok(indexes.includes("events_model_ts_cov"), "expected events_model_ts_cov after migration")
    assert.ok(!indexes.includes("events_model_ts"), "expected old events_model_ts to be dropped on migration")
  } finally {
    migrated.close()
  }
  await checkAllModes("legacy-migrated", true)

  // 6. Expiry maintenance prunes >2-year rows from daily_model_costs alongside daily_summary/daily_tokens.
  const expiredTs = NOW - 800 * DAY
  const expiredDay = dayStr(expiredTs)
  const expDb = new DatabaseSync(dbPath)
  expDb.exec(`
    INSERT INTO events (id, source, session, kind, name, ts, input, cache_read, cache_write, output)
      VALUES ('expired-model', 'claude', 'expired-sess', 'model', 'claude-sonnet-4-5', ${expiredTs}, 100, 0, 0, 20);
    INSERT INTO model_attribution VALUES ('expired-model', 'human', 'expired-run', 0.01);
  `)
  expDb.close()
  openUsage(data).close()
  const beforePrune = new DatabaseSync(dbPath, { readOnly: true })
  assert.equal((beforePrune.prepare("SELECT count(*) AS n FROM daily_model_costs WHERE day = ?").get(expiredDay) as any).n, 1)
  beforePrune.close()
  const rewindDb = new DatabaseSync(dbPath)
  rewindDb.exec("DELETE FROM store_maintenance")
  rewindDb.close()
  openUsage(data).close()
  const afterPrune = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.equal((afterPrune.prepare("SELECT count(*) AS n FROM daily_model_costs WHERE day = ?").get(expiredDay) as any).n, 0)
    assert.equal(dailyCacheReady(afterPrune), true)
  } finally {
    afterPrune.close()
  }
})

// Collects a session step by step and compares the daily tables with a full rebuild after each one.
async function projectSession(t: TestContext) {
  const { DatabaseSync } = await import("node:sqlite")
  const { home, data } = setup(t)
  t.after(() => closeUsagePool())
  const DAY = 86_400_000
  const today = Math.floor(NOW / DAY) * DAY
  const projects = join(home, ".claude", "projects")
  mkdirSync(projects, { recursive: true })
  for (const name of ["alpha", "beta"]) mkdirSync(join(home, name, ".git"), { recursive: true })
  const date = (daysAgo: number) => new Date(today - daysAgo * DAY).toISOString().slice(0, 10)
  let calls = 0
  const add = (file: string, daysAgo: number, { project, tool = false, count = 1 }: { project?: string, tool?: boolean, count?: number } = {}) => {
    const lines = Array.from({ length: count }, () => {
      const n = ++calls
      return {
        type: "assistant", sessionId: "s-long", ...(project && { cwd: join(home, project) }),
        timestamp: new Date(today - daysAgo * DAY + n).toISOString(),
        message: {
          id: `m${n}`, model: "claude-haiku-4-5", usage: { input_tokens: 100 + n, output_tokens: n },
          content: tool ? [{ type: "tool_use", id: `t${n}`, name: "Read" }] : [],
        },
      }
    })
    appendFileSync(join(projects, `${file}.jsonl`), jsonl(lines))
  }
  const tables = ["daily_summary", "daily_tokens", "daily_model_costs"]
  const read = (db: any) => tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2, 3, 4`).all())
  /** Returns how often the collection rebuilt every day, and the calls per day and project. */
  const check = async () => {
    const exec = t.mock.method(DatabaseSync.prototype, "exec")
    await collect({ home, data, now: NOW })
    const rebuilds = exec.mock.calls.filter(call => call.arguments[0].startsWith("DELETE FROM daily_summary")).length
    exec.mock.restore()
    const db = new DatabaseSync(join(data, "usage", "usage.db"))
    try {
      assert.equal(dailyCacheReady(db), true)
      const actual = read(db)
      // Rolled back, so the next collection still starts from the tables this one wrote.
      db.exec("BEGIN IMMEDIATE")
      rebuildDailyCacheInTx(db)
      assert.deepEqual(actual, read(db))
      db.exec("ROLLBACK")
      const days = Object.fromEntries(actual[2].map((row: any) => [`${row.day} ${row.project}`, row.calls]))
      return { rebuilds, days }
    } finally {
      db.close()
    }
  }
  return { add, check, date }
}

test("appending to a 30-day session with a known project refreshes only the changed days", async t => {
  const { add, check, date } = await projectSession(t)
  for (const daysAgo of [30, 12, 1]) add("a", daysAgo, { project: "alpha", tool: true })
  await check()

  add("a", 0, { project: "alpha", tool: true })
  const appended = await check()
  assert.equal(appended.rebuilds, 0)
  assert.deepEqual(appended.days, { [`${date(30)} alpha`]: 1, [`${date(12)} alpha`]: 1, [`${date(1)} alpha`]: 1, [`${date(0)} alpha`]: 1 })

  // An earlier start moves the session's own row to another day, and 600 lines take several batches.
  add("b", 40, { project: "alpha", tool: true, count: 600 })
  const earlier = await check()
  assert.equal(earlier.rebuilds, 0)
  assert.equal(earlier.days[`${date(40)} alpha`], 600)
})

test("a project found late reaches the session's later days", async t => {
  for (const tool of [false, true]) {
    const { add, check, date } = await projectSession(t)
    add("a", 3, { tool })
    await check()
    add("b", 1, { tool })
    await check()
    add("c", 2, { project: "alpha", tool })
    const { days, rebuilds } = await check()
    assert.equal(rebuilds, 0)
    assert.deepEqual(days, { [`${date(3)} alpha`]: 1, [`${date(2)} alpha`]: 1, [`${date(1)} alpha`]: 1 })
  }
})

test("the first project of a session longer than 14 days reaches all its days", async t => {
  // The line with the project is the last, the first, or between the two stored ones.
  for (const daysAgo of [0, 40, 15]) {
    const { add, check, date } = await projectSession(t)
    add("a", 30)
    add("a", 1)
    await check()
    add("b", daysAgo, { project: "alpha", count: 300 })
    const { days } = await check()
    assert.deepEqual(days, { [`${date(30)} alpha`]: 1, [`${date(1)} alpha`]: 1, [`${date(daysAgo)} alpha`]: 300 })
  }

  const { add, check, date } = await projectSession(t)
  add("other", 0)
  await check()
  for (const daysAgo of [30, 1]) add("new", daysAgo, { project: "alpha" })
  assert.equal((await check()).days[`${date(30)} alpha`], 1)
})

test("a session keeps its first project when another one arrives", async t => {
  const { add, check, date } = await projectSession(t)
  for (const daysAgo of [30, 2]) add("a", daysAgo, { project: "alpha" })
  await check()
  for (const daysAgo of [20, 0]) add("b", daysAgo, { project: "beta" })
  const { rebuilds, days } = await check()
  assert.equal(rebuilds, 0)
  assert.deepEqual(days, { [`${date(30)} alpha`]: 1, [`${date(20)} alpha`]: 1, [`${date(2)} alpha`]: 1, [`${date(0)} alpha`]: 1 })
})

test("skillSamplesQuery matches window-function reference on wrapper invocation_ids, ties, MCP labels, and narrowed ranges", async t => {
  const { data } = setup(t)
  const db = openUsage(data)
  t.after(() => db.close())

  // Reference query: the exact original session_calls + lag/lead window implementation.
  const referenceSkillSamplesQuery = `
    WITH skills AS (
      SELECT e.rowid, e.id, e.invocation_id, e.end_ts, coalesce(e.ts, e.end_ts) AS at, e.source, e.session, e.kind, e.name, e.server, e.error,
        CASE WHEN e.duration_ms IS NOT NULL THEN e.duration_ms WHEN e.end_ts > e.ts THEN e.end_ts - e.ts END AS dur,
        CASE WHEN e.server != '' THEN e.server || '/' || e.name ELSE e.name END AS label,
        row_number() OVER (PARTITION BY e.name ORDER BY coalesce(e.ts, e.end_ts), e.rowid) AS occurrence
      FROM events e
      WHERE e.kind = 'skill' AND e.name IS NOT NULL
        AND coalesce(e.ts, e.end_ts) >= ?1 AND coalesce(e.ts, e.end_ts) < ?2
        AND NOT EXISTS (
          SELECT 1 FROM events inv
          WHERE inv.invocation_id = e.id
            AND coalesce(inv.ts, inv.end_ts) >= ?1 AND coalesce(inv.ts, inv.end_ts) < ?2
            AND inv.kind IS NOT NULL AND inv.kind NOT IN ('model', 'session') AND inv.name IS NOT NULL
        )
    ), samples AS (
      SELECT * FROM skills WHERE occurrence % 3 = 1 ORDER BY at DESC, rowid DESC LIMIT ?3 OFFSET ?4
    ), sample_sessions AS MATERIALIZED (
      SELECT DISTINCT source, session FROM samples WHERE session IS NOT NULL
    ), session_calls AS (
      SELECT e.rowid, e.source, e.session, e.kind, coalesce(e.ts, e.end_ts) AS at,
        CASE WHEN e.server != '' THEN e.server || '/' || e.name ELSE e.name END AS label
      FROM sample_sessions ss
      CROSS JOIN events e
      WHERE e.source = ss.source AND e.session = ss.session
        AND e.kind IS NOT NULL AND e.kind NOT IN ('model', 'session') AND e.name IS NOT NULL
        AND coalesce(e.ts, e.end_ts) >= ?1 AND coalesce(e.ts, e.end_ts) < ?2
        AND NOT EXISTS (
          SELECT 1 FROM events inv
          WHERE inv.invocation_id = e.id
            AND coalesce(inv.ts, inv.end_ts) >= ?1 AND coalesce(inv.ts, inv.end_ts) < ?2
            AND inv.kind IS NOT NULL AND inv.kind NOT IN ('model', 'session') AND inv.name IS NOT NULL
        )
    ), context AS (
      SELECT rowid, lag(label) OVER history AS previous, lead(label) OVER history AS next,
             lag(kind) OVER history AS previous_kind
      FROM session_calls
      WINDOW history AS (PARTITION BY source, session ORDER BY at, rowid)
    )
    SELECT samples.*, context.previous, context.next, context.previous_kind, call.error AS read_error
    FROM samples LEFT JOIN context ON context.rowid = samples.rowid
    LEFT JOIN events AS call ON call.id = samples.invocation_id
    ORDER BY samples.at DESC, samples.rowid DESC`

  const ins = db.prepare(`
    INSERT INTO events (id, source, session, kind, name, server, ts, end_ts, duration_ms, error, invocation_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const t0 = NOW - 10_000
  const t1 = NOW - 5_000
  const t2 = NOW - 1_000
  db.exec("BEGIN")
  // Session 1: tied timestamps with MCP before, Codex wrapper + two skills from the same wrapper, custom invocation_id chain, and tool after.
  ins.run("e-out-early", "codex", "s1", "tool", "too_early", "", t0 - 5000, null, null, 0, null)
  ins.run("e-mcp-prev", "codex", "s1", "mcp", "search", "github", t1, null, 40, 0, null)
  ins.run("e-model-skip", "codex", "s1", "model", "gpt-5.5", "", t1, null, null, 0, null)
  ins.run("e-wrap-1", "codex", "s1", "tool", "exec_command", "", t1, t1 + 10, 10, 1, null)
  ins.run("e-skill-1", "codex", "s1", "skill", "review", "", t1, null, null, 0, "e-wrap-1")
  ins.run("e-skill-2", "codex", "s1", "skill", "notes", "", t1, null, null, 0, "e-wrap-1")
  ins.run("e-wrap-custom", "codex", "s1", "skill", "wrapper-skill", "", t1, null, null, 0, null)
  ins.run("e-child-tool", "codex", "s1", "tool", "inner_step", "", t1, null, null, 0, "e-wrap-custom")
  ins.run("e-mcp-next", "codex", "s1", "mcp", "publish", "drop", t1, null, 30, 0, null)
  ins.run("e-out-late", "codex", "s1", "tool", "too_late", "", t2 + 5000, null, null, 0, null)
  // Session 1: 3 more occurrences of "review" so occurrence 1 and 4 are sampled across ties.
  ins.run("e-rev-2", "codex", "s1", "skill", "review", "", t2, null, null, 0, null)
  ins.run("e-rev-3", "codex", "s1", "skill", "review", "", t2, null, null, 0, null)
  ins.run("e-rev-4", "codex", "s1", "skill", "review", "", t2, null, null, 0, null)
  ins.run("e-end-tool", "codex", "s1", "tool", "finish", "", t2, null, null, 0, null)
  // Session-less skill (null session) and skill with NULL ts / non-null end_ts.
  ins.run("e-nosess", "proxy", null, "skill", "solo", "", null, t1, null, 0, null)
  // Wrapper whose child falls outside [t0, t2+1) must NOT be skipped when querying [t0, t2+1).
  ins.run("e-wrap-out", "codex", "s2", "tool", "visible_wrapper", "", t1, null, null, 0, null)
  ins.run("e-skill-s2", "codex", "s2", "skill", "deploy", "", t1, null, null, 0, null)
  ins.run("e-child-out", "codex", "s2", "tool", "late_child", "", t2 + 5000, null, null, 0, "e-wrap-out")
  db.exec("COMMIT")

  const norm = (rows: any[]) => rows.map(r => ({ ...r }))
  for (const [labelTag, start, end, limit, offset] of [
    ["full-page1", 0, NOW + 86_400_000, 3, 0],
    ["full-page2", 0, NOW + 86_400_000, 3, 3],
    ["narrowed-window", t0, t2 + 1, 50, 0],
    ["t1-only", t1, t1 + 1, 50, 0],
  ] as const) {
    const actual = norm(db.prepare(skillSamplesQuery).all(start, end, limit, offset))
    const expected = norm(db.prepare(referenceSkillSamplesQuery).all(start, end, limit, offset))
    assert.deepStrictEqual(actual, expected, `skillSamplesQuery diverged on ${labelTag}`)
  }

  // Explicitly verify wrapper skipping and MCP label formatting in narrowed window.
  const narrowed = norm(db.prepare(skillSamplesQuery).all(t0, t2 + 1, 50, 0))
  const rev1 = narrowed.find(r => r.id === "e-skill-1")!
  assert.equal(rev1.previous, "github/search")
  assert.equal(rev1.next, "notes")
  assert.equal(rev1.read_error, 1)
  const notes = narrowed.find(r => r.id === "e-skill-2")!
  assert.equal(notes.previous, "review")
  assert.equal(notes.previous_kind, "skill")
  assert.equal(notes.next, "inner_step")
  const deploy = narrowed.find(r => r.id === "e-skill-s2")!
  assert.equal(deploy.previous, "visible_wrapper")
  const solo = narrowed.find(r => r.id === "e-nosess")!
  assert.equal(solo.previous, null)
  assert.equal(solo.next, null)
})

test("raw-buffer JSONL fast-path skips JSON.parse on large noise lines and matches full parse on all edge cases", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const { home, data, write } = setup(t)
  const cwd = join(home, "repo")
  mkdirSync(join(cwd, ".git"), { recursive: true })
  const pad = 'heavy \\"quoted\\" text '.repeat(40) // > 800 B
  const chunkPad = "m".repeat((1 << 20) + 64)

  const claudeFile = join(home, ".claude", "projects", "fast.jsonl")
  const codexFile = join(home, ".codex", "sessions", "rollout-11111111-2222-3333-4444-555555555555.jsonl")

  const claudeRawLines = [
    // Initial user prompt (sets actor=human)
    JSON.stringify({ type: "user", uuid: "u0", sessionId: "s-cl", timestamp: at(0), cwd, message: { role: "user", content: "start" } }),
    // Large Claude progress (fast-path)
    JSON.stringify({ type: "progress", sessionId: "s-cl", timestamp: at(100), cwd, data: { type: "bash_progress", output: pad } }),
    // Assistant with 4 tool_use calls
    JSON.stringify({ type: "assistant", sessionId: "s-cl", timestamp: at(200), cwd, message: { id: "msg1", model: "claude-sonnet-4-5", usage: { input_tokens: 10, output_tokens: 5 }, content: [
      { type: "tool_use", id: "t-fast", name: "Read", input: {} },
      { type: "tool_use", id: "t-err", name: "Bash", input: {} },
      { type: "tool_use", id: "t-multi-1", name: "Grep", input: {} },
      { type: "tool_use", id: "t-multi-2", name: "Glob", input: {} },
      { type: "tool_use", id: "t-esc", name: "Edit", input: {} },
      { type: "tool_use", id: "t-span", name: "Read", input: {} },
    ] } }),
    // Single tool_result >512 B with toolUseResult.type="text" (fast-path!)
    JSON.stringify({ type: "user", sessionId: "s-cl", timestamp: at(300), cwd, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t-fast", content: pad }] }, toolUseResult: { type: "text", file: { content: pad } } }),
    // Single tool_result >512 B with is_error:true in the middle/tail -> MUST fall back and record error=1!
    JSON.stringify({ type: "user", sessionId: "s-cl", timestamp: at(400), cwd, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t-err", content: pad, is_error: true }] }, extra: pad }),
    // Multi-block user (tool_result + tool_result + text) >512 B -> MUST fall back and record BOTH tool_results!
    JSON.stringify({ type: "user", uuid: "u-multi", sessionId: "s-cl", timestamp: at(500), cwd, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t-multi-1", content: pad }, { type: "tool_result", tool_use_id: "t-multi-2", content: "ok", is_error: true }, { type: "text", text: "follow up" }] } }),
    // forkedFrom in middle of >512 B progress line -> MUST fall back and be treated as copied (ignored)
    JSON.stringify({ type: "progress", sessionId: "s-forked", timestamp: at(600), cwd, data: pad, forkedFrom: { sessionId: "s-cl" }, tail: pad }),
    // entrypoint at end of >512 B progress line -> MUST fall back and set ctx.t3 = true
    JSON.stringify({ type: "progress", sessionId: "s-cl", timestamp: at(700), cwd, data: pad, entrypoint: "t3-code" }),
    // isMeta:true in middle of >512 B user line -> MUST fall back
    JSON.stringify({ type: "user", sessionId: "s-cl", timestamp: at(800), cwd, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t-meta", content: pad }] }, isMeta: true, tail: pad }),
    // Escaped \uXXXX in tool_use_id metadata field -> MUST fall back and match "t-esc"
    `{"type":"user","sessionId":"s-cl","timestamp":${JSON.stringify(at(900))},"cwd":${JSON.stringify(cwd)},"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"\\u0074-esc","content":${JSON.stringify(pad)}}]}}`,
    // >1 MiB line spanning chunk boundary (fast-path single tool_result)
    JSON.stringify({ type: "user", sessionId: "s-cl", timestamp: at(1000), cwd, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t-span", content: chunkPad }] } }),
    // Malformed / truncated >512 B line -> safely skipped without throwing
    `{"type":"progress","sessionId":"s-cl","timestamp":${JSON.stringify(at(1100))},"data":"${"z".repeat(600)}`,
  ]
  write(claudeFile, claudeRawLines.join("\n") + "\n")

  const jsonToolOutput = JSON.stringify({ output: "x".repeat(5000), metadata: { exit_code: 2, duration_seconds: 1.5 } })
  const codexRawLines = [
    JSON.stringify({ timestamp: at(0), type: "session_meta", payload: { id: "cx-edge", cwd } }),
    // Large reasoning (fast-path)
    JSON.stringify({ timestamp: at(100), type: "response_item", payload: { type: "reasoning", encrypted_content: pad } }),
    // Large function_call WITHOUT SKILL.md (fast-path)
    JSON.stringify({ timestamp: at(200), type: "response_item", payload: { type: "function_call", call_id: "fc-plain", name: "exec_command", arguments: JSON.stringify({ cmd: "echo " + pad }) } }),
    // Large non-JSON function_call_output with Wall time & Exit code header + heavy quotes (fast-path!)
    JSON.stringify({ timestamp: at(300), type: "response_item", payload: { type: "function_call_output", call_id: "fc-plain", output: `Chunk ID: 1\nWall time: 1.25 seconds\nProcess exited with code 1\nOutput:\n${pad}` } }),
    // Large JSON function_call_output with trailing metadata -> MUST fall back and record error=1, duration=1500!
    JSON.stringify({ timestamp: at(400), type: "response_item", payload: { type: "function_call", call_id: "fc-json", name: "shell", arguments: "{}" } }),
    JSON.stringify({ timestamp: at(500), type: "response_item", payload: { type: "function_call_output", call_id: "fc-json", output: jsonToolOutput } }),
    // Large custom_tool_call_output (non-JSON fast-path)
    JSON.stringify({ timestamp: at(600), type: "response_item", payload: { type: "custom_tool_call", call_id: "ct-1", name: "apply_patch", input: pad } }),
    JSON.stringify({ timestamp: at(700), type: "response_item", payload: { type: "custom_tool_call_output", call_id: "ct-1", output: `Exit code: 0\nWall time: 0.5 seconds\nOutput:\n${pad}` } }),
    // Large function_call with SKILL.md inside first 8192 chars -> MUST fall back and record skill "deploy"
    JSON.stringify({ timestamp: at(800), type: "response_item", payload: { type: "function_call", call_id: "fc-skill", name: "exec_command", arguments: JSON.stringify({ cmd: "cat /work/skills/deploy/SKILL.md " + pad }) } }),
    // Large function_call with \u0053KILL.md inside first 8192 chars -> MUST fall back and record skill "escaped-skill"
    `{"timestamp":${JSON.stringify(at(900))},"type":"response_item","payload":{"type":"function_call","call_id":"fc-uskill","name":"exec_command","arguments":"{\\"cmd\\":\\"cat /work/skills/escaped-skill/\\u0053KILL.md ${"a".repeat(600)}\\"}"}}`,
    // Escaped call_id (\u0063) in >512 B function_call_output -> MUST fall back
    JSON.stringify({ timestamp: at(1000), type: "response_item", payload: { type: "function_call", call_id: "call-esc", name: "shell", arguments: "{}" } }),
    `{"timestamp":${JSON.stringify(at(1100))},"type":"response_item","payload":{"type":"function_call_output","call_id":"\\u0063all-esc","output":"Exit code: 1\\nOutput:\\n${"b".repeat(600)}"}}`,
    // >1 MiB line spanning chunk boundary
    JSON.stringify({ timestamp: at(1200), type: "response_item", payload: { type: "function_call_output", call_id: "ct-1", output: `Exit code: 0\nWall time: 0.5 seconds\nOutput:\n${chunkPad}` } }),
  ]
  write(codexFile, codexRawLines.join("\n") + "\n")

  // Verify fast-path actually avoids JSON.parse on the big fast-path lines.
  const fullParsed: string[] = []
  const origParse = JSON.parse
  const parseMock = t.mock.method(JSON, "parse", (text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
    fullParsed.push(String(text))
    return origParse(text, reviver)
  })
  try {
    await collect({ home, data, now: NOW })
  } finally {
    parseMock.mock.restore()
  }
  assert.equal(fullParsed.some(s => s.includes("bash_progress")), false, "Claude progress should skip JSON.parse")
  assert.equal(fullParsed.some(s => s.includes("encrypted_content")), false, "Codex reasoning should skip JSON.parse")
  assert.equal(fullParsed.some(s => s.includes('"tool_use_id":"t-fast"')), false, "Claude single tool_result should skip JSON.parse")
  assert.equal(fullParsed.some(s => s.includes('"tool_use_id":"t-span"')), false, "Claude >1 MiB spanning tool_result should skip JSON.parse")
  assert.equal(fullParsed.some(s => s.includes('"call_id":"fc-plain"')), false, "Codex non-JSON tool_output/call should skip JSON.parse")
  assert.equal(fullParsed.some(s => s.includes('"tool_use_id":"t-err"')), true, "is_error in middle must fall back to JSON.parse")
  assert.equal(fullParsed.some(s => s.includes('"tool_use_id":"t-multi-1"')), true, "multi-block user must fall back to JSON.parse")
  assert.equal(fullParsed.some(s => s.includes("s-forked")), true, "forkedFrom in middle must fall back to JSON.parse")
  assert.equal(fullParsed.some(s => s.includes('"entrypoint":"t3-code"')), true, "entrypoint at end must fall back to JSON.parse")
  assert.equal(fullParsed.some(s => s.includes('"isMeta":true')), true, "isMeta in middle must fall back to JSON.parse")
  assert.equal(fullParsed.some(s => s.includes("fc-json")), true, "JSON function_call_output must fall back to JSON.parse")
  assert.equal(fullParsed.some(s => s.includes("fc-skill")), true, "SKILL.md must fall back to JSON.parse")
  assert.equal(fullParsed.some(s => s.includes("fc-uskill")), true, "\\u0053KILL.md must fall back to JSON.parse")

  // Compare collected events against a pure JSON.parse reference run on the exact same files!
  const db = new DatabaseSync(join(data, "usage", "usage.db"), { readOnly: true })
  t.after(() => db.close())
  const events = db.prepare("SELECT source, kind, name, ts, end_ts, duration_ms, error FROM events ORDER BY source, kind, name, ts, end_ts").all()

  // Verify specific edge-case outcomes directly:
  const findEvt = (source: string, kind: string, name: string) =>
    events.filter(e => e.source === source && e.kind === kind && e.name === name)

  assert.equal(findEvt("claude", "tool", "Read").every(e => e.end_ts != null && e.error === 0), true, "t-fast and t-span Read completed without error")
  assert.equal(findEvt("claude", "tool", "Bash")[0]?.error, 1, "t-err trailing is_error:true preserved")
  assert.equal(findEvt("claude", "tool", "Grep")[0]?.end_ts != null, true, "t-multi-1 recorded")
  assert.equal(findEvt("claude", "tool", "Glob")[0]?.error, 1, "t-multi-2 error recorded")
  assert.equal(findEvt("claude", "tool", "Edit")[0]?.end_ts != null, true, "escaped \\u0074-esc tool_use_id matched")
  // s-forked must NOT produce a session row
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE kind = 'session' AND source = 'claude'").get()?.n, 1, "forkedFrom progress did not create second session")

  assert.equal(findEvt("codex", "tool", "exec_command")[0]?.duration_ms, 1250, "fc-plain non-JSON Wall time parsed")
  assert.equal(findEvt("codex", "tool", "exec_command")[0]?.error, 1, "fc-plain non-JSON Exit code parsed")
  const shells = findEvt("codex", "tool", "shell")
  const jsonShell = shells.find(e => e.duration_ms === 1500)
  assert.ok(jsonShell && jsonShell.error === 1, "fc-json trailing metadata parsed")
  const escShell = shells.find(e => e.duration_ms === null && e.error === 1)
  assert.ok(escShell, "escaped \\u0063all-esc matched")
  assert.equal(findEvt("codex", "tool", "apply_patch")[0]?.duration_ms, 500, "custom_tool_call_output duration parsed")
  assert.equal(findEvt("codex", "skill", "deploy").length, 1, "SKILL.md detected")
  assert.equal(findEvt("codex", "skill", "escaped-skill").length, 1, "\\u0053KILL.md detected")
})
