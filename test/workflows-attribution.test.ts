import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

test("Codex skips copied parent turns and distinguishes a delegated brief from an explicit modern prompt", async t => {
  const home = mkdtempSync(join(tmpdir(), "workflow-fork-"))
  t.after(() => rmSync(home, { force: true, recursive: true }))
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: home }
  const folder = join(home, ".codex", "sessions")
  mkdirSync(folder, { recursive: true })
  const timestamp = new Date().toISOString()
  const seconds = Math.floor(Date.parse(timestamp) / 1000)
  const meta = (id: string, extra = {}) => ({ type: "session_meta", payload: { id, cwd: "/selected", ...extra } })
  const task = (turn_id: string, started_at = seconds) => ({ type: "event_msg", payload: { type: "task_started", turn_id, started_at } })
  const call = (call_id: string) => ({ type: "event_msg", payload: {
    type: "mcp_tool_call_end", call_id, invocation: { server: "drop", tool: "publish" }, result: { Ok: {} },
  } })
  const message = (text: string) => ({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } })
  const write = (name: string, rows: object[]) => writeFileSync(join(folder, "rollout-" + name + ".jsonl"),
    rows.map(row => JSON.stringify({ timestamp, ...row }) + "\n").join(""))
  write("child", [
    meta("child", { source: { subagent: {} }, forked_from_id: "parent" }), meta("parent"),
    task("old", seconds - 30), message("read a note"), call("copied"),
    task("own"), message("publish the report"), call("child"),
  ])
  write("main", [
    meta("main"), task("main"),
    { ...message("read a note"), metadata: { inherited_user_message: true } },
    message("publica el informe"), call("main"),
  ])
  const output: string[] = []
  await main(["workflows", "--workflow-project", "/selected", "--workflow-source", "codex", "--workflow-tool", "drop.publish"],
    { env, log: (line: string) => output.push(line) })
  const { rows } = JSON.parse(output[0]!)
  assert.deepEqual(rows.map(({ actor, intent, attempts }: any) => [actor, intent, attempts]).sort(),
    [["agent", "unknown", 1], ["user", "publish", 1]])
})
