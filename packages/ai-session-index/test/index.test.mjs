import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs, { appendFileSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { sessionSearch } from "@everyplace/ai-session-index"
import { readNew } from "@everyplace/ai-session-index/read"
import { scanT3, scanTranscripts, T3_SEARCH_THREADS } from "@everyplace/ai-session-index/sources"

const timestamp = "2026-10-22T11:15:00Z"
const encode = (...rows) => rows.map(row => JSON.stringify({ timestamp, ...row }) + "\n").join("")
const claude = (cwd, prompt) => ({ type: "user", uuid: "turn", sessionId: "native", cwd, message: { content: prompt } })

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "session-index-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const project = join(home, "demo")
  const other = project + "-other"
  const cache = join(home, "cache")
  const env = { HOME: home, T3CODE_HOME: join(home, "t3"), CODEX_HOME: join(home, "codex") }
  for (const dir of [project, other, ".claude/projects", "codex/sessions", "t3/userdata"]) mkdirSync(dir.startsWith(home) ? dir : join(home, dir), { recursive: true })
  const file = join(home, ".claude/projects/session.jsonl")
  const search = sessionSearch({ project, home, cache, env })
  return { home, project, other, cache, env, file, search }
}

test("per-project cache follows edits, deletions and late tool results, without indexing private outputs", t => {
  const { project, other, cache, file, search } = fixture(t)
  writeFileSync(file, encode(claude(other, "needle foreign"), claude(project, "needle one"),
    { type: "assistant", sessionId: "native", message: { content: [{ type: "tool_use", id: "c", name: "mcp__drop__publish", input: { file: "sensitiveinput" } }] } }))
  const query = { query: "needle" }
  const first = search(query)
  assert.equal(first.matches.length, 1)
  assert.equal(first.matches[0].link, "claude:native")
  assert.equal(first.matches[0].turn, "turn")
  assert.equal(first.matches[0].tools[0].status, "unknown")
  appendFileSync(file, encode({ type: "user", sessionId: "native", message: { content: [{ type: "tool_result", tool_use_id: "c", is_error: true, content: "sensitiveoutput" }] } }))
  assert.equal(search(query).matches[0].tools[0].status, "failure")
  const path = join(cache, readdirSync(cache)[0])
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.doesNotMatch(readFileSync(path, "latin1"), /sensitiveinput|sensitiveoutput|foreign/)
  writeFileSync(file, encode(claude(project, "new phrase")))
  assert.deepEqual(search(query).matches, [])
  assert.equal(search({ query: "new phrase" }).matches.length, 1)
  assert.deepEqual(search({ query: 'new" OR "foreign' }).matches, [])
  appendFileSync(file, "bad json\n")
  assert.deepEqual(search({ query: "new" }), { matches: [], skipped: 1 })
  writeFileSync(file, encode(claude(project, "new phrase")))
  assert.equal(search({ query: "new" }).matches.length, 1)
  rmSync(file)
  assert.deepEqual(search({ query: "new" }), { matches: [], skipped: 0 })
  assert.throws(() => search({ query: "" }))
  assert.throws(() => search({ ...query, limit: 51 }))
})

test("repeated searches leave the cache unchanged and edits still erase the old prompt", t => {
  const { project, cache, file, search } = fixture(t)
  writeFileSync(file, encode(claude(project, "needle original")))
  const query = { query: "needle" }
  const first = search(query)
  const path = join(cache, readdirSync(cache)[0])
  const db = new DatabaseSync(path)
  t.after(() => db.close())
  const version = db.prepare("PRAGMA data_version")
  const before = version.get()
  assert.deepEqual(search(query), first)
  assert.deepEqual(version.get(), before)

  db.exec("INSERT INTO prompts(prompts, rank) VALUES('secure-delete', 0)")
  writeFileSync(file, encode(claude(project, "needle edited")))
  assert.equal(search(query).matches[0].excerpt, "needle edited")
  assert.equal(db.prepare("SELECT v FROM prompts_config WHERE k = 'secure-delete'").get().v, 1)
  assert.doesNotMatch(readFileSync(path, "latin1"), /needle original/)
})

for (const method of ["readdirSync", "statSync", "openSync"]) {
  test(`search forgets a transcript moved just before ${method} while workflow scans stay strict`, t => {
    const { project, home, file, env, search } = fixture(t)
    const dir = join(home, "codex/sessions/day")
    const rollout = join(dir, "rollout-user.jsonl")
    const moved = join(home, "moved")
    mkdirSync(dir)
    writeFileSync(file, encode(claude(project, "needle claude")))
    writeFileSync(rollout, encode(
      { type: "session_meta", payload: { id: "codex", cwd: project } },
      { type: "event_msg", payload: { type: "user_message", message: "needle codex" } },
    ))
    const query = { query: "needle" }
    assert.equal(search(query).matches.length, 2)
    appendFileSync(rollout, "\n")
    const original = fs[method]
    const mock = t.mock.method(fs, method, (path, ...args) => {
      if (path === (method === "readdirSync" ? dir : rollout)) renameSync(dir, moved)
      return original(path, ...args)
    })
    syncBuiltinESMExports()
    try {
      const { matches, skipped } = search(query)
      assert.equal(skipped, 0)
      assert.deepEqual(matches.map(hit => hit.excerpt), ["needle claude"])
      renameSync(moved, dir)
      assert.throws(() => scanTranscripts(home, "codex", new Set([project]),
        (_path, _revision, read) => read(assert.fail), false, { env }), { code: "ENOENT" })
    } finally {
      mock.mock.restore()
      syncBuiltinESMExports()
    }
    renameSync(moved, dir)
    assert.equal(search(query).matches.length, 2)
  })
}

for (const locked of ["codex/sessions/listable", "codex/sessions/locked", "codex/sessions/rollout-locked.jsonl", ".claude/projects/locked", ".claude/projects/locked.jsonl"]) {
  test(`search answers from the other sessions while ${locked} cannot be opened`, { skip: process.getuid?.() === 0 && "root reads every file" }, t => {
    const { project, home, file, search } = fixture(t)
    const path = join(home, locked)
    writeFileSync(file, encode(claude(project, "needle claude")))
    if (path.endsWith(".jsonl")) writeFileSync(path, encode({ type: "session_meta", payload: { id: "codex", cwd: project } }))
    else mkdirSync(path)
    const listable = locked.endsWith("/listable")
    if (listable) writeFileSync(join(path, "rollout-hidden.jsonl"), "")
    chmodSync(path, listable ? 0o400 : 0o000)
    try {
      const { matches, skipped } = search({ query: "needle" })
      assert.deepEqual(matches.map(hit => hit.excerpt), ["needle claude"])
      assert.equal(skipped, 1)
      assert.equal(search({ query: "needle" }).matches.length, 1)
    } finally {
      chmodSync(path, 0o700)
    }
  })
}

test("malformed records only exclude their own transcript until it is repaired", t => {
  const { project, home, file, search } = fixture(t)
  const codex = join(home, "codex/sessions/rollout-user.jsonl")
  const meta = { type: "session_meta", payload: { id: "codex", cwd: project } }
  const prompt = { type: "event_msg", payload: { type: "user_message", message: "needle codex" } }
  const query = { query: "needle" }
  writeFileSync(file, encode(claude(project, "needle claude")))
  writeFileSync(codex, encode(meta, prompt))
  assert.equal(search(query).matches.length, 2)
  for (const damaged of [
    encode(meta, prompt, { type: "event_msg", payload: { type: "task_complete" } }) + "null\n",
    encode({ type: "session_meta" }),
    encode(meta, { type: "turn_context", payload: null }),
    encode(meta, { type: "response_item" }),
    encode(meta, { ...prompt, timestamp: { toString: null } }),
  ]) {
    writeFileSync(codex, damaged)
    const { matches, skipped } = search(query)
    assert.equal(skipped, 1)
    assert.deepEqual(matches.map(hit => hit.excerpt), ["needle claude"])
  }
  writeFileSync(codex, encode(meta, prompt))
  assert.equal(search(query).matches.length, 2)
  for (const invalid of [{ sessionId: {} }, { uuid: [] }]) {
    writeFileSync(file, encode({ ...claude(project, "needle claude"), ...invalid }))
    const { matches, skipped } = search(query)
    assert.equal(skipped, 1)
    assert.deepEqual(matches.map(hit => hit.excerpt), ["needle codex"])
  }
})

test("each ranked turn gets its own excerpt even when duplicates precede the limit", t => {
  const { project, file, search } = fixture(t)
  writeFileSync(file, encode(
    { ...claude(project, "needle oldest"), uuid: "oldest" },
    { ...claude(project, "needle second"), uuid: "second" },
    claude(project, "needle duplicate"),
    claude(project, "needle first"),
  ))
  const { matches } = search({ query: "needle", limit: 2 })
  assert.deepEqual(matches.map(hit => [hit.turn, hit.excerpt]), [
    ["turn", "needle first"], ["second", "needle second"],
  ])
})

test("the reader can skip a transcript moved after stat without hiding errors from the caller", t => {
  const { file } = fixture(t)
  writeFileSync(file, "line\n")
  const stat = statSync(file)
  rmSync(file)
  assert.throws(() => readNew(file, stat, null, assert.fail), { code: "ENOENT" })
  assert.equal(readNew(file, stat, null, assert.fail, { skipMissing: true }), null)
  writeFileSync(file, "line\n")
  const error = Object.assign(new Error("missing dependency"), { code: "ENOENT" })
  assert.throws(() => readNew(file, statSync(file), null, () => { throw error }, { skipMissing: true }), error)
})

test("the reader joins split UTF-8 and resumes at the first unfinished line", t => {
  const { file } = fixture(t)
  const buffer = Buffer.alloc(1 << 20)
  const line = "x".repeat(buffer.length - 1) + "🌿" + "y".repeat(buffer.length)
  const complete = line + "\nnext\n"
  writeFileSync(file, complete + "part")
  const lines = []
  const read = cursor => readNew(file, statSync(file), cursor, text => lines.push(text), { buffer, strict: true })
  const cursor = read(null)
  assert.equal(cursor.offset, Buffer.byteLength(complete))
  assert.deepEqual(lines, [line, "next"])
  appendFileSync(file, "ial\n")
  assert.equal(read(cursor).offset, statSync(file).size)
  assert.deepEqual(lines, [line, "next", "partial"])
})

