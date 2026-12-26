import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { activitySessions, collect, localUsage, recent, sharedSummary, summary } from "../cli/src/usage/index.mjs"
// @ts-expect-error plain JavaScript package
import { claudeLine, codexLine, label } from "../cli/src/usage/parse.mjs"
// @ts-expect-error plain JavaScript package
import { open as openUsage, skillSamplesQuery } from "../cli/src/usage/store.mjs"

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
  assert.ok(plan.some((line: string) => line.includes("events_skill_ts")), `expected events_skill_ts in plan: ${plan.join(" | ")}`)
  assert.ok(plan.some((line: string) => line.includes("events_invocation")), `expected events_invocation in plan: ${plan.join(" | ")}`)
  assert.ok(plan.some((line: string) => line.includes("events_session_activity")), `expected events_session_activity in plan: ${plan.join(" | ")}`)
  assert.ok(!plan.some((line: string) => /\bSCAN (?:events|e)\b/.test(line)), `unexpected full events scan: ${plan.join(" | ")}`)

  const indexed = db.prepare(skillSamplesQuery).all(0, end, 51, 0)
  assert.equal(indexed.length, 1)
  assert.equal(indexed[0].name, "review")
  assert.equal(indexed[0].previous, "list_files")
  assert.equal(indexed[0].next, "run_checks")
  assert.equal(indexed[0].read_error, 1)

  // Read-only queries against a legacy DB without the new partial indexes return identical rows.
  db.exec("DROP INDEX events_skill_ts; DROP INDEX events_invocation; DROP INDEX events_session_activity")
  assert.deepEqual(db.prepare(skillSamplesQuery).all(0, end, 51, 0), indexed)
})
