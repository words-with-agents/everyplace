import { execFile } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, writeFileSync } from "node:fs"
import { createServer, connect as connectTcp } from "node:net"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { promisify } from "node:util"
import { createKeyPair } from "fleetlink/identity"
import { redeemPairing } from "fleetlink/pairing"
import { loopbackRoute } from "fleetlink/routes"
import { connect } from "fleetlink/stream"
import { claudePool } from "../cli/src/files.mjs"
import { paths } from "../cli/src/main.mjs"

// Shared by the `everyplace link` tests: transcripts, a T3 database, ports and paired devices.

export const run = promisify(execFile)
export const cli = new URL("../cli/bin/everyplace.mjs", import.meta.url).pathname
export const SITE = "https://everyplace.example"
export const CLAUDE_ID = "0199abcd-1111-4111-8111-111111111111"
export const CODEX_ID = "0199abcd-2222-4222-8222-222222222222"
export const line = record => JSON.stringify(record) + "\n"
export const at = seconds => new Date(Date.now() - 60_000 + seconds * 1000).toISOString()

/**
 * A Claude Code account in the Teleproxy pool, a Codex home and a T3 database that knows the Claude
 * session. The sessions ran in `<work>/demo` and `<work>/other`.
 */
export function fixtures(root, work = "/work") {
  const env = { PATH: process.env.PATH, EVERYPLACE_TEST_HOME: join(root, "home"), EVERYPLACE_HOME: join(root, "data"), EVERYPLACE_SERVER: SITE }
  const where = paths(env)
  mkdirSync(where.data, { recursive: true })
  const project = join(claudePool(where.home, env), "claude", "work", "projects", "-work-demo")
  mkdirSync(project, { recursive: true })
  const claude = join(project, `${CLAUDE_ID}.jsonl`)
  const base = { sessionId: CLAUDE_ID, cwd: `${work}/demo`, version: "2.0.0" }
  const claudeLine = (uuid, parentUuid, seconds, role, content) => line({ ...base, type: role, uuid, parentUuid, timestamp: at(seconds), message: { role, content } })
  writeFileSync(claude,
    claudeLine("u1", null, 0, "user", "Count the files in the demo folder") +
    claudeLine("a1", "u1", 1, "assistant", [{ type: "text", text: "I will list them." }, { type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls /work/demo | wc -l" } }]) +
    claudeLine("r1", "a1", 2, "user", [{ type: "tool_result", tool_use_id: "tu1", content: "3" }]) +
    claudeLine("a2", "r1", 3, "assistant", [{ type: "text", text: "There are 3 files." }]))

  const rollouts = join(where.home, ".codex", "sessions", "2026", "12", "16")
  mkdirSync(rollouts, { recursive: true })
  const codex = join(rollouts, `rollout-2026-12-16T10-00-00-${CODEX_ID}.jsonl`)
  writeFileSync(codex,
    line({ timestamp: at(0), type: "session_meta", payload: { id: CODEX_ID, timestamp: at(0), cwd: `${work}/other`, originator: "codex_cli_rs", cli_version: "0.50.0" } }) +
    line({ timestamp: at(1), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Explain the build script" }] } }) +
    line({ timestamp: at(2), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "It bundles the CLI." }] } }))

  mkdirSync(join(where.home, ".t3", "userdata"), { recursive: true })
  writeFileSync(join(where.home, ".t3", "userdata", "environment-id"), "env\n")
  const db = new DatabaseSync(join(where.home, ".t3", "userdata", "statev2.sqlite"))
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT NOT NULL, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, provider_thread_id TEXT, status TEXT NOT NULL);
    INSERT INTO orchestration_v2_projection_runs VALUES ('run-1', 'thread-1', 1, 'pt-1', 'completed');
    INSERT INTO orchestration_v2_projection_threads VALUES ('thread-1', 'Demo thread', NULL);`)
  db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pt-1', 'thread-1', '2026-12-16T10:00:00Z', ?)").run(JSON.stringify({ nativeThreadRef: { nativeId: CLAUDE_ID } }))
  db.close()
  return { env, where, project, claude, claudeLine, codex }
}

export const ANTIGRAVITY_ID = "0199abcd-3333-4333-8333-333333333333"

/** One protobuf message from `[field, value]` pairs: a number is a varint, a string or a nested array is length-delimited. */
export function proto(fields) {
  const varint = value => {
    const bytes = []
    for (; value >= 0x80; value = Math.floor(value / 0x80)) bytes.push((value % 0x80) | 0x80)
    return [...bytes, value]
  }
  return Buffer.concat(fields.map(([field, value]) => {
    if (typeof value === "number") return Buffer.from([...varint(field * 8), ...varint(value)])
    const bytes = Array.isArray(value) ? proto(value) : Buffer.from(value)
    return Buffer.concat([Buffer.from([...varint(field * 8 + 2), ...varint(bytes.length)]), bytes])
  }))
}

/** A finished Antigravity CLI step: a prompt, a reply with tool calls, or a tool's result. */
export function antigravityStep(seconds, step) {
  const created = [1, [[1, Math.floor(Date.parse(at(seconds)) / 1000)]]]
  if (step.prompt) return [14, proto([[5, [created]], [19, [[2, step.prompt]]]])]
  if (step.reply) return [15, proto([[5, [created]], [20, [[1, step.reply], ...(step.calls ?? []).map(([id, name, input]) => [7, [[1, id], [2, name], [3, input]]])]]])]
  return [132, proto([[5, [created, [4, [[1, step.result[0]], [2, "run_command"]]]]], [140, [[2, [[1, step.result[1]]]]]]])]
}

/** The tables of a conversation that the Antigravity CLI writes to on every step, with its indexes. */
export const ANTIGRAVITY_SCHEMA = `
  CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, metadata blob, step_payload blob, PRIMARY KEY (idx));
  CREATE INDEX idx_steps_status ON steps (status);
  CREATE INDEX idx_steps_step_type ON steps (step_type);
  CREATE TABLE gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx));
  CREATE TABLE executor_metadata (idx integer, data blob, PRIMARY KEY (idx));