test("the reader accepts 16 MiB and skips only the oversized line unless strict", t => {
  const { file } = fixture(t)
  const atLimit = Buffer.alloc(16 << 20, 120)
  writeFileSync(file, atLimit)
  appendFileSync(file, "\n")
  appendFileSync(file, atLimit)
  appendFileSync(file, "x\nok\n")
  const lengths = []
  const stat = statSync(file)
  const cursor = readNew(file, stat, null, line => lengths.push(line.length))
  assert.deepEqual(lengths, [atLimit.length, 2])
  assert.equal(cursor.offset, stat.size)
  assert.throws(() => readNew(file, stat, null, () => {}, true), { code: "ERR_TRANSCRIPT_LINE_TOO_LARGE" })
})

test("an oversized assistant reply in another project only skips its own transcript", t => {
  const { project, other, home, file, search } = fixture(t)
  writeFileSync(file, encode(claude(project, "needle")))
  const unrelated = join(home, ".claude/projects/other.jsonl")
  writeFileSync(unrelated, encode(claude(other, "foreign"),
    { type: "assistant", message: { content: "x".repeat(17 << 20) } }))
  const result = search({ query: "needle" })
  assert.equal(result.skipped, 1)
  assert.equal(result.matches.length, 1)
})

test("standalone CLI finds a Codex request once despite replay, ignores inherited prompts and incomplete rows", t => {
  const { project, home, env } = fixture(t)
  const event = payload => ({ type: "event_msg", payload })
  writeFileSync(join(home, "codex/sessions/rollout-user.jsonl"), encode(
    { type: "session_meta", payload: { id: "codex-id", cwd: project } },
    event({ type: "task_started", turn_id: "run" }),
    { ...event({ type: "user_message", message: "needle inherited" }), metadata: { inherited_user_message: true } },
    event({ type: "user_message", message: "needle second" }),
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "needle second" }] } },
    event({ type: "mcp_tool_call_end", call_id: "drop", invocation: { server: "drop", tool: "publish" }, result: { Ok: {} } }),
  ) + '{"type":')
  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url))
  const { matches } = JSON.parse(execFileSync(process.execPath, [cli, "--project", project, "needle"], { env }))
  assert.equal(matches.length, 1)
  assert.equal(matches[0].link, "codex:codex-id")
  assert.equal(matches[0].excerpt, "needle second")
  assert.equal(matches[0].turn, "run")
  assert.equal(matches[0].tools[0].status, "success")
})

test("T3 owns provider copies and only active human turns in the selected project are searchable", t => {
  const { project, other, cache, env, home, file, search } = fixture(t)
  writeFileSync(file, encode(
    claude(project, "needle managed"),
    { ...claude(project, "needle managed too"), sessionId: "second" },
    { ...claude(project, "independent"), sessionId: "local" },
  ))
  assert.equal(search({ query: "managed" }).matches.length, 2)
  writeFileSync(join(home, "t3/userdata/environment-id"), "env")
  const db = new DatabaseSync(join(home, "t3/userdata/statev2.sqlite"))
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE projection_projects(project_id,workspace_root,deleted_at,archived_at);
    CREATE TABLE orchestration_v2_projection_threads(thread_id,project_id,updated_at,deleted_at,archived_at,payload_json);
    CREATE TABLE orchestration_v2_projection_messages(message_id,thread_id,run_id,role,created_at,updated_at,streaming,payload_json);
    CREATE TABLE orchestration_v2_projection_turn_items(thread_id,run_id,turn_item_id,ordinal,type,status,updated_at,payload_json);
    CREATE TABLE orchestration_v2_projection_provider_threads(payload_json);
    INSERT INTO orchestration_v2_projection_provider_threads VALUES ('{"nativeThreadRef":{"nativeId":"native"}}');
    INSERT INTO orchestration_v2_projection_provider_threads VALUES ('{"nativeThreadRef":{"nativeId":"second"}}');
    INSERT INTO orchestration_v2_projection_threads VALUES ('mcp:t','a','now',NULL,NULL,'{}');
  `)
  db.prepare("INSERT INTO projection_projects VALUES('a',?,NULL,NULL)").run(project)
  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES ('side','a','now',NULL,NULL,?)").run(JSON.stringify({ worktreePath: other }))
  db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES('side-msg','side','side-run','user',?,1,0,?)")
    .run(timestamp, JSON.stringify({ createdBy: "user", text: "needle branch" }))
  for (const [id, input] of Object.entries({
    first: { createdBy: "user", text: "needle one" },
    second: { createdBy: "user", text: "needle two" },
    attachment: { createdBy: "user", text: "[User attached one or more files without additional text. needle]" },
    bot: { createdBy: "agent", text: "needle bot" },
    wake: { createdBy: "user", text: "needle wake", notification: true },
  })) db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES(?,'mcp:t','run','user',?,1,0,?)").run(id, timestamp, JSON.stringify(input))
  const tool = db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES('mcp:t','run',?,?,'dynamic_tool','completed',1,?)")
  for (let i = 0; i <= 25; i++)
    tool.run(String(i), i, JSON.stringify({ toolName: i ? "mcp__drop__tool" + i : "unrecognized" }))
  const prompts = []
  scanT3(home, new Set([project]), (_, __, read) => read(prompt => prompts.push(prompt)), { search: true, dir: env.T3CODE_HOME })
  assert.deepEqual(prompts.map(p => p.steps.length), [20, 20])
  assert.equal(prompts[0].steps.at(-1).tool, "tool20")
  const query = { query: "needle" }
  db.exec("UPDATE orchestration_v2_projection_messages SET streaming = 1 WHERE message_id='first'")
  assert.deepEqual(search(query).matches.map(hit => hit.event), ["second"])
  assert.equal(search({ query: "independent" }).matches[0].link, "claude:local")
  db.exec("UPDATE orchestration_v2_projection_messages SET streaming = 0 WHERE message_id='first'")
  const { matches } = search(query)
  assert.deepEqual(matches.map(hit => hit.event), ["second", "first"])
  assert.equal(matches[0].link, "t3-thread://v2/env/mcp%3At")
  // A copied projection can have identical revisions but different prompts.
  const alternate = join(home, "alternate")
  mkdirSync(join(alternate, "userdata"), { recursive: true })
  const copy = join(alternate, "userdata/statev2.sqlite")
  copyFileSync(join(home, "t3/userdata/statev2.sqlite"), copy)
  writeFileSync(join(alternate, "userdata/environment-id"), "alternate")
  const projection = new DatabaseSync(copy)
  projection.exec("UPDATE orchestration_v2_projection_messages SET payload_json = json_set(payload_json, '$.text', 'replacement') WHERE message_id='first'")
  projection.close()
  const switched = sessionSearch({ project, home, cache, env: { ...env, T3CODE_HOME: alternate } })
  assert.deepEqual(switched(query).matches.map(hit => hit.event), ["second"])
  assert.equal(switched({ query: "replacement" }).matches[0].link, "t3-thread://v2/alternate/mcp%3At")
  assert.deepEqual(search(query).matches, matches)
  const local = new DatabaseSync(join(cache, readdirSync(cache)[0]), { readOnly: true })
  assert.equal(local.prepare("SELECT count(*) AS n FROM prompts WHERE prompts MATCH 'managed'").get().n, 0)
  local.close()
  const side = sessionSearch({ project: other, home, cache, env })
  assert.deepEqual(side(query).matches.map(hit => hit.event), ["side-msg"])
  assert.equal(search({ ...query, limit: 1 }).matches.length, 1)
  db.exec("DELETE FROM orchestration_v2_projection_messages WHERE message_id='first'")
  assert.equal(search(query).matches.length, 1)
  db.exec("UPDATE orchestration_v2_projection_threads SET archived_at = 'later'")
  assert.deepEqual(search(query).matches, [])
  db.exec("UPDATE orchestration_v2_projection_threads SET archived_at = NULL, payload_json = '{\"lineage\":{\"workflowStep\":true}}'")
  assert.deepEqual(search(query).matches, [])
  rmSync(join(home, "t3/userdata/statev2.sqlite"))
  assert.deepEqual(search(query).matches, [])
  writeFileSync(file, encode(claude(project, "needle managed after offline edit")))
  assert.deepEqual(search(query).matches, [])
})

test("transcript extraction ignores non-MCP tool records while preserving MCP outcomes and multi-block semantics", t => {
  const { project, home, file, search } = fixture(t)
  writeFileSync(file, encode(
    claude(project, "needle mixed claude"),
    { type: "assistant", sessionId: "native", cwd: project, message: { content: [
      { type: "tool_use", id: "read-1", name: "Read", input: { file_path: "/large.txt" } },
      { type: "tool_use", id: "mcp-1", name: "mcp__drop__publish", input: { body: "secret-input" } },
      { type: "tool_use", id: "mcp-2", name: "mcp__drop__read", input: { id: "abc" } },
    ] } },
    { type: "user", sessionId: "native", cwd: project, toolUseResult: { isError: true }, message: { content: [
      { type: "tool_result", tool_use_id: "read-1", content: "huge built-in output" },
      { type: "tool_result", tool_use_id: "mcp-1", content: JSON.stringify({ id: "d1", version: 1 }) },
    ] } },
    { type: "user", sessionId: "native", cwd: project, toolUseResult: { isError: true }, message: { content: [
      { type: "tool_result", tool_use_id: "mcp-2", content: "ok" },
    ] } },
  ))
  const codex = join(home, "codex/sessions/rollout-mixed.jsonl")
  writeFileSync(codex, encode(
    { type: "session_meta", payload: { id: "codex-mixed", cwd: project } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
    { type: "event_msg", payload: { type: "user_message", message: "needle mixed codex" } },
    { type: "response_item", payload: { type: "function_call", call_id: "sh-1", name: "exec_command", arguments: "{}" } },
    { type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", id: "sh-1", output: "big" } } },
    { type: "response_item", payload: { type: "function_call", call_id: "mc-1", namespace: "mcp__drop", name: "read", arguments: "{}" } },
    { type: "event_msg", payload: { type: "item_completed", item: { type: "McpToolCall", id: "mc-1", server: "drop", tool: "read", status: "completed" } } },
    { type: "event_msg", payload: { type: "task_complete" } },
  ))
  const { matches } = search({ query: "needle mixed" })
  const byLink = new Map(matches.map(m => [m.link, m.tools]))
  // Multi-block tool_result does not apply row.toolUseResult (mcp-1 stays success),
  // whereas single-block tool_result does (mcp-2 becomes failure).
  assert.deepEqual(byLink.get("claude:native"), [
    { server: "drop", tool: "publish", status: "success" },
    { server: "drop", tool: "read", status: "failure" },
  ])
  assert.deepEqual(byLink.get("codex:codex-mixed"), [
    { server: "drop", tool: "read", status: "success" },
  ])
})

test("scanT3 uses T3's workspace and worktree indexes, avoids duplicates, and falls back without indexes", t => {
  const { project, other, env, home } = fixture(t)
  const unrelated = join(home, "unrelated")
  mkdirSync(unrelated, { recursive: true })
  writeFileSync(join(home, "t3/userdata/environment-id"), "env")
  const dbPath = join(home, "t3/userdata/statev2.sqlite")
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, deleted_at TEXT, archived_at TEXT);
    CREATE INDEX idx_projection_projects_workspace_root_deleted_at ON projection_projects(workspace_root, deleted_at);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, archived_at TEXT, payload_json TEXT NOT NULL);
    CREATE INDEX orchestration_v2_projection_threads_project_settled_idx ON orchestration_v2_projection_threads(project_id, deleted_at, archived_at, thread_id);
    CREATE INDEX orchestration_v2_projection_threads_worktree_lookup_idx ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END,
      project_id, thread_id, archived_at
    ) WHERE deleted_at IS NULL AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END IS NOT NULL;
    CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, role TEXT, created_at TEXT, updated_at TEXT, streaming INTEGER, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, ordinal INTEGER, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT);
  `)
  db.prepare("INSERT INTO projection_projects VALUES ('p1', ?, NULL, NULL), ('p2', ?, NULL, NULL)").run(project, unrelated)
  const insT = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, 'now', NULL, NULL, ?)")
  insT.run("t-main", "p1", "{}")
  insT.run("t-wt", "p1", JSON.stringify({ worktreePath: other }))
  insT.run("t-same-wt", "p1", JSON.stringify({ worktreePath: project }))
  insT.run("t-broken-other", "p2", "{broken")

  const details = db.prepare("EXPLAIN QUERY PLAN " + T3_SEARCH_THREADS).all(JSON.stringify([project])).map(row => row.detail)
  assert.equal(details.filter(d => /^SCAN (?:[pt]|projection_projects|orchestration_v2_projection_threads)$/.test(d)).length, 0, details.join(" | "))
  assert.ok(details.some(d => d.includes("idx_projection_projects_workspace_root_deleted_at")), details.join(" | "))
  assert.ok(details.some(d => d.includes("orchestration_v2_projection_threads_worktree_lookup_idx")), details.join(" | "))

  const idsFor = folders => {
    const ids = []
    scanT3(home, new Set(folders), id => ids.push(id), { search: true, dir: env.T3CODE_HOME })
    return ids.sort()
  }
  assert.deepEqual(idsFor([project]), ["t-main", "t-same-wt"])
  assert.deepEqual(idsFor([other]), ["t-wt"])
  assert.deepEqual(idsFor([project, other]), ["t-main", "t-same-wt", "t-wt"])

  // Without T3's indexes, the same query still returns exact results and skips broken JSON in unrelated projects.
  db.exec(`
    DROP INDEX idx_projection_projects_workspace_root_deleted_at;
    DROP INDEX orchestration_v2_projection_threads_project_settled_idx;
    DROP INDEX orchestration_v2_projection_threads_worktree_lookup_idx;
  `)
  assert.deepEqual(idsFor([project]), ["t-main", "t-same-wt"])
  assert.deepEqual(idsFor([other]), ["t-wt"])
  assert.deepEqual(idsFor([project, other]), ["t-main", "t-same-wt", "t-wt"])
})

