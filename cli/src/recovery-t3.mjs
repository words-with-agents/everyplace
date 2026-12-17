import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { DatabaseSync } from "node:sqlite"

// What the recovery supervisor knows about T3: the read-only state database and the `t3` CLI.

export const DEAD = ["failed", "interrupted", "cancelled"]

export function t3Home(env, home) {
  return env.T3CODE_HOME || join(home, ".t3")
}

export const t3Database = dir => join(dir, "userdata", "statev2.sqlite")

export function hasT3(dir) {
  return existsSync(t3Database(dir))
}

/** Rows of one query on T3's database, opened without writing. */
export function readT3(dir, sql, ...params) {
  const db = new DatabaseSync(t3Database(dir), { readOnly: true, timeout: 5000 })
  try {
    return db.prepare(sql).all(...params)
  } finally {
    db.close()
  }
}

// T3 states the failure itself: a class, a code and sometimes the reset time.
const OUTAGE_CODES = /^(httpConnectionFailed|api_error_5\d\d)$/

/**
 * Why a run ended.
 *   quota           a usage limit, with or without a reset time
 *   provider_outage the provider or its proxy did not answer; the thread did nothing wrong
 *   memory          the agent process was killed
 *   restart         T3 closed the run when it restarted
 *   transient       a dropped stream or an unknown event failure
 *   stopped         someone asked it to stop
 *   other           anything a retry will not fix
 */
export function classify({ status, failure, stopped }) {
  if (stopped) return "stopped"
  if (!failure) return status === "failed" ? "other" : "restart"
  switch (failure.class) {
    case "usage_limit": return "quota"
    case "transport_error": return ["process_killed_by_signal", "oom_kill"].includes(failure.code) ? "memory" : "transient"
    case "provider_error": return !failure.code || OUTAGE_CODES.test(failure.code) ? "provider_outage" : "other"
    case "unknown": return "transient"
    default: return "other"
  }
}

const LATEST = `
  SELECT t.thread_id AS thread, t.title, t.archived_at AS archivedAt,
    json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent,
    json_extract(t.payload_json, '$.snoozedUntil') AS snoozedUntil,
    json_extract(t.payload_json, '$.limitRecovery') AS limitRecovery,
    r.run_id AS run, r.ordinal, r.status, r.completed_at AS completedAt,
    json_extract(r.payload_json, '$.startedAt') AS startedAt,
    COALESCE(r.provider_instance_id, json_extract(r.payload_json, '$.modelSelection.instanceId')) AS provider,
    json_extract(r.payload_json, '$.modelSelection.model') AS model
  FROM orchestration_v2_projection_threads t
  JOIN orchestration_v2_projection_runs r ON r.run_id =
    (SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = t.thread_id ORDER BY ordinal DESC LIMIT 1)
  WHERE t.deleted_at IS NULL AND (t.updated_at >= ?`

/**
 * The latest run of every thread touched since `since` (ISO time) and of each thread in `tracked`.
 * Opened read-only: this never writes to T3.
 */
export function latestRuns(dir, since, tracked = []) {
  const db = new DatabaseSync(pathToFileURL(t3Database(dir)).href + "?mode=ro")
  try {
    db.exec("PRAGMA busy_timeout = 5000")
    const marks = tracked.map(() => "?").join(",")
    const rows = db.prepare(LATEST + (tracked.length ? ` OR t.thread_id IN (${marks})` : "") + ")").all(since, ...tracked)
    const failure = db.prepare(`SELECT json_extract(payload_json, '$.failure') AS failure FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ? AND run_id = ? AND type = 'error' AND status = 'failed' ORDER BY updated_at DESC LIMIT 1`)
    const stop = db.prepare("SELECT 1 FROM orchestration_v2_projection_turn_items WHERE thread_id = ? AND run_id = ? AND type = 'run_interrupt_request' LIMIT 1")
    return rows.map((row) => {
      const dead = DEAD.includes(row.status) && !(row.status === "cancelled" && !row.startedAt) // a queued turn that never ran
      const found = dead && failure.get(row.thread, row.run)?.failure
      const stopped = dead && !!stop.get(row.thread, row.run)
      const recovery = row.limitRecovery ? JSON.parse(row.limitRecovery) : null
      const parsed = found ? JSON.parse(found) : null
      return {
        ...row, dead, limitRecovery: undefined,
        cause: dead ? classify({ status: row.status, failure: parsed, stopped }) : null,
        // T3 arms its own resume for a usage limit with a reset time, and no one else may touch that thread.
        armed: dead && (!!parsed?.resetAt || recovery?.runId === row.run) ? { resetAt: parsed?.resetAt ?? recovery?.resetAt } : null,
        detail: parsed ? { class: parsed.class, code: parsed.code } : null,
      }
    })
  } finally {
    db.close()
  }
}

const missingThread = (dir, thread) => hasT3(dir)
  && readT3(dir, "SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NULL", thread).length === 0

/**
 * The live thread as T3 reports it, read with `t3 thread show`. Null when T3 refuses and its database
 * has no such thread or has it as deleted, undefined when the lookup itself failed. The CLI exits 1 for both.
 */
export function showThread({ t3, dir, thread }) {
  const out = spawnSync(t3, ["thread", "show", "--json", "--messages", "1", "--base-dir", dir, thread], { encoding: "utf8", timeout: 30_000 })
  if (out.status !== 0) return out.status && missingThread(dir, thread) ? null : undefined
  try {
    return JSON.parse(out.stdout).thread
  } catch {
    return undefined
  }
}

/** `owner/repo` of a folder's `origin` remote. */
function originRepo(root) {
  const { stdout } = spawnSync("git", ["-C", root, "remote", "get-url", "origin"], { encoding: "utf8" })
  return /^(?:\w+:\/\/[^/]+\/|[^/]*:)(.+?)(?:\.git)?\/?$/.exec(stdout.trim())?.[1]
}

/**
 * Ids of the T3 projects a name stands for, exact matches only: the id or title, and when none has it,
 * the `owner/repo` of the project's git remote. `t3 thread start` takes an id, not a name.
 */
export function t3Projects(dir, name) {
  if (!hasT3(dir)) return []
  const projects = readT3(dir, "SELECT project_id AS id, title, workspace_root AS root FROM projection_projects WHERE deleted_at IS NULL AND archived_at IS NULL")
  const named = projects.filter(project => project.id === name || project.title === name)
  const found = named.length || !name.includes("/") ? named : projects.filter(project => originRepo(project.root) === name)
  return found.map(project => project.id)
}

/** Why a live thread must be left alone, or null when it can take a message about this dead run. */
export function leaveAlone(view, thread, run) {
  if (view?.threadId !== thread) return "T3 could not show the thread"
  if (view.latestRunId !== run || view.activeRunId) return "moved on: a newer run exists"
  if (!DEAD.includes(view.status)) return "moved on: it is no longer dead"
  if (view.archived || view.settled) return "settled or archived"
  if (view.parentThreadId) return "a delegate: its parent decides"
  if (view.pendingRequestCount) return "waiting for an answer from you"
  if (view.snoozedUntil) return "snoozed by hand"
  return null
}

/** Sends one message. A timeout may still have reached T3, so it counts as sent. */
export function sendMessage({ t3, dir, thread, text }) {
  const out = spawnSync(t3, ["thread", "send", "--base-dir", dir, thread, text], { encoding: "utf8", timeout: 30_000 })
  return { ok: out.status === 0, timedOut: out.error?.code === "ETIMEDOUT", error: out.status === 0 ? undefined : (out.stderr || out.error?.message || "").trim().slice(0, 200) }
}
