import { poolResumeMessage } from "@everyplace/ai-recovery"
import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { message } from "../cli/src/recovery.mjs"
import { main } from "../cli/src/main.mjs"
import { collect, sharedSummary, usageCosts } from "../cli/src/usage/index.mjs"

const jsonl = rows => rows.map(row => JSON.stringify(row)).join("\n") + "\n"

test("usage costs keeps actor, run, project and unambiguous PR evidence local across incremental scans", async t => {
  const home = mkdtempSync(join(tmpdir(), "usage-costs-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const data = join(home, "data")
  const where = { home, data }
  const timestamp = new Date(Date.now() - 1000).toISOString()
  const cwd = join(home, "demo")
  mkdirSync(join(cwd, ".git"), { recursive: true })
  const folder = join(home, ".claude", "projects")
  mkdirSync(folder, { recursive: true })
  const file = join(folder, "session.jsonl")
  const base = { timestamp, sessionId: "private-session", cwd }
  const prompt = (uuid, content) => ({ ...base, type: "user", uuid, message: { role: "user", content } })
  const assistant = (id, costUSD) => ({ ...base, type: "assistant", costUSD, message: {
    id, model: "claude-sonnet-4-5", usage: { input_tokens: 100, cache_read_input_tokens: 300, output_tokens: 5 },
  } })
  writeFileSync(file, jsonl([prompt("private-turn-1", "private-text")]))
  await collect(where)
  appendFileSync(file, jsonl([assistant("one", 0.02), assistant("one", 0.02),
    prompt("private-turn-2", "[T3 Code: scheduled task private-name]"), assistant("two"),
    { ...assistant("three"), isSidechain: true }]))
  const logs = []
  const status = await main(["usage", "costs", "--group-by", "actor", "--json"], {
    env: { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data }, log: line => logs.push(line),
  })
  assert.equal(status, 0)
  const rows = JSON.parse(logs[0]).output
  assert.deepEqual(rows.map(row => row.key).sort(), ["automation", "delegated", "human"])
  assert.equal(rows.find(row => row.key === "human").measuredUsd, 0.02)
  assert.ok(rows.find(row => row.key === "automation").estimatedUsd > 0)
  assert.equal(rows.every(row => row.cacheHitRate === 0.75 && row.calls === 1), true)
  assert.equal((await usageCosts(where, { groupBy: "project" }))[0].key, "demo")
  assert.equal((await usageCosts(where, { groupBy: "source" }))[0].key, "claude")
  assert.equal((await usageCosts(where, { groupBy: "model" }))[0].key, "claude-sonnet-4-5")
  const sessions = await usageCosts(where, { groupBy: "session" })
  assert.equal(sessions.length, 1)
  assert.match(sessions[0].key, /^[a-f0-9]{24}$/)
  assert.equal(sessions[0].calls, 3)
  const runs = await usageCosts(where, { groupBy: "run" })
  assert.equal(runs.length, 2)
  assert.ok(runs.every(row => /^[a-f0-9]{24}$/.test(row.key)))
  const t3 = join(home, ".t3", "userdata")
  mkdirSync(t3, { recursive: true })
  const db = new DatabaseSync(join(t3, "statev2.sqlite"))
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads(thread_id, payload_json, deleted_at);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id, provider, payload_json);
    INSERT INTO orchestration_v2_projection_provider_threads VALUES ('a', 'claudeAgent', '{"nativeThreadRef":{"nativeId":"private-session"}}');
    INSERT INTO orchestration_v2_projection_threads VALUES ('a', '{}', null);`)
  const link = numbers => db.prepare("UPDATE orchestration_v2_projection_threads SET payload_json = ?").run(
    JSON.stringify({ pullRequests: numbers.map(number => ({ host: "github.com", repository: "private-repo", number })) }))
  link([3])
  const [pr] = await usageCosts(where, { groupBy: "pr" })
  assert.match(pr.key, /^[a-f0-9]{24}$/)
  assert.equal(pr.calls, 3)
  link([3, 4])
  assert.equal((await usageCosts(where, { groupBy: "pr" }))[0].key, "unknown")
  const shared = JSON.stringify(sharedSummary(data))
  assert.doesNotMatch(shared, /demo|actor|costUsd|private-|sessionId|runId/)
  assert.doesNotMatch(readFileSync(join(data, "usage", "usage.db"), "latin1") + logs.join(""), /private-|\.claude/)
})

test("Codex keeps turn attribution across appends and a replay in the archive counts once", async t => {
  const home = mkdtempSync(join(tmpdir(), "usage-costs-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const where = { home, data: join(home, "data") }
  const time = new Date().toISOString()
  const row = (type, payload) => ({ type, payload, timestamp: time })
  const first = [
    row("session_meta", { id: "private-codex", originator: "t3-code" }),
    row("event_msg", { type: "task_started", turn_id: "private-run" }),
    row("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "private-prompt" }] }),
    row("turn_context", { model: "gpt-5.5" }),
  ]
  const last = row("event_msg", { type: "token_count", info: { last_token_usage: {
    input_tokens: 100, cached_input_tokens: 70, output_tokens: 10, cost_usd: 0,
  }, total_token_usage: { total_tokens: 110 } } })
  const path = join(home, ".codex", "sessions")
  const archive = join(home, ".codex", "archived_sessions")
  mkdirSync(path, { recursive: true })
  mkdirSync(archive)
  writeFileSync(join(path, "rollout-a.jsonl"), jsonl(first))
  await collect(where)
  appendFileSync(join(path, "rollout-a.jsonl"), jsonl([last]))
  writeFileSync(join(archive, "rollout-b.jsonl"), jsonl([...first, last]))
  const [human] = await usageCosts(where)
  assert.equal(human.key, "human")
  assert.equal(human.calls, 1)
  assert.equal(human.totalTokens, 110)
  assert.equal(human.cacheHitRate, 0.7)
  assert.equal(human.measuredUsd, 0)
  assert.match((await usageCosts(where, { groupBy: "run" }))[0].key, /^[a-f0-9]{24}$/)
})

test("T3 recovery prompts count as automation until a human follows up", async t => {
  const home = mkdtempSync(join(tmpdir(), "usage-recovery-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const folder = join(home, ".codex", "sessions")
  mkdirSync(folder, { recursive: true })
  const timestamp = new Date().toISOString()
  const row = (type, payload) => ({ timestamp, type, payload })
  const prompts = [poolResumeMessage, message("quota", 2), "Continue the same task from the saved context."]
  writeFileSync(join(folder, "rollout-t3.jsonl"), jsonl([
    row("session_meta", { id: "session", originator: "t3-code" }),
    ...prompts.flatMap((text, i) => [
      row("event_msg", { type: "task_started", turn_id: String(i) }),
      row("response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] }),
      row("turn_context", { model: "gpt-5.5" }),
      row("event_msg", { type: "token_count", info: {
        last_token_usage: { input_tokens: 2 ** i }, total_token_usage: { total_tokens: 2 ** (i + 1) - 1 },
      } }),
    ]),
  ]))
  const where = { home, data: join(home, "data") }
  const rows = await usageCosts(where)
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.key, r.totalTokens])), { automation: 3, human: 4 })
  const db = new DatabaseSync(join(where.data, "usage", "usage.db"))
  db.exec("UPDATE model_attribution SET actor = 'human'; UPDATE files SET cursor = json_set(cursor, '$.parserVersion', 3)")
  db.close()
  assert.deepEqual(await usageCosts(where), rows)
})

test("replaying a legacy usage store removes copied calls and matches a fresh scan", async t => {
  const home = mkdtempSync(join(tmpdir(), "usage-upgrade-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const folder = join(home, ".claude", "projects")
  mkdirSync(folder, { recursive: true })
  const where = { home, data: join(home, "data") }
  const timestamp = new Date().toISOString()
  const call = (sessionId, id) => ({ timestamp, sessionId, type: "assistant",
    message: { id, model: "claude-sonnet-4-5", usage: { input_tokens: 10 } } })
  const file = join(folder, "fork.jsonl")
  const rows = [call("original", "one"), call("fork", "one"), call("fork", "two")]
  writeFileSync(file, jsonl(rows))
  await collect(where)
  const db = new DatabaseSync(join(where.data, "usage", "usage.db"))
  db.exec("DROP TABLE model_attribution; UPDATE files SET cursor = json_remove(cursor, '$.parserVersion')")
  db.close()
  rows[1].forkedFrom = { sessionId: "original" }
  writeFileSync(file, jsonl(rows))
  const fresh = await usageCosts({ home, data: join(home, "fresh") })
  assert.equal(fresh[0].calls, 2)
  assert.deepEqual(await usageCosts(where), fresh)
})
