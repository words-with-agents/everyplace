// A stand-in for the `t3` CLI. It reads the fixture state database, and `thread send` adds a run
// to it the way T3 would: what the new run does comes from FAKE_T3/behavior.json.
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

const root = process.env.FAKE_T3
const [, , group, verb, ...rest] = process.argv
const base = rest[rest.indexOf("--base-dir") + 1]
const send = verb === "send"
const thread = send ? rest.at(-2) : rest.at(-1)
const read = (name, fallback) => (existsSync(join(root, name)) ? JSON.parse(readFileSync(join(root, name), "utf8")) : fallback)
const clock = Number(readFileSync(join(root, "clock"), "utf8"))
const db = new DatabaseSync(join(base, "userdata", "statev2.sqlite"))
db.exec("PRAGMA busy_timeout = 5000")
const latest = () => db.prepare("SELECT run_id, ordinal, status FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 1").get(thread)

if (group === "thread" && verb === "show") {
  const run = latest()
  const settings = read("settings.json", {})
  const row = db.prepare("SELECT archived_at AS archivedAt, json_extract(payload_json, '$.lineage.parentThreadId') AS parent FROM orchestration_v2_projection_threads WHERE thread_id = ?").get(thread)
  if (!run) process.exit(1)
  console.log(JSON.stringify({ thread: {
    threadId: thread, latestRunId: run.run_id, status: run.status, activeRunId: ["running", "starting", "queued"].includes(run.status) ? run.run_id : null,
    pendingRequestCount: settings.pending?.includes(thread) ? 1 : 0, parentThreadId: row.parent, archived: !!row.archivedAt,
    settled: !!settings.settled?.includes(thread), snoozedUntil: null, snoozed: false,
  } }))
} else if (group === "thread" && verb === "send") {
  const actions = existsSync(join(root, "actions-dir")) ? readFileSync(join(root, "actions-dir"), "utf8") : ""
  let logged = null
  if (actions) {
    const ledger = new DatabaseSync(join(actions, "actions.db"), { readOnly: true })
    logged = ledger.prepare("SELECT COUNT(*) AS n FROM actions WHERE subject = ? AND kind = 'revive' AND outcome = 'pending'").get(thread).n
    ledger.close()
  }
  appendFileSync(join(root, "calls.log"), JSON.stringify({ verb, thread, at: clock, text: rest.at(-1), pendingRowBeforeSend: logged }) + "\n")
  const behavior = read("behavior.json", {})
  const how = behavior.threads?.[thread] ?? behavior.default ?? "complete"
  const run = latest()
  const ordinal = run.ordinal + 1
  const id = `run:${thread}:${ordinal}`
  const iso = ms => new Date(ms).toISOString()
  const status = { complete: "completed", outage: "failed", memory: "failed", restart: "interrupted", hold: "running" }[how]
  const done = how === "hold" ? null : iso(clock + 30_000)
  db.prepare("INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json, provider_instance_id) VALUES (?, ?, ?, 'codex', ?, ?, ?, ?, 'codex')")
    .run(id, thread, ordinal, status, iso(clock), done, JSON.stringify({ startedAt: iso(clock), modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" } }))
  const failure = { outage: { class: "provider_error", code: "httpConnectionFailed", message: "unexpected status 503 Service Unavailable: No available subscription" }, memory: { class: "transport_error", code: "oom_kill", message: "Killed: out of memory." } }[how]
  if (failure) db.prepare("INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json) VALUES (?, ?, ?, 1, 'error', 'failed', ?, ?)")
    .run(`item:${id}`, thread, id, iso(clock + 30_000), JSON.stringify({ failure }))
  db.prepare("UPDATE orchestration_v2_projection_threads SET updated_at = ? WHERE thread_id = ?").run(iso(clock + 30_000), thread)
} else {
  process.exit(2)
}
