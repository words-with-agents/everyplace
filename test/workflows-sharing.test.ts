import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

test("sharing replays a moved rollout once and retracts it only on a complete scan of the same pairing", async t => {
  const home = mkdtempSync(join(tmpdir(), "workflow-sync-"))
  t.after(() => rmSync(home, { force: true, recursive: true }))
  const data = join(home, "data")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data }
  const sources = ["--workflow-project", "/selected", "--workflow-source", "codex", "--workflow-tool", "drop.read_drop"]
  const run = (...args: string[]) => main(["workflows", ...args], { env, log() {} })
  const share = () => run(...sources, "--share-workflows")
  const sent: number[] = []
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.href, "https://example.test/api/device/workflows")
    assert.equal(init.redirect, "error")
    const body = String(init.body)
    assert.doesNotMatch(body, /selected|private-|https:/)
    const { rows } = JSON.parse(body).workflows
    sent.push(rows.length)
    if (rows.length) assert.equal(rows[0].attempts, 1)
    return Response.json({ stored: true })
  })
  await assert.rejects(share, /Pair this computer/)
  mkdirSync(data)
  const config = { workspaceId: "studio", machineId: "machine", token: "fake", server: "https://example.test" }
  writeFileSync(join(data, "config.json"), JSON.stringify(config))
  const folder = join(home, ".codex", "sessions")
  const archive = join(home, ".codex", "archived_sessions")
  mkdirSync(folder, { recursive: true })
  const file = "rollout-private-session.jsonl"
  const rows = [
    { type: "session_meta", payload: { cwd: "/selected", id: "private-id" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "private-run" } },
    { type: "event_msg", payload: { type: "mcp_tool_call_begin", call_id: "private-call", invocation: { server: "drop", tool: "read_drop" } } },
  ]
  writeFileSync(join(folder, file), rows.map(row => JSON.stringify({ ...row, timestamp: new Date().toISOString() }) + "\n").join(""))
  await run(...sources)
  assert.deepEqual(sent, [])
  await share()
  await assert.rejects(run("--share-workflows"), /all sources/)
  mkdirSync(archive)
  renameSync(join(folder, file), join(archive, file))
  await share()
  renameSync(archive, archive + "-offline")
  await assert.rejects(share)
  assert.deepEqual(sent, [1])
  renameSync(archive + "-offline", archive)
  rmSync(join(archive, file))
  await share()
  await share()
  assert.deepEqual(sent, [1, 0])
})

test("clearing is explicit and failed retractions can be retried after restart", async t => {
  const home = mkdtempSync(join(tmpdir(), "workflow-clear-"))
  t.after(() => rmSync(home, { force: true, recursive: true }))
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: home }
  const run = (...argv: string[]) => main(argv, { env, log() {} })
  const config = { workspaceId: "studio", machineId: "machine", token: "fake", server: "https://example.test" }
  writeFileSync(join(home, "config.json"), JSON.stringify(config))
  await assert.rejects(run("sync", "--clear-workflows"), /clear-workflows/)
  await assert.rejects(run("workflows", "--clear-workflows", "--workflow-source", "codex"), /clear-workflows/)
  await assert.rejects(run("workflows", "--clear-workflows", "--server", config.server, "--workspace", "wrong"), /does not match/)
  const dir = join(home, ".claude", "projects")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "prompt.jsonl"), JSON.stringify({
    cwd: "/selected", timestamp: new Date().toISOString(), sessionId: "abc", uuid: "def",
    type: "user", message: { content: "publish the report" },
  }) + "\n")
  const sent: number[] = []
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).workflows.rows.length)
    return Response.json({ stored: sent.length !== 2 })
  })
  await run("workflows", "--workflow-project", "/selected", "--workflow-source", "claude", "--workflow-tool", "drop.publish", "--share-workflows")
  await assert.rejects(run("workflows", "--clear-workflows", "--share-workflows"), /did not store/)
  await run("workflows", "--share-workflows")
  assert.deepEqual(sent, [1, 0, 0])
})