test("T3_SEARCH_THREADS and non-search scanT3 drive from projection_projects even with nullable worktree_lookup_idx and ANALYZE", t => {
  const { project, other, env, home } = fixture(t)
  writeFileSync(join(home, "t3/userdata/environment-id"), "env")
  const dbPath = join(home, "t3/userdata/statev2.sqlite")
  const db = new DatabaseSync(dbPath)
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, deleted_at TEXT, archived_at TEXT);
    CREATE INDEX idx_projection_projects_workspace_root_deleted_at ON projection_projects(workspace_root, deleted_at);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, archived_at TEXT, payload_json TEXT NOT NULL);
    CREATE INDEX orchestration_v2_projection_threads_project_settled_idx ON orchestration_v2_projection_threads(project_id, deleted_at, archived_at, thread_id);
    CREATE INDEX orchestration_v2_projection_threads_worktree_lookup_idx ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END,
      project_id, thread_id, archived_at
    ) WHERE deleted_at IS NULL;
    CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, role TEXT, created_at TEXT, updated_at TEXT, streaming INTEGER, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, ordinal INTEGER, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT);
  `)
  const insP = db.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL)")
  const insT = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, 'now', ?, ?, ?)")
  db.exec("BEGIN")
  insP.run("p-target", project)
  for (let i = 0; i < 49; i++) insP.run(`p-other-${i}`, join(home, `unrelated-${i}`))
  // Skew cardinality with 1,500 non-worktree threads and 500 worktree threads across unrelated projects.
  for (let i = 0; i < 1500; i++) {
    insT.run(`t-unrel-main-${i}`, `p-other-${i % 49}`, null, null, "{}")
  }
  for (let i = 0; i < 500; i++) {
    insT.run(`t-unrel-wt-${i}`, `p-other-${i % 49}`, null, null, JSON.stringify({ worktreePath: join(home, `wt-unrel-${i % 20}`) }))
  }
  insT.run("t-target-main-1", "p-target", null, null, "{}")
  insT.run("t-target-main-2", "p-target", null, null, "{}")
  insT.run("t-target-archived", "p-target", null, "2026-01-01", "{}")
  insT.run("t-target-deleted", "p-target", "2026-01-01", null, "{}")
  insT.run("t-target-wt", "p-target", null, null, JSON.stringify({ worktreePath: other }))
  insT.run("t-foreign-wt-to-target", "p-other-0", null, null, JSON.stringify({ worktreePath: project }))
  db.exec("COMMIT")

  // Before ANALYZE, CROSS JOIN forces SQLite to drive from p via workspace_root index -> t by project_id=?
  // instead of scanning 95% of orchestration_v2_projection_threads via worktree_lookup_idx (<expr>=?).
  const preAnalyzePlan = db.prepare("EXPLAIN QUERY PLAN " + T3_SEARCH_THREADS).all(JSON.stringify([project])).map(row => row.detail)
  const preLeft = preAnalyzePlan.slice(0, preAnalyzePlan.indexOf("UNION ALL"))
  const prePIdx = preLeft.findIndex(d => d.includes("SEARCH p USING INDEX idx_projection_projects_workspace_root_deleted_at"))
  const preTIdx = preLeft.findIndex(d => d.includes("SEARCH t USING INDEX") && d.includes("project_id=?"))
  assert.ok(prePIdx !== -1 && preTIdx !== -1 && prePIdx < preTIdx, `expected p index search to drive before t(project_id=?): ${preLeft.join(" | ")}`)

  // After ANALYZE, p still drives the first branch before t via project_id=? (never scanning t).
  db.exec("ANALYZE")
  const postAnalyzePlan = db.prepare("EXPLAIN QUERY PLAN " + T3_SEARCH_THREADS).all(JSON.stringify([project])).map(row => row.detail)
  const postLeft = postAnalyzePlan.slice(0, postAnalyzePlan.indexOf("UNION ALL"))
  const postPIdx = postLeft.findIndex(d => /^(?:SEARCH|SCAN) p\b/.test(d))
  const postTIdx = postLeft.findIndex(d => d.includes("SEARCH t USING INDEX") && d.includes("project_id=?"))
  assert.ok(postPIdx !== -1 && postTIdx !== -1 && postPIdx < postTIdx, `expected p to drive before t(project_id=?) after ANALYZE: ${postLeft.join(" | ")}`)

  const scanIds = (folders, search) => {
    const ids = []
    scanT3(home, new Set(folders), id => ids.push(id), { search, dir: env.T3CODE_HOME })
    return ids.sort()
  }
  const indexedSearchProject = scanIds([project], true)
  const indexedSearchOther = scanIds([other], true)
  const indexedSearchBoth = scanIds([project, other], true)
  const indexedNonSearchProject = scanIds([project], false)

  assert.deepEqual(indexedSearchProject, ["t-foreign-wt-to-target", "t-target-main-1", "t-target-main-2"])
  assert.deepEqual(indexedSearchOther, ["t-target-wt"])
  assert.deepEqual(indexedSearchBoth, ["t-foreign-wt-to-target", "t-target-main-1", "t-target-main-2", "t-target-wt"])
  assert.deepEqual(indexedNonSearchProject, ["t-target-archived", "t-target-main-1", "t-target-main-2", "t-target-wt"])

  db.exec(`
    DROP INDEX idx_projection_projects_workspace_root_deleted_at;
    DROP INDEX orchestration_v2_projection_threads_project_settled_idx;
    DROP INDEX orchestration_v2_projection_threads_worktree_lookup_idx;
  `)
  assert.deepEqual(scanIds([project], true), indexedSearchProject)
  assert.deepEqual(scanIds([other], true), indexedSearchOther)
  assert.deepEqual(scanIds([project, other], true), indexedSearchBoth)
  assert.deepEqual(scanIds([project], false), indexedNonSearchProject)
})

test("scanT3 reads tool calls through thread_type_idx and keeps their order without it", t => {
  const { project, home } = fixture(t)
  const db = new DatabaseSync(join(home, "t3/userdata/statev2.sqlite"))
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, deleted_at TEXT, archived_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, archived_at TEXT, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, role TEXT, created_at TEXT, updated_at TEXT, streaming INTEGER, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, ordinal INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
    CREATE INDEX orchestration_v2_projection_turn_items_thread_ordinal_idx ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id);
    CREATE INDEX orchestration_v2_projection_turn_items_thread_type_idx ON orchestration_v2_projection_turn_items(thread_id, type, status);
    INSERT INTO orchestration_v2_projection_threads VALUES ('t1', 'p1', 'now', NULL, NULL, '{}');
  `)
  db.prepare("INSERT INTO projection_projects VALUES ('p1', ?, NULL, NULL)").run(project)
  const item = db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, 't1', NULL, ?, ?, ?, ?, ?)")
  // Out of order, with two calls per ordinal and mixed statuses, so neither insertion nor index order gives the answer.
  const calls = Array.from({ length: 40 }, (_, i) => ({ id: `call-${String((i * 17) % 40).padStart(2, "0")}`, ordinal: (i * 7) % 20 }))
  for (const [i, { id, ordinal }] of calls.entries()) {
    item.run(id, ordinal, "dynamic_tool", i % 3 ? "completed" : "failed", timestamp, JSON.stringify({ toolName: "mcp__drop__" + id }))
    item.run("text-" + id, ordinal, "assistant_message", "completed", timestamp, "{}")
  }
  const expected = calls.sort((a, b) => a.ordinal - b.ordinal || (a.id < b.id ? -1 : 1)).map(call => call.id)

  const scan = () => {
    const events = [], sql = []
    const spy = { exec: text => db.exec(text), prepare: text => { sql.push(text); return db.prepare(text) } }
    scanT3(home, new Set([project]), (_, __, read) => read(group => events.push(group.eventId)), { db: spy })
    const items = sql.find(text => text.includes("payload_json") && text.includes("projection_turn_items"))
    return { events, plan: db.prepare("EXPLAIN QUERY PLAN " + items).all("t1").map(row => row.detail).join(" | ") }
  }
  const indexed = scan()
  assert.match(indexed.plan, /USING INDEX orchestration_v2_projection_turn_items_thread_type_idx \(thread_id=\? AND type=\?\)/)
  assert.deepEqual(indexed.events, expected)

  for (const index of ["thread_type_idx", "thread_ordinal_idx"]) {
    db.exec("DROP INDEX orchestration_v2_projection_turn_items_" + index)
    const { events, plan } = scan()
    assert.doesNotMatch(plan, /thread_type_idx/)
    assert.deepEqual(events, expected, plan)
  }
})

