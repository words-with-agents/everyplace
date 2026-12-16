import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"

// A T3 state database with the tables the supervisor reads, and a fake `t3` that works on it.

const here = dirname(fileURLToPath(import.meta.url))
const iso = ms => new Date(ms).toISOString()

export const FAILURES = {
  outage: { class: "provider_error", code: "httpConnectionFailed", message: "unexpected status 503 Service Unavailable: No available subscription, url: http://127.0.0.1:8319/v1/responses" },
  memory: { class: "transport_error", code: "process_killed_by_signal", message: "Claude Code process terminated by signal SIGKILL." },
  quota: { class: "usage_limit", code: "responseStreamDisconnected", message: "exceeded retry limit, last status: 429 Too Many Requests" },
  quotaReset: resetAt => ({ class: "usage_limit", code: "usageLimitExceeded", message: "You've hit your usage limit.", resetAt: iso(resetAt) }),
  other: { class: "provider_error", code: "PERMISSION_DENIED", message: "This service has been disabled in this account" },
  transient: { class: "transport_error", code: "responseStreamDisconnected", message: "stream disconnected before completion" },
}

export function createT3(root) {
  const t3dir = join(root, "t3")
  const fake = join(root, "fake")
  mkdirSync(join(t3dir, "userdata"), { recursive: true })
  mkdirSync(fake, { recursive: true })
  const db = new DatabaseSync(join(t3dir, "userdata", "statev2.sqlite"))
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, default_provider TEXT NOT NULL,
      runtime_mode TEXT NOT NULL, interaction_mode TEXT NOT NULL, active_provider_thread_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL, provider_instance_id TEXT, fork_run_ids_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, provider TEXT NOT NULL,
      provider_thread_id TEXT, status TEXT NOT NULL, requested_at TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL, provider_instance_id TEXT);
    CREATE INDEX orchestration_v2_projection_runs_thread_ordinal_idx ON orchestration_v2_projection_runs(thread_id, ordinal);
    CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, node_id TEXT, provider_thread_id TEXT,
      provider_turn_id TEXT, parent_item_id TEXT, ordinal INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL,
      inline_work_output INTEGER NOT NULL DEFAULT 0);
  `)
  const wrapper = join(fake, "t3")
  writeFileSync(wrapper, `#!/bin/sh\nFAKE_T3='${fake}' exec '${process.execPath}' '${join(here, "fake-t3.mjs")}' "$@"\n`)
  chmodSync(wrapper, 0o755)
  const set = (name, value) => writeFileSync(join(fake, name), typeof value === "string" ? value : JSON.stringify(value))
  set("clock", "0")
  const api = {
    t3dir, bin: wrapper, db,
    /** The time the fake `t3` sees: new runs start now. */
    clock: ms => set("clock", String(ms)),
    behave: behavior => set("behavior.json", behavior),
    settings: settings => set("settings.json", settings),
    ledger: dir => set("actions-dir", dir),
    calls: () => (existsSync(join(fake, "calls.log")) ? readFileSync(join(fake, "calls.log"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : []),
    thread(id, { title = id, provider = "codex", parent = null, archived = false, snoozedUntil = null, limitRecovery = null, at } = {}) {
      db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, 'p', ?, ?, 'full-access', 'default', NULL, ?, ?, ?, NULL, ?, ?, NULL)")
        .run(id, title, provider, iso(at ?? 0), iso(at ?? 0), archived ? iso(at ?? 0) : null,
          JSON.stringify({ lineage: { parentThreadId: parent }, snoozedUntil, limitRecovery }), provider)
      return api
    },
    /** One run, with its failure when it has one. `stop` adds the interrupt request T3 files when someone stops a run. */
    run(thread, ordinal, status, at, { failure, stop = false, provider = "codex", started = true } = {}) {
      const id = `run:${thread}:${ordinal}`
      db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)")
        .run(id, thread, ordinal, provider, status, iso(at - 30_000), status === "running" ? null : iso(at),
          JSON.stringify({ startedAt: started ? iso(at - 30_000) : null, modelSelection: { instanceId: provider, model: "gpt-6.3-astra" } }), provider)
      if (failure) db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, NULL, NULL, NULL, NULL, 1, 'error', 'failed', ?, ?, 0)")
        .run(`item:${id}`, thread, id, iso(at), JSON.stringify({ failure }))
      if (stop) db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, NULL, NULL, NULL, NULL, 2, 'run_interrupt_request', 'completed', ?, '{}', 0)")
        .run(`stop:${id}`, thread, id, iso(at))
      db.prepare("UPDATE orchestration_v2_projection_threads SET updated_at = ? WHERE thread_id = ?").run(iso(at), thread)
      return api
    },
    /** A thread that died at `at`: the run that ended it, as the supervisor will find it. */
    dead(id, at, failure, options = {}) {
      api.thread(id, { at, ...options })
      return api.run(id, 1, failure ? "failed" : "interrupted", at, { failure, ...options })
    },
  }
  return api
}