`

/** An Antigravity CLI data folder in `home` with one conversation that ran in `folder`. Returns a function that appends steps. */
export function antigravity(home, folder) {
  const data = join(home, ".gemini", "antigravity-cli")
  mkdirSync(join(data, "conversations"), { recursive: true })
  const summaries = new DatabaseSync(join(data, "conversation_summaries.db"))
  summaries.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT)")
  summaries.prepare("INSERT INTO conversation_summaries VALUES (?, NULL, ?, NULL)").run(ANTIGRAVITY_ID, JSON.stringify([`file://${folder}`]))
  summaries.close()
  const path = join(data, "conversations", `${ANTIGRAVITY_ID}.db`)
  const db = new DatabaseSync(path)
  db.exec(`PRAGMA journal_mode = WAL; ${ANTIGRAVITY_SCHEMA}`)
  const insert = db.prepare("INSERT INTO steps (step_type, status, step_payload) VALUES (?, 3, ?)")
  const generated = db.prepare("INSERT INTO gen_metadata (data, size) VALUES (zeroblob(300), 300)")
  const executed = db.prepare("INSERT INTO executor_metadata (data) VALUES (zeroblob(100))")
  const add = (...steps) => {
    for (const [type, payload] of steps) {
      insert.run(type, payload)
      generated.run()
      executed.run()
    }
  }
  add(
    antigravityStep(0, { prompt: "Which tests are slow?" }),
    antigravityStep(1, { reply: "I will time them.", calls: [["c1", "run_command", JSON.stringify({ CommandLine: "node --test" })]] }),
    antigravityStep(2, { result: ["c1", "2 slow tests"] }),
    antigravityStep(3, { reply: "Two tests are slow." }),
  )
  return { path, add, close: () => db.close() }
}

export async function freePort() {
  const server = createServer().listen(0, "127.0.0.1")
  await once(server, "listening")
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

export const linkCommand = (env, ...args) => run(process.execPath, [cli, "link", ...args], { env }).then(({ stdout }) => stdout)

export function until(check, what, ms = 5000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      const value = check()
      if (value) return resolve(value)
      if (Date.now() - started > ms) return reject(new Error(`Timed out waiting for ${what}.`))
      setTimeout(tick, 20)
    }
    tick()
  })
}

export async function pairDevice(env, label, ...flags) {
  const link = (await linkCommand(env, "pair", "--label", label, ...flags)).split("\n")[0]
  const key = await createKeyPair()
  const credential = await redeemPairing({ target: link, key, routes: [loopbackRoute()], label })
  return { link, key, credential, open: () => connect({ credential, key, routes: [loopbackRoute()] }) }
}

export const portRefuses = port => new Promise(resolve => {
  const socket = connectTcp(port, "127.0.0.1")
  socket.once("connect", () => { socket.destroy(); resolve(false) })
  socket.once("error", () => resolve(true))
})