test("Claude search finds cwd changes regardless of launch directory", t => {
  const { home, project, cache, env } = fixture(t)
  const encodeDir = p => p.replace(/[^a-zA-Z0-9]/g, "-")
  const claudeRoot = join(home, ".claude/projects")
  const targetDir = join(claudeRoot, encodeDir(project))
  const ancestorDir = join(claudeRoot, encodeDir(home))
  const descendantDir = join(claudeRoot, encodeDir(join(project, "packages/app")))
  const nonStandardDir = join(claudeRoot, "legacy_bundle")
  const truncatedDir = join(claudeRoot, "-" + "a".repeat(195))
  const unrelatedBase = join(home, "unrelated")
  const linkProject = join(home, "demo-link")
  symlinkSync(project, linkProject)
  for (const d of [targetDir, ancestorDir, descendantDir, nonStandardDir, truncatedDir]) mkdirSync(d, { recursive: true })
  writeFileSync(join(targetDir, "direct.jsonl"), encode({ ...claude(project, "needle direct"), sessionId: "s-direct" }))
  writeFileSync(join(ancestorDir, "parent.jsonl"), encode({ ...claude(home, "parent"), sessionId: "s-ancestor" }, { ...claude(project, "needle ancestor"), sessionId: "s-ancestor" }))
  writeFileSync(join(descendantDir, "child.jsonl"), encode({ ...claude(join(project, "packages/app"), "child"), sessionId: "s-descendant" }, { ...claude(project, "needle descendant"), sessionId: "s-descendant" }))
  writeFileSync(join(nonStandardDir, "ns.jsonl"), encode({ ...claude(project, "needle nonstandard"), sessionId: "s-nonstandard" }))
  writeFileSync(join(truncatedDir, "tr.jsonl"), encode({ ...claude(project, "needle truncated"), sessionId: "s-truncated" }))
  // Unrelated transcripts should not need JSON parsing.
  const unrelatedDirs = []
  for (let i = 0; i < 20; i++) {
    const dir = join(claudeRoot, encodeDir(`${unrelatedBase}-${i}`))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "s.jsonl"), encode(claude(`${unrelatedBase}-${i}`, "needle unrelated")))
    unrelatedDirs.push(dir)
  }
  // A session launched elsewhere can switch into this project.
  writeFileSync(join(unrelatedDirs[0], "cd-into-project.jsonl"), encode(
    { ...claude(`${unrelatedBase}-0`, "start elsewhere"), sessionId: "s-cross" },
    { ...claude(project, "needle cross workflow"), sessionId: "s-cross" },
  ))

  const parse = JSON.parse
  const mock = t.mock.method(JSON, "parse", (text, ...args) => parse(text, ...args))
  const search = sessionSearch({ project: project + "/", home, cache, env })
  const { matches } = search({ query: "needle" })
  assert.deepEqual(
    matches.map(m => m.excerpt).sort(),
    ["needle ancestor", "needle cross workflow", "needle descendant", "needle direct", "needle nonstandard", "needle truncated"],
  )
  assert.equal(mock.mock.calls.some(call => String(call.arguments[0]).includes("needle unrelated")), false)
  mock.mock.restore()

  // Searching via symlinked project path still finds sessions stored under the realpath directory.
  const symlinkMatches = sessionSearch({ project: linkProject, home, cache: join(home, "cache2"), env })({ query: "needle" }).matches
  assert.equal(symlinkMatches.some(m => m.excerpt === "needle direct"), false)
  writeFileSync(join(targetDir, "via-link.jsonl"), encode(claude(linkProject, "needle symlink")))
  const foundLink = sessionSearch({ project: linkProject, home, cache: join(home, "cache3"), env })({ query: "needle symlink" }).matches
  assert.equal(foundLink.length, 1)

  // Non-search workflow scans walk all Claude dirs so cross-project cd turns are never missed.
  const workflowPrompts = []
  scanTranscripts(home, "claude", new Set([project]), (_p, _r, read) => read(turn => {
    if (turn.prompt) workflowPrompts.push(turn.prompt)
  }), false, { env })
  assert.ok(workflowPrompts.includes("needle cross workflow"), `missing cross-project workflow turn: ${workflowPrompts.join(", ")}`)
})

test("Codex search prefilter skips unrelated rollouts while catching turn_context switches, Unicode escapes, oversized lines and keeping workflows strict", t => {
  const { home, project, other, env, search } = fixture(t)
  const codexRoot = join(home, "codex/sessions")
  const unrelatedRollout = join(codexRoot, "rollout-unrelated.jsonl")
  const switchRollout = join(codexRoot, "rollout-switch.jsonl")
  const unrelatedRows = [
    { type: "session_meta", payload: { id: "u1", cwd: other } },
    ...Array.from({ length: 40 }, (_, i) => ({ type: "event_msg", payload: { type: "user_message", message: `unrelated ${i}` } })),
  ]
  writeFileSync(unrelatedRollout, encode(...unrelatedRows))
  writeFileSync(switchRollout, encode(
    { type: "session_meta", payload: { id: "s-switch", cwd: other } },
    { type: "turn_context", payload: { cwd: project } },
    { type: "event_msg", payload: { type: "user_message", message: "needle switched" } },
  ))

  let parses = 0
  const origParse = JSON.parse
  const parseMock = t.mock.method(JSON, "parse", (...args) => {
    parses++
    return origParse(...args)
  })
  try {
    const { matches, skipped } = search({ query: "needle" })
    assert.equal(skipped, 0)
    assert.deepEqual(matches.map(m => m.excerpt), ["needle switched"])
    // Unrelated rollout parses only line 1 (session_meta) instead of all 41 lines.
    assert.ok(parses < 25, `expected prefilter to avoid parsing 40 unrelated lines, got ${parses} JSON.parse calls`)
  } finally {
    parseMock.mock.restore()
  }

  // Codex rollouts encoding non-ASCII paths via \uXXXX (in session_meta or turn_context) or \/ are still found.
  const cafe = join(home, "café")
  mkdirSync(cafe, { recursive: true })
  const escapedCafe = JSON.stringify(cafe).replace("é", "\\u00e9")
  const slashEscapedCafe = JSON.stringify(cafe).replaceAll("/", "\\/")
  const unicodeMeta = join(codexRoot, "rollout-unicode-meta.jsonl")
  const unicodeTurn = join(codexRoot, "rollout-unicode-turn.jsonl")
  const slashTurn = join(codexRoot, "rollout-slash-turn.jsonl")
  writeFileSync(unicodeMeta, [
    `{"timestamp":"${timestamp}","type":"session_meta","payload":{"id":"u-meta","cwd":${escapedCafe}}}`,
    JSON.stringify({ timestamp, type: "event_msg", payload: { type: "user_message", message: "needle cafe meta" } }),
  ].join("\n") + "\n")
  writeFileSync(unicodeTurn, [
    JSON.stringify({ timestamp, type: "session_meta", payload: { id: "u-turn", cwd: other } }),
    `{"timestamp":"${timestamp}","type":"turn_context","payload":{"cwd":${escapedCafe}}}`,
    JSON.stringify({ timestamp, type: "event_msg", payload: { type: "user_message", message: "needle cafe turn" } }),
  ].join("\n") + "\n")
  writeFileSync(slashTurn, [
    JSON.stringify({ timestamp, type: "session_meta", payload: { id: "u-slash", cwd: other } }),
    `{"timestamp":"${timestamp}","type":"turn_context","payload":{"cwd":${slashEscapedCafe}}}`,
    JSON.stringify({ timestamp, type: "event_msg", payload: { type: "user_message", message: "needle cafe slash" } }),
  ].join("\n") + "\n")
  const cafeSearch = sessionSearch({ project: cafe, home, cache: join(home, "cache-cafe"), env })
  assert.deepEqual(
    cafeSearch({ query: "needle cafe" }).matches.map(m => m.excerpt).sort(),
    ["needle cafe meta", "needle cafe slash", "needle cafe turn"],
  )
  for (const f of [unicodeMeta, unicodeTurn, slashTurn]) rmSync(f)

  // An oversized line in an unrelated Codex rollout is still detected and counted as skipped.
  const oversizedRollout = join(codexRoot, "rollout-oversized.jsonl")
  writeFileSync(oversizedRollout, encode(
    { type: "session_meta", payload: { id: "u-big", cwd: other } },
    { type: "event_msg", payload: { type: "user_message", message: "x".repeat(17 << 20) } },
  ))
  const withOversized = search({ query: "needle" })
  assert.equal(withOversized.skipped, 1)
  assert.deepEqual(withOversized.matches.map(m => m.excerpt), ["needle switched"])
  rmSync(oversizedRollout)

  // Non-search workflow scans stay strict and throw on corrupt lines in unrelated rollouts.
  appendFileSync(unrelatedRollout, "not-json\n")
  assert.throws(() => scanTranscripts(home, "codex", new Set([project]), (_p, _r, read) => read(() => {}), false, { env }), SyntaxError)
})

