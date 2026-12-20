import { execFile, spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

export { parseThread, threadLink } from "./links.mjs"

export function t3Environment(dir) {
  const file = join(dir, "userdata", "environment-id")
  return existsSync(file) ? readFileSync(file, "utf8").trim() || undefined : undefined
}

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
export function readLatestRuns(dir, since, tracked = []) {
  const db = new DatabaseSync(t3Database(dir), { readOnly: true, timeout: 5000 })
  try {
    const marks = tracked.map(() => "?").join(",")
    const rows = db.prepare(LATEST + (tracked.length ? ` OR t.thread_id IN (${marks})` : "") + ")").all(since, ...tracked)
    const failure = db.prepare(`SELECT json_extract(payload_json, '$.failure') AS failure FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ? AND run_id = ? AND type = 'error' AND status = 'failed' ORDER BY updated_at DESC LIMIT 1`)
    const stop = db.prepare("SELECT 1 FROM orchestration_v2_projection_turn_items WHERE thread_id = ? AND run_id = ? AND type = 'run_interrupt_request' LIMIT 1")
    return rows.map((row) => {
      const found = failure.get(row.thread, row.run)?.failure
      return {
        ...row,
        failure: found ? JSON.parse(found) : null,
        stopped: !!stop.get(row.thread, row.run),
        limitRecovery: row.limitRecovery ? JSON.parse(row.limitRecovery) : null,
      }
    })
  } finally {
    db.close()
  }
}

const RUNS = `
  SELECT EXISTS(SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NULL) AS found,
    COUNT(*) AS runs, COUNT(CASE WHEN status IN ('queued', 'preparing', 'starting', 'running', 'waiting') THEN 1 END) AS active
  FROM orchestration_v2_projection_runs WHERE thread_id = ?`

/**
 * Whether T3 has the thread, how many runs it has had and whether one is queued or running now, read
 * from T3's database in about a millisecond. Null when the database is missing or can't be read.
 */
export function threadRuns(dir, id) {
  if (!hasT3(dir)) return null
  try {
    const [row] = readT3(dir, RUNS, id, id)
    return { exists: row.found === 1, runs: row.runs, busy: row.active > 0 }
  } catch {
    return null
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

/** Poll without blocking on the CLI. An unreadable database leaves the thread unconfirmed until the next poll. */
export function showThreadLater({ t3, dir, thread }) {
  return new Promise(done => execFile(t3, ["thread", "show", "--json", "--messages", "1", "--base-dir", dir, thread], { encoding: "utf8", timeout: 30_000 }, (error, stdout) => {
    try {
      if (error) return done(typeof error.code === "number" && missingThread(dir, thread) ? null : undefined)
      done(JSON.parse(stdout).thread)
    } catch {
      done(undefined)
    }
  }))
}

/** `owner/repo` of a folder's `origin` remote. */
function originRepo(root) {
  const { stdout } = spawnSync("git", ["-C", root, "remote", "get-url", "origin"], { encoding: "utf8" })
  return /^(?:\w+:\/\/[^/]+\/|[^/]*:)(.+?)(?:\.git)?\/?$/.exec(stdout?.trim() ?? "")?.[1]
}

/**
 * Ids of the T3 projects a name stands for, exact matches only: the id, title or
 * the `owner/repo` of the project's git remote. `t3 thread start` takes an id, not a name.
 */
export function t3Projects(dir, name) {
  if (!hasT3(dir)) return []
  const projects = readT3(dir, "SELECT project_id AS id, title, workspace_root AS root FROM projection_projects WHERE deleted_at IS NULL AND archived_at IS NULL")
  const found = projects.filter(project => project.id === name || project.title === name
    || (name.includes("/") && originRepo(project.root) === name))
  return found.map(project => project.id)
}

/**
 * Titles of T3's open projects that each name one project only, so `t3Projects` finds them again. The
 * project with the newest thread comes first.
 */
export function t3ProjectNames(dir) {
  if (!hasT3(dir)) return []
  const titles = readT3(dir, `
    SELECT p.title FROM projection_projects p
    LEFT JOIN orchestration_v2_projection_threads t ON t.project_id = p.project_id AND t.deleted_at IS NULL
    WHERE p.deleted_at IS NULL AND p.archived_at IS NULL
    GROUP BY p.project_id ORDER BY max(t.created_at) IS NULL, max(t.created_at) DESC, p.title`).map(row => row.title)
  const counts = new Map()
  for (const title of titles) counts.set(title, (counts.get(title) ?? 0) + 1)
  return titles.filter(title => counts.get(title) === 1)
}

const T3_THREADS = `
  SELECT json_extract(p.payload_json, '$.nativeThreadRef.nativeId') AS native, p.thread_id AS threadId, t.title,
    p.provider_thread_id = (SELECT r.provider_thread_id FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id ORDER BY r.ordinal DESC LIMIT 1) AS current
  FROM orchestration_v2_projection_provider_threads p
  JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
  WHERE t.deleted_at IS NULL AND json_extract(p.payload_json, '$.nativeThreadRef.nativeId') IN (SELECT value FROM json_each(?))
  ORDER BY p.updated_at DESC`

/**
 * T3 Code threads by the native session id their provider runs. A thread that moved provider has several
 * sessions; `current` marks the one its latest run uses.
 */
export function t3Threads(dir, ids) {
  const found = new Map()
  if (!hasT3(dir) || ids.length === 0) return found
  const environmentId = t3Environment(dir)
  for (const row of readT3(dir, T3_THREADS, JSON.stringify(ids)))
    if (!found.has(row.native)) found.set(row.native, { environmentId, threadId: row.threadId, title: row.title, current: row.current === 1 })
  return found
}