test("warm sessionSearch skips T3 scans and write locks when unchanged and catches same-ms in-place UPDATEs in DELETE and WAL modes", t => {
  for (const journalMode of ["DELETE", "WAL"]) {
    const { project, cache, home, search } = fixture(t)
    writeFileSync(join(home, "t3/userdata/environment-id"), "env")
    const t3Path = join(home, "t3/userdata/statev2.sqlite")
    const t3Db = new DatabaseSync(t3Path)
    t.after(() => t3Db.close())
    t3Db.exec(`
      PRAGMA journal_mode = ${journalMode};
      CREATE TABLE projection_projects(project_id TEXT PRIMARY KEY, workspace_root TEXT, deleted_at TEXT, archived_at TEXT);
      CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY, project_id TEXT, updated_at TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_messages(message_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, role TEXT, created_at TEXT, updated_at TEXT, streaming INTEGER, payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_turn_items(turn_item_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, ordinal INTEGER, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_provider_threads(payload_json TEXT);
    `)
    t3Db.prepare("INSERT INTO projection_projects VALUES ('p1', ?, NULL, NULL)").run(project)
    t3Db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES ('t1', 'p1', '2026-10-22T11:15:00.000Z', NULL, NULL, '{}')").run()
    t3Db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES ('m1', 't1', 'r1', 'user', ?, '2026-10-22T11:15:00.000Z', 0, ?)")
      .run(timestamp, JSON.stringify({ createdBy: "user", text: "needle initial" }))
    t3Db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES ('i1', 't1', 'r1', 1, 'dynamic_tool', 'running', '2026-10-22T11:15:00.000Z', ?)")
      .run(JSON.stringify({ toolName: "mcp__drop__publish" }))

    const first = search({ query: "needle" })
    assert.equal(first.matches.length, 1, journalMode)
    assert.equal(first.matches[0].excerpt, "needle initial")
    assert.equal(first.matches[0].tools[0].status, "unknown")

    // Hold a shared read transaction on the cache DB: a warm search must not acquire BEGIN IMMEDIATE.
    const cachePath = join(cache, readdirSync(cache)[0])
    const cacheReader = new DatabaseSync(cachePath)
    t.after(() => cacheReader.close())
    assert.ok(cacheReader.prepare("SELECT at FROM store_maintenance").get().at)
    const versionStmt = cacheReader.prepare("PRAGMA data_version")
    const beforeVersion = versionStmt.get()
    cacheReader.exec("BEGIN")
    cacheReader.prepare("SELECT count(*) FROM inputs").get()
    try {
      const warm = search({ query: "needle" })
      assert.deepEqual(warm, first, `warm search should succeed read-only in ${journalMode}`)
    } finally {
      cacheReader.exec("COMMIT")
    }
    assert.deepEqual(versionStmt.get(), beforeVersion, `cache data_version must not bump on warm search (${journalMode})`)

    // A later message masks an earlier edit in MAX(updated_at) and length summaries.
    t3Db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES ('m2', 't1', 'r2', 'user', ?, '2026-10-22T11:16:00.000Z', 0, ?)")
      .run(timestamp, JSON.stringify({ createdBy: "user", text: "later" }))
    assert.equal(search({ query: "needle" }).matches[0].excerpt, "needle initial")

    // Same-ms in-place UPDATE on turn_items status and message text must be detected immediately.
    t3Db.exec("UPDATE orchestration_v2_projection_turn_items SET status = 'completed', updated_at = '2026-10-22T11:15:00.001Z' WHERE turn_item_id = 'i1'")
    const afterTool = search({ query: "needle" })
    assert.equal(afterTool.matches[0].tools[0].status, "success", `tool status update in ${journalMode}`)

    t3Db.prepare("UPDATE orchestration_v2_projection_messages SET updated_at = '2026-10-22T11:15:00.002Z', payload_json = ? WHERE message_id = 'm1'")
      .run(JSON.stringify({ createdBy: "user", text: "needle revised" }))
    const afterMsg = search({ query: "needle" })
    assert.equal(afterMsg.matches[0].excerpt, "needle revised", `message update in ${journalMode}`)
  }
})

test("projectPrefilter skips unrelated files with ANSI \\u001b and \\/ escapes while catching escaped cwd across 1 MiB chunk boundaries", t => {
  const { home, other, env, search } = fixture(t)
  const ansiPayload = "log: \\u001b[32mOK\\u001b[0m regex: \\/foo\\/bar\\/baz " + "x".repeat(4000)

  // Unrelated Claude and Codex files packed with \u001b and \/ in tool outputs.
  const unrelatedClaude = join(home, ".claude/projects/ansi-unrelated.jsonl")
  const unrelatedCodex = join(home, "codex/sessions/rollout-ansi-unrelated.jsonl")
  const claudeLines = [
    JSON.stringify({ timestamp, type: "user", uuid: "u1", sessionId: "s-ansi-c", cwd: other, message: { content: "needle unrelated" } }),
    ...Array.from({ length: 30 }, (_, i) =>
      `{"timestamp":"${timestamp}","type":"assistant","sessionId":"s-ansi-c","cwd":${JSON.stringify(other)},"message":{"content":"${ansiPayload} ${i}"}}`),
  ]
  writeFileSync(unrelatedClaude, claudeLines.join("\n") + "\n")
  const codexLines = [
    JSON.stringify({ timestamp, type: "session_meta", payload: { id: "s-ansi-x", cwd: other } }),
    ...Array.from({ length: 30 }, (_, i) =>
      `{"timestamp":"${timestamp}","type":"event_msg","payload":{"type":"user_message","message":"${ansiPayload} ${i}"}}`),
  ]
  writeFileSync(unrelatedCodex, codexLines.join("\n") + "\n")

  let parses = 0
  const origParse = JSON.parse
  const parseMock = t.mock.method(JSON, "parse", (...args) => {
    parses++
    return origParse(...args)
  })
  try {
    const res = search({ query: "needle" })
    assert.deepEqual(res, { matches: [], skipped: 0 })
    // Claude skips with 0 JSON.parse calls; Codex parses only line 1 (session_meta).
    assert.equal(parses, 1, `expected exactly 1 JSON.parse call (Codex session_meta), got ${parses}`)
  } finally {
    parseMock.mock.restore()
  }

  // Escaped \u00e9 and \/ inside "cwd" straddling a 1 MiB chunk boundary must still be found.
  const cafe = join(home, "café")
  mkdirSync(cafe, { recursive: true })
  const escapedCafe = JSON.stringify(cafe).replace("é", "\\u00e9")
  const slashCafe = JSON.stringify(cafe).replaceAll("/", "\\/")
  const chunkPad = "a".repeat((1 << 20) - 64)

  const claudeBoundary = join(home, ".claude/projects/boundary-cafe.jsonl")
  writeFileSync(claudeBoundary, [
    JSON.stringify({ timestamp, type: "assistant", sessionId: "b-c", cwd: other, message: { content: chunkPad } }),
    `{"timestamp":"${timestamp}","type":"user","uuid":"bc1","sessionId":"b-c","cwd":${escapedCafe},"message":{"content":"needle boundary claude"}}`,
  ].join("\n") + "\n")

  const codexBoundary = join(home, "codex/sessions/rollout-boundary-cafe.jsonl")
  writeFileSync(codexBoundary, [
    JSON.stringify({ timestamp, type: "session_meta", payload: { id: "b-x", cwd: other } }),
    JSON.stringify({ timestamp, type: "event_msg", payload: { type: "user_message", message: chunkPad } }),
    `{"timestamp":"${timestamp}","type":"turn_context","payload":{"cwd":${slashCafe}}}`,
    JSON.stringify({ timestamp, type: "event_msg", payload: { type: "user_message", message: "needle boundary codex" } }),
  ].join("\n") + "\n")

  const cafeSearch = sessionSearch({ project: cafe, home, cache: join(home, "cache-boundary"), env })
  const found = cafeSearch({ query: "needle boundary" })
  assert.equal(found.skipped, 0)
  assert.deepEqual(
    found.matches.map(m => m.excerpt).sort(),
    ["needle boundary claude", "needle boundary codex"],
  )
})

test("incremental cursor resume matches cold full parse for active Claude and Codex appends without re-reading committed turns", t => {
  const { home, project, cache, env, file, search } = fixture(t)
  const codexFile = join(home, "codex/sessions/rollout-active.jsonl")
  const coldVerify = (query, label) => {
    const coldCache = mkdtempSync(join(home, "cold-"))
    const cold = sessionSearch({ project, home, cache: coldCache, env })
    assert.deepEqual(search(query), cold(query), label)
  }

  // Multi-turn Claude transcript with an open turn that has a pending MCP call.
  const claudeRows = [
    { ...claude(project, "needle alpha one"), uuid: "u1", timestamp: "2026-10-22T11:00:00Z" },
    { type: "assistant", sessionId: "native", cwd: project, timestamp: "2026-10-22T11:00:01Z", message: { content: "x".repeat(4000) } },
    { ...claude(project, "needle alpha two"), uuid: "u2", timestamp: "2026-10-22T11:01:00Z" },
    { type: "assistant", sessionId: "native", cwd: project, timestamp: "2026-10-22T11:01:01Z", message: { content: [{ type: "tool_use", id: "mc1", name: "mcp__drop__publish", input: { body: "secret-claude-in" } }] } },
  ]
  writeFileSync(file, encode(...claudeRows))

  // Multi-turn Codex transcript: completed turn 1 + open turn 2 with pending MCP call.
  const codexRows = [
    { type: "session_meta", timestamp: "2026-10-22T11:00:00Z", payload: { id: "cx1", cwd: project } },
    { type: "event_msg", timestamp: "2026-10-22T11:00:01Z", payload: { type: "task_started", turn_id: "t1" } },
    { type: "event_msg", timestamp: "2026-10-22T11:00:02Z", payload: { type: "user_message", message: "needle beta one" } },
    { type: "event_msg", timestamp: "2026-10-22T11:00:03Z", payload: { type: "task_complete" } },
    { type: "event_msg", timestamp: "2026-10-22T11:02:00Z", payload: { type: "task_started", turn_id: "t2" } },
    { type: "event_msg", timestamp: "2026-10-22T11:02:01Z", payload: { type: "user_message", message: "needle beta two" } },
    { type: "response_item", timestamp: "2026-10-22T11:02:02Z", payload: { type: "function_call", call_id: "cx-mc1", namespace: "mcp__drop", name: "read", arguments: "{}" } },
  ]
  writeFileSync(codexFile, encode(...codexRows))

  coldVerify({ query: "needle" }, "initial index parity")

  // Append late tool_result to open turns in both Claude and Codex.
  appendFileSync(file, encode({
    type: "user", sessionId: "native", cwd: project, timestamp: "2026-10-22T11:01:05Z",
    message: { content: [{ type: "tool_result", tool_use_id: "mc1", is_error: true, content: "secret-claude-out" }] },
  }))
  appendFileSync(codexFile, encode({
    type: "event_msg", timestamp: "2026-10-22T11:02:05Z",
    payload: { type: "item_completed", item: { type: "McpToolCall", id: "cx-mc1", server: "drop", tool: "read", status: "completed" } },
  }))

  // Verify incremental resume did not re-parse turn 1 of either transcript.
  const parsedTexts = []
  const origParse = JSON.parse
  const parseMock = t.mock.method(JSON, "parse", (text, ...args) => {
    parsedTexts.push(String(text))
    return origParse(text, ...args)
  })
  let afterTool
  try {
    afterTool = search({ query: "needle" })
  } finally {
    parseMock.mock.restore()
  }
  assert.equal(parsedTexts.some(s => s.includes("needle alpha one")), false, "Claude turn 1 must not be re-parsed")
  assert.equal(parsedTexts.some(s => s.includes("needle beta one")), false, "Codex turn 1 must not be re-parsed")
  assert.equal(afterTool.matches.find(m => m.turn === "u2").tools[0].status, "failure")
  assert.equal(afterTool.matches.find(m => m.turn === "t2").tools[0].status, "success")
  coldVerify({ query: "needle" }, "after late tool results parity")

  // Close Codex turn 2 and append multi-turn updates to both transcripts, then verify via a fresh search instance (SQLite cursor).
  appendFileSync(file, encode(
    { ...claude(project, "needle alpha three"), uuid: "u3", timestamp: "2026-10-22T11:03:00Z" },
    { ...claude(project, "needle alpha four"), uuid: "u4", timestamp: "2026-10-22T11:04:00Z" },
  ))
  appendFileSync(codexFile, encode(
    { type: "event_msg", timestamp: "2026-10-22T11:02:10Z", payload: { type: "task_complete" } },
    { type: "event_msg", timestamp: "2026-10-22T11:05:00Z", payload: { type: "task_started", turn_id: "t3" } },
    { type: "event_msg", timestamp: "2026-10-22T11:05:01Z", payload: { type: "user_message", message: "needle beta three" } },
  ))
  const freshSearch = sessionSearch({ project, home, cache, env })
  const coldCache = mkdtempSync(join(home, "cold-final-"))
  const cold = sessionSearch({ project, home, cache: coldCache, env })
  assert.deepEqual(freshSearch({ query: "needle" }), cold({ query: "needle" }))

  const cachePath = join(cache, readdirSync(cache)[0])
  assert.doesNotMatch(readFileSync(cachePath, "latin1"), /secret-claude-in|secret-claude-out/)
})

test("skipped non-matching transcripts scan only appended tails and transition cleanly to full index when a project line arrives", t => {
  const { home, project, other, cache, search } = fixture(t)
  const foreignProject = join(home, "secret-foreign-workspace")
  mkdirSync(foreignProject, { recursive: true })
  const claudeOther = join(home, ".claude/projects/other-active.jsonl")
  const codexOther = join(home, "codex/sessions/rollout-other-active.jsonl")
  const pad = "z".repeat(4000)

  writeFileSync(claudeOther, encode(
    ...Array.from({ length: 20 }, (_, i) => ({
      type: "assistant", sessionId: "fo-c", cwd: foreignProject, message: { content: `${pad} ${i}` },
    })),
  ))
  writeFileSync(codexOther, encode(
    { type: "session_meta", payload: { id: "fo-x", cwd: foreignProject } },
    ...Array.from({ length: 20 }, (_, i) => ({
      type: "event_msg", payload: { type: "user_message", message: `${pad} ${i}` },
    })),
  ))

  assert.deepEqual(search({ query: "needle" }), { matches: [], skipped: 0 })

  // Verify foreign workspace name is not stored anywhere in the cache DB (including skipped cursors).
  const cachePath = join(cache, readdirSync(cache)[0])
  assert.doesNotMatch(readFileSync(cachePath, "latin1"), /secret-foreign-workspace/)

  // Append non-matching lines: must read only the small tail + anchor blocks, not the full ~80 KB files.
  appendFileSync(claudeOther, encode({ type: "assistant", sessionId: "fo-c", cwd: other, message: { content: "still unrelated" } }))
  appendFileSync(codexOther, encode({ type: "event_msg", payload: { type: "user_message", message: "still unrelated codex" } }))

  let bytesRead = 0
  const origReadSync = fs.readSync
  const readMock = t.mock.method(fs, "readSync", (fd, buf, offset, len, pos) => {
    const n = origReadSync(fd, buf, offset, len, pos)
    bytesRead += n
    return n
  })
  syncBuiltinESMExports()
  try {
    assert.deepEqual(search({ query: "needle" }), { matches: [], skipped: 0 })
  } finally {
    readMock.mock.restore()
    syncBuiltinESMExports()
  }
  assert.ok(bytesRead < 20_000, `expected tail-only prefilter reads (<20KB), read ${bytesRead} bytes`)

  // Appending a matching project line transitions both transcripts cleanly to full indexing.
  appendFileSync(claudeOther, encode({ ...claude(project, "needle transitioned claude"), sessionId: "fo-c", uuid: "tr-c" }))
  appendFileSync(codexOther, encode(
    { type: "turn_context", payload: { cwd: project } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "tr-x" } },
    { type: "event_msg", payload: { type: "user_message", message: "needle transitioned codex" } },
  ))
  const afterMatch = search({ query: "needle" })
  assert.equal(afterMatch.skipped, 0)
  assert.deepEqual(
    afterMatch.matches.map(m => m.excerpt).sort(),
    ["needle transitioned claude", "needle transitioned codex"],
  )
  assert.doesNotMatch(readFileSync(cachePath, "latin1"), /secret-foreign-workspace/)

  // A previously skipped file growing past MAX_LINE on append is still caught and counted as skipped.
  const hugeSkip = join(home, ".claude/projects/growing-huge.jsonl")
  writeFileSync(hugeSkip, JSON.stringify({ timestamp, type: "assistant", sessionId: "gh", cwd: other, message: { content: "x".repeat(10 << 20) } }))
  assert.equal(search({ query: "needle" }).skipped, 0)
  appendFileSync(hugeSkip, "y".repeat(7 << 20) + "\n")
  const afterHuge = search({ query: "needle" })
  assert.equal(afterHuge.skipped, 1)
  assert.equal(afterHuge.matches.length, 2)
})

test("cursor invalidation handles truncation, in-place edits, rotation, corrupt EOF appends, and preserves secure-delete", t => {
  const { project, other, cache, file, search } = fixture(t)
  const pad = "p".repeat(1500)
  const buildTranscript = (t1, t2, padChar = "p") => encode(
    { ...claude(project, t1), uuid: "u1", timestamp: "2026-10-22T11:00:00Z" },
    { type: "assistant", sessionId: "native", cwd: project, timestamp: "2026-10-22T11:00:01Z", message: { content: padChar.repeat(pad.length) } },
    { ...claude(project, t2), uuid: "u2", timestamp: "2026-10-22T11:01:00Z" },
  )

  writeFileSync(file, buildTranscript("needle secret-one", "needle secret-two"))
  assert.deepEqual(search({ query: "needle" }).matches.map(m => m.excerpt), ["needle secret-two", "needle secret-one"])
  const cachePath = join(cache, readdirSync(cache)[0])

  // 1a. In-place edit in the head (same inode, same size, before turnStartOffset) falls back to full replay and erases old prompt.
  const edited = buildTranscript("needle edited-one", "needle secret-two")
  assert.equal(Buffer.byteLength(edited), statSync(file).size)
  const fd = fs.openSync(file, "r+")
  try {
    fs.writeSync(fd, Buffer.from(edited), 0, Buffer.byteLength(edited), 0)
  } finally {
    fs.closeSync(fd)
  }
  assert.deepEqual(search({ query: "needle" }).matches.map(m => m.excerpt), ["needle secret-two", "needle edited-one"])
  assert.doesNotMatch(readFileSync(cachePath, "latin1"), /secret-one/)

  // 1b. In-place edit in the tail window right before turnStartOffset (head unchanged) also invalidates the cursor.
  const tailEdited = buildTranscript("needle edited-one", "needle secret-two", "q")
  assert.equal(Buffer.byteLength(tailEdited), statSync(file).size)
  const fd2 = fs.openSync(file, "r+")
  try {
    fs.writeSync(fd2, Buffer.from(tailEdited), 0, Buffer.byteLength(tailEdited), 0)
  } finally {
    fs.closeSync(fd2)
  }
  const tailReads = []
  const origParse = JSON.parse
  const parseMock = t.mock.method(JSON, "parse", (text, ...args) => {
    tailReads.push(String(text))
    return origParse(text, ...args)
  })
  try {
    assert.deepEqual(search({ query: "needle" }).matches.map(m => m.excerpt), ["needle secret-two", "needle edited-one"])
  } finally {
    parseMock.mock.restore()
  }
  assert.equal(tailReads.some(s => s.includes("needle edited-one")), true, "tail mismatch must trigger full replay from byte 0")

  // 2. Truncation below turnStartOffset falls back cleanly and erases turn 2.
  writeFileSync(file, encode({ ...claude(project, "needle edited-one"), uuid: "u1", timestamp: "2026-10-22T11:00:00Z" }))
  assert.deepEqual(search({ query: "needle" }).matches.map(m => m.excerpt), ["needle edited-one"])
  assert.doesNotMatch(readFileSync(cachePath, "latin1"), /secret-two/)

  // 3. Log rotation (new inode via rename) with same or larger size falls back cleanly.
  writeFileSync(file, buildTranscript("needle before-rot", "needle open-rot"))
  assert.equal(search({ query: "needle" }).matches.length, 2)
  const rotated = file + ".next"
  writeFileSync(rotated, buildTranscript("needle after-rot1", "needle after-rot2") + encode({ type: "assistant", sessionId: "native", cwd: project, message: { content: "extra" } }))
  renameSync(rotated, file)
  assert.deepEqual(search({ query: "needle" }).matches.map(m => m.excerpt), ["needle after-rot2", "needle after-rot1"])
  assert.doesNotMatch(readFileSync(cachePath, "latin1"), /before-rot|open-rot/)

  // 4. Corrupt JSON appended at EOF of a multi-turn file erases ALL prior turns and counts skipped = 1.
  appendFileSync(file, "{corrupt json\n")
  assert.deepEqual(search({ query: "needle" }), { matches: [], skipped: 1 })
  assert.doesNotMatch(readFileSync(cachePath, "latin1"), /after-rot1|after-rot2/)

  // 5. Rewriting a matching file to non-matching erases all turns and skips cleanly.
  writeFileSync(file, buildTranscript("needle restored", "needle restored2"))
  assert.equal(search({ query: "needle" }).matches.length, 2)
  writeFileSync(file, encode(claude(other, "needle only-other")))
  assert.deepEqual(search({ query: "needle" }), { matches: [], skipped: 0 })
  assert.doesNotMatch(readFileSync(cachePath, "latin1"), /restored|only-other/)
})

test("legacy pre-migration cache DB without cursor or turn_offset auto-migrates cleanly", t => {
  const { home, project, cache, env, file } = fixture(t)
  writeFileSync(file, encode(
    { ...claude(project, "needle legacy one"), uuid: "u1", timestamp: "2026-10-22T11:00:00Z" },
    { ...claude(project, "needle legacy two"), uuid: "u2", timestamp: "2026-10-22T11:01:00Z" },
  ))

  // First create the DB via search to obtain the exact hashed filename, then recreate it with the legacy schema.
  const firstSearch = sessionSearch({ project, home, cache, env })
  assert.equal(firstSearch({ query: "needle" }).matches.length, 2)
  const cachePath = join(cache, readdirSync(cache)[0])
  rmSync(cachePath)

  const legacy = new DatabaseSync(cachePath)
  legacy.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE inputs(id TEXT PRIMARY KEY, stamp TEXT NOT NULL);
    CREATE TABLE turns(
      id INTEGER PRIMARY KEY, origin TEXT NOT NULL REFERENCES inputs(id) ON DELETE CASCADE,
      source TEXT, session TEXT, turn TEXT, event TEXT, at INTEGER, tools TEXT
    );
    CREATE INDEX origins ON turns(origin);
    CREATE INDEX turns_non_t3_session ON turns(session) WHERE source != 't3';
    CREATE VIRTUAL TABLE prompts USING fts5(prompt, tokenize='unicode61 remove_diacritics 2');
    CREATE TRIGGER forget AFTER DELETE ON turns BEGIN
      DELETE FROM prompts WHERE rowid = old.id;
    END;
    CREATE TABLE managed(digest TEXT PRIMARY KEY);
    INSERT INTO prompts(prompts, rank) VALUES ('secure-delete', 1);
    INSERT INTO inputs VALUES ('stale-input', 'stale-stamp');
    INSERT INTO turns VALUES (1, 'stale-input', 'claude', 'old', 't', '0', 1000, '[]');
    INSERT INTO prompts(rowid, prompt) VALUES (1, 'needle stale');
  `)
  legacy.close()

  // New sessionSearch instance must auto-migrate the legacy DB and support incremental appends afterward.
  const migratedSearch = sessionSearch({ project, home, cache, env })
  const res = migratedSearch({ query: "needle" })
  assert.equal(res.skipped, 0)
  assert.deepEqual(res.matches.map(m => m.excerpt), ["needle legacy two", "needle legacy one"])

  const inspect = new DatabaseSync(cachePath, { readOnly: true })
  t.after(() => inspect.close())
  assert.ok(inspect.prepare("SELECT 1 FROM pragma_table_info('inputs') WHERE name = 'cursor'").get())
  assert.ok(inspect.prepare("SELECT 1 FROM pragma_table_info('turns') WHERE name = 'turn_offset'").get())
  assert.ok(inspect.prepare("SELECT at FROM store_maintenance").get().at)

  // Subsequent append works incrementally on the migrated DB.
  appendFileSync(file, encode({ ...claude(project, "needle legacy three"), uuid: "u3", timestamp: "2026-10-22T11:02:00Z" }))
  assert.deepEqual(migratedSearch({ query: "needle" }).matches.map(m => m.excerpt), [
    "needle legacy three",
    "needle legacy two",
    "needle legacy one",
  ])
})

test("same-size redactions outside both cursor hash windows remove closed prompts", t => {
  const { project, file, search } = fixture(t)
  const padding = { type: "assistant", cwd: project, sessionId: "native", message: { content: "p".repeat(2048) } }
  const original = encode(padding, claude(project, "needle secret"), padding, { ...claude(project, "open"), uuid: "open" })
  writeFileSync(file, original)
  assert.equal(search({ query: "secret" }).matches.length, 1)
  writeFileSync(file, original.replace("secret", "public"))
  fs.utimesSync(file, 1, 1)
  assert.equal(search({ query: "secret" }).matches.length, 0)
  assert.equal(search({ query: "public" }).matches.length, 1)
})

test("assistant-only session metadata cannot persist nested payloads", t => {
  const { project, file, search, cache } = fixture(t)
  writeFileSync(file, encode({ type: "assistant", cwd: project, sessionId: { payload: "nestedSentinel" } }))
  search({ query: "needle" })
  assert.equal(readFileSync(join(cache, readdirSync(cache)[0])).includes("nestedSentinel"), false)
})

test("readNew raw mode delivers zero-copy buffers, joins lines spanning 1 MiB chunks, and enforces MAX_LINE", t => {
  const { file } = fixture(t)
  const chunk = 1 << 20
  const buffer = Buffer.allocUnsafe(chunk)
  const spanning = "a".repeat(chunk - 8) + "🌿" + "b".repeat(2048)
  const content = "short-1\n" + spanning + "\nshort-2\n"
  writeFileSync(file, content + "unfinished")

  const seen = []
  const cursor = readNew(file, statSync(file), null, (buf, start, end, _ctx, lineStart, lineEnd) => {
    assert.ok(Buffer.isBuffer(buf))
    seen.push({ text: buf.toString("utf8", start, end), lineStart, lineEnd })
  }, { buffer, strict: true, raw: true })

  assert.equal(cursor.offset, Buffer.byteLength(content))
  assert.deepEqual(seen.map(x => x.text), ["short-1", spanning, "short-2"])
  assert.equal(seen[0].lineStart, 0)
  assert.equal(seen[1].lineStart, Buffer.byteLength("short-1\n"))
  assert.equal(seen[2].lineEnd, Buffer.byteLength(content))

  // Oversized line enforcement in raw mode matches string mode.
  const hugeFile = file + ".huge"
  writeFileSync(hugeFile, Buffer.alloc((16 << 20) + 1, 120))
  appendFileSync(hugeFile, "\nok\n")
  const rawLens = []
  readNew(hugeFile, statSync(hugeFile), null, (buf, start, end) => rawLens.push(end - start), { raw: true })
  assert.deepEqual(rawLens, [2])
  assert.throws(() => readNew(hugeFile, statSync(hugeFile), null, () => {}, { strict: true, raw: true }), { code: "ERR_TRANSCRIPT_LINE_TOO_LARGE" })
})

test("search raw-buffer fast-path skips large noise lines and falls back on all edge cases while search:false stays strict", t => {
  const { home, project, other, env, file, search } = fixture(t)
  const pad = 'heavy \\"quoted\\" '.repeat(50) // > 800 B
  const codexFile = join(home, "codex/sessions/rollout-fastpath.jsonl")

  // 1. Happy path: large Claude progress, non-MCP assistant, single-tool_result user (with toolUseResult),
  //    and Codex reasoning / function_call_output / custom_tool_call_output / token_count skip JSON.parse.
  writeFileSync(file, encode(
    { ...claude(project, "needle fast-start"), uuid: "u-fast-1", timestamp: "2026-10-22T11:00:00Z" },
    { type: "progress", sessionId: "native", cwd: project, timestamp: "2026-10-22T11:00:01Z", data: { type: "bash_progress", output: pad } },
    { type: "assistant", sessionId: "native", cwd: project, timestamp: "2026-10-22T11:00:02Z", message: { content: [{ type: "tool_use", id: "r1", name: "Read", input: { body: pad } }] } },
    {
      type: "user", sessionId: "native", cwd: project, timestamp: "2026-10-22T11:00:03Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: pad }] },
      toolUseResult: { type: "text", file: { content: pad } },
    },
  ))
  writeFileSync(codexFile, encode(
    { timestamp: "2026-10-22T11:00:00Z", type: "session_meta", payload: { id: "cx-fast", cwd: project } },
    { timestamp: "2026-10-22T11:00:01Z", type: "event_msg", payload: { type: "task_started", turn_id: "t-fast" } },
    { timestamp: "2026-10-22T11:00:02Z", type: "event_msg", payload: { type: "user_message", message: "needle codex-fast" } },
    { timestamp: "2026-10-22T11:00:03Z", type: "response_item", payload: { type: "reasoning", encrypted_content: pad } },
    { timestamp: "2026-10-22T11:00:04Z", type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: pad } },
    { timestamp: "2026-10-22T11:00:05Z", type: "response_item", payload: { type: "custom_tool_call_output", call_id: "c2", output: pad } },
    { timestamp: "2026-10-22T11:00:06Z", type: "event_msg", payload: { type: "token_count", info: { blob: pad } } },
    { timestamp: "2026-10-22T11:00:07Z", type: "event_msg", payload: { type: "task_complete" } },
  ))

  const parsedPayloads = []
  const origParse = JSON.parse
  const parseMock = t.mock.method(JSON, "parse", (text, ...args) => {
    parsedPayloads.push(String(text))
    return origParse(text, ...args)
  })
  let res
  try {
    res = search({ query: "needle" })
  } finally {
    parseMock.mock.restore()
  }
  assert.equal(res.skipped, 0)
  assert.deepEqual(res.matches.map(m => m.excerpt).sort(), ["needle codex-fast", "needle fast-start"])
  assert.equal(parsedPayloads.some(s => s.includes("bash_progress") || s.includes("encrypted_content") || s.includes("custom_tool_call_output") || s.includes("token_count")), false)

  // 2. Edge cases: forkedFrom / entrypoint / isMeta / is_error at middle/end of >512 B lines,
  //    multi-block Claude user (tool_result + text), Claude tool_result while mcpIds.size > 0,
  //    escaped metadata fields (\" / \\ / \uXXXX), and >1 MiB chunk boundary spanning.
  const chunkPad = "c".repeat((1 << 20) + 128)
  const escapedCwd = JSON.stringify(project).replace("/", "\\/")
  const edgeLines = [
    // Line starting a turn with MCP tool call (mcpIds.size > 0).
    JSON.stringify({ timestamp: "2026-10-22T11:10:00Z", ...claude(project, "needle mcp-edge"), uuid: "u-mcp" }),
    JSON.stringify({ timestamp: "2026-10-22T11:10:01Z", type: "assistant", sessionId: "native", cwd: project, message: { content: [{ type: "tool_use", id: "mcp-call-1", name: "mcp__drop__publish", input: { pad } }] } }),
    // Large single tool_result while mcpIds.size > 0 MUST NOT skip, and is_error at end of >512 B line must be recorded.
    JSON.stringify({ timestamp: "2026-10-22T11:10:02Z", type: "user", sessionId: "native", cwd: project, message: { content: [{ type: "tool_result", tool_use_id: "mcp-call-1", content: pad, is_error: true }] } }),
    // forkedFrom in the middle of a >512 B line with a different cwd must NOT switch cwd or flush the turn.
    JSON.stringify({ timestamp: "2026-10-22T11:10:03Z", type: "progress", sessionId: "native", cwd: other, data: pad, forkedFrom: { sessionId: "parent" }, tailPad: pad }),
    // Separate turn followed by multi-block Claude user (tool_result + wake text) >512 B: must fall back and mark actor="automation".
    JSON.stringify({ timestamp: "2026-10-22T11:10:04Z", ...claude(project, "needle wake-turn"), uuid: "u-wake-turn" }),
    JSON.stringify({ timestamp: "2026-10-22T11:10:05Z", type: "user", uuid: "u-multi", sessionId: "native", cwd: project, message: { content: [{ type: "tool_result", tool_use_id: "r2", content: pad }, { type: "text", text: "<task-notification><task-id>t1</task-id><status>completed</status><summary>done</summary></task-notification>" }] }, extra: pad }),
    // isMeta at middle of >512 B line must fall back to JSON.parse and NOT be indexed as a human prompt.
    JSON.stringify({ timestamp: "2026-10-22T11:10:06Z", type: "user", uuid: "u-meta", sessionId: "native", cwd: project, message: { content: [{ type: "tool_result", tool_use_id: "r3", content: pad }, { type: "text", text: "needle meta-hidden" }] }, isMeta: true, tailPad: pad }),
    // Escaped cwd (\/) and escaped sessionId (\u0073) in >512 B line must fall back and switch session/cwd cleanly.
    `{"timestamp":"2026-10-22T11:10:07Z","type":"progress","sessionId":"\\u0073-esc","cwd":${escapedCwd},"data":${JSON.stringify(pad)}}`,
    JSON.stringify({ timestamp: "2026-10-22T11:10:08Z", type: "user", uuid: "u-esc", sessionId: "s-esc", cwd: project, message: { content: "needle escaped-meta" } }),
    // >1 MiB line spanning chunk boundary (progress + user prompt after it).
    JSON.stringify({ timestamp: "2026-10-22T11:10:09Z", type: "progress", sessionId: "s-esc", cwd: project, data: chunkPad }),
    JSON.stringify({ timestamp: "2026-10-22T11:10:10Z", type: "user", uuid: "u-span", sessionId: "s-esc", cwd: project, message: { content: "needle after-1mib-span" } }),
    // entrypoint at end of >512 B record must fall back to JSON.parse.
    JSON.stringify({ timestamp: "2026-10-22T11:10:11Z", type: "user", uuid: "u-ep", sessionId: "s-ep", cwd: project, message: { content: [{ type: "tool_result", tool_use_id: "r4", content: pad }] }, entrypoint: "t3-code" }),
  ]
  writeFileSync(file, edgeLines.join("\n") + "\n")

  const edgeParsed = []
  const edgeMock = t.mock.method(JSON, "parse", (text, ...args) => {
    edgeParsed.push(String(text))
    return origParse(text, ...args)
  })
  let edgeRes
  try {
    edgeRes = search({ query: "needle" })
  } finally {
    edgeMock.mock.restore()
  }
  assert.equal(edgeRes.skipped, 0)
  const byTurn = new Map(edgeRes.matches.map(m => [m.turn, m]))
  assert.equal(byTurn.get("u-mcp")?.tools[0]?.status, "failure", "MCP tool_result while mcpIds.size > 0 with trailing is_error")
  assert.equal(edgeParsed.some(s => s.includes("u-multi")), true, "multi-block tool_result + text must fall back to JSON.parse")
  assert.equal(edgeParsed.some(s => s.includes("u-meta")), true, "isMeta in middle must fall back to JSON.parse")
  assert.equal(edgeParsed.some(s => s.includes("u-ep")), true, "entrypoint at end must fall back to JSON.parse")
  assert.equal(edgeParsed.some(s => s.includes("forkedFrom")), true, "forkedFrom in middle must fall back to JSON.parse")
  assert.equal(byTurn.has("u-meta"), false, "isMeta in middle must not be indexed as human prompt")
  assert.equal(byTurn.get("u-esc")?.link, "claude:s-esc", "escaped sessionId/cwd metadata")
  assert.equal(byTurn.get("u-span")?.excerpt, "needle after-1mib-span", "prompt after >1 MiB spanning line")

  // Also verify multi-block tool_result + wake text sets actor="automation" identically to non-search strict scan.
  const searchTurns = []
  const strictTurns = []
  scanTranscripts(home, "claude", new Set([project]), (_p, _r, read) => read(turn => searchTurns.push(turn)), false, { search: true, env })
  scanTranscripts(home, "claude", new Set([project]), (_p, _r, read) => read(turn => strictTurns.push(turn)), false, { search: false, env })
  assert.equal(searchTurns.find(tr => tr.runId === JSON.stringify(["native", "u-wake-turn"]))?.actor, "automation")
  assert.equal(
    searchTurns.find(tr => tr.runId === JSON.stringify(["native", "u-wake-turn"]))?.actor,
    strictTurns.find(tr => tr.runId === JSON.stringify(["native", "u-wake-turn"]))?.actor,
  )

  // 3. Strict search:false workflow scan must still throw SyntaxError on corrupt >512 B lines,
  //    and search:true must catch truncated >512 B lines as skipped: 1.
  const corruptBig = `{"type":"progress","sessionId":"native","cwd":${JSON.stringify(project)},"timestamp":"2026-10-22T11:20:00Z","data":"${"x".repeat(600)}` // truncated, missing closing quote & brace
  writeFileSync(file, encode(claude(project, "needle before-corrupt")) + corruptBig + "\n")
  assert.equal(search({ query: "needle before-corrupt" }).skipped, 1)
  assert.throws(() => scanTranscripts(home, "claude", new Set([project]), (_p, _r, read) => read(() => {}), false, { env }), SyntaxError)
})

test("excerpts of prompts with a huge word keep their exact text and not the whole prompt", t => {
  setFlagsFromString("--expose-gc")
  const gc = runInNewContext("gc")
  const { project, file, search } = fixture(t)
  const heads = [
    "needle " + "a".repeat(700),
    // The cut at 640 falls inside the emoji and leaves half of it.
    "needle " + "x".repeat(632) + "😀",
    "needle é🔔 " + "ñ".repeat(700),
  ]
  const write = size => {
    const prompts = Array.from({ length: 12 }, (_, i) => heads[i % heads.length] + "X".repeat(size))
    writeFileSync(file, encode(...prompts.map((prompt, i) => ({ ...claude(project, prompt), uuid: "turn" + i }))))
    return prompts.map(prompt => prompt.slice(0, 640)).sort()
  }
  const query = { query: "needle", limit: 50 }
  // One size on each side of the 4,096 characters where excerpts start to be copied.
  for (const size of [3000, 5000, 200_000]) {
    const expected = write(size)
    const excerpts = search(query).matches.map(match => match.excerpt).sort()
    assert.equal(excerpts.length, 12)
    assert.ok(excerpts.every((excerpt, i) => excerpt === expected[i]))
    assert.equal(excerpts.filter(excerpt => excerpt.endsWith("x\ud83d")).length, 4)
  }
  gc()
  const before = process.memoryUsage().heapUsed
  const kept = Array.from({ length: 4 }, () => search(query))
  gc()
  const bytes = process.memoryUsage().heapUsed - before
  assert.equal(kept.flatMap(result => result.matches).length, 48)
  assert.ok(bytes < 1024 * 1024, `48 excerpts keep ${bytes} bytes`)
})
