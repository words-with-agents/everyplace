import { randomUUID } from "node:crypto"
import { maintain, openLocalStore } from "@everyplace/ai-recovery/local-store"
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

export const ACTION_KINDS = ["revive", "park", "discharge", "give_up", "rotate_account", "warm_quota", "webhook_run", "task_run"]
export const ACTION_ACTORS = ["recovery", "rotation", "webhook", "schedule"]
export const ACTION_SUBJECTS = ["thread", "account", "computer", "webhook"]
export const ACTION_CAUSES = ["quota", "provider_outage", "memory", "restart", "transient"]
export const ACTION_OUTCOMES = ["pending", "ok", "failed", "skipped"]

const MAX_LIMIT = 500
// The server keeps 30 days of uploads and the list pages through local history, so 90 days is plenty.
const ACTION_KEEP_MS = 90 * 86_400_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const columns = "id, at, kind, actor, subject_kind AS subjectKind, subject, cause, outcome, parent_id AS parentId, detail, uploaded_at AS uploadedAt"

function check(name, value, allowed, optional) {
  if (optional && value == null) return
  if (!allowed.includes(value)) throw new Error(`Action ${name} must be one of ${allowed.join(", ")}.`)
}

function open(dir, { create = true } = {}) {
  const file = join(dir, "actions.db")
  if (!create && !existsSync(file)) return null
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!create) return new DatabaseSync(file, { readOnly: true, timeout: 5000 })
  const db = openLocalStore(file, { wal: false })
  // Several processes write here: the supervisor, webhooks, rotation and sync. The rollback journal stays on because
  // switching a new file to WAL ignores the timeout and fails when two of them start together.
  db.exec(`
    CREATE TABLE IF NOT EXISTS actions (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL,
      subject_kind TEXT NOT NULL, subject TEXT NOT NULL, cause TEXT, outcome TEXT NOT NULL,
      parent_id TEXT, detail TEXT, uploaded_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS actions_at ON actions (at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS actions_subject ON actions (subject, at DESC);
  `)
  maintain(db, { name: "actions", budgets: [{ table: "actions", column: "at", before: Date.now() - ACTION_KEEP_MS }] })
  return db
}

function using(dir, options, run) {
  const db = open(dir, options)
  if (!db) return undefined
  try {
    return run(db)
  } finally {
    db.close()
  }
}

const parse = row => ({ ...row, detail: row.detail ? JSON.parse(row.detail) : null })

/** Inserts one action and returns its id. A repeated id changes nothing. `detail` is a small object that stays on this computer unless a field is allow-listed for upload. */
export function recordAction(dir, action) {
  check("kind", action.kind, ACTION_KINDS)
  check("actor", action.actor, ACTION_ACTORS)
  check("subjectKind", action.subjectKind, ACTION_SUBJECTS)
  check("cause", action.cause, ACTION_CAUSES, true)
  check("outcome", action.outcome, ACTION_OUTCOMES)
  if (action.id !== undefined && !UUID.test(action.id)) throw new Error("Action id must be a lowercase uuid.")
  if (action.parentId != null && !UUID.test(action.parentId)) throw new Error("Action parentId must be a lowercase uuid.")
  if (!action.subject || typeof action.subject !== "string") throw new Error("Action subject must be a non-empty string.")
  const id = action.id ?? randomUUID()
  using(dir, {}, db => db.prepare(`
    INSERT OR IGNORE INTO actions (id, at, kind, actor, subject_kind, subject, cause, outcome, parent_id, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, action.at ?? Date.now(), action.kind, action.actor, action.subjectKind, action.subject,
    action.cause ?? null, action.outcome, action.parentId ?? null, action.detail ? JSON.stringify(action.detail) : null))
  return id
}

/** Sets the outcome and merges `detail` into the stored detail. The action goes up again on the next upload. */
export function updateAction(dir, id, { outcome, detail }) {
  check("outcome", outcome, ACTION_OUTCOMES, true)
  return using(dir, {}, (db) => {
    const row = db.prepare("SELECT outcome, detail FROM actions WHERE id = ?").get(id)
    if (!row) return false
    const merged = detail ? JSON.stringify({ ...(row.detail ? JSON.parse(row.detail) : {}), ...detail }) : row.detail
    db.prepare("UPDATE actions SET outcome = ?, detail = ?, uploaded_at = NULL WHERE id = ?").run(outcome ?? row.outcome, merged, id)
    return true
  })
}

/** Newest first. `after` keeps actions with `at` later than that epoch ms; `before` is a cursor from `actionCursor` and returns the page of older actions. */
export function listActions(dir, { after, before, limit = 100, subject, kind } = {}) {
  const where = []
  const values = []
  if (after !== undefined) {
    where.push("at > ?")
    values.push(after)
  }
  if (before) {
    const [at, id] = splitCursor(before)
    where.push("(at < ? OR (at = ? AND id < ?))")
    values.push(at, at, id)
  }
  if (subject) {
    where.push("subject = ?")
    values.push(subject)
  }
  if (kind) {
    where.push("kind = ?")
    values.push(kind)
  }
  const size = Math.min(Math.max(Math.trunc(limit) || 100, 1), MAX_LIMIT)
  return using(dir, { create: false }, db => db.prepare(
    `SELECT ${columns} FROM actions ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY at DESC, id DESC LIMIT ?`,
  ).all(...values, size).map(parse)) ?? []
}

export const actionCursor = row => `${row.at}.${row.id}`

function splitCursor(cursor) {
  const dot = String(cursor).indexOf(".")
  const at = Number(String(cursor).slice(0, dot))
  if (dot < 1 || !Number.isSafeInteger(at)) throw new Error("Use a cursor from an earlier result.")
  return [at, cursor.slice(dot + 1)]
}

/** Actions not yet uploaded, oldest first. */
export function pendingUpload(dir, { since, limit = 100 }) {
  return using(dir, { create: false }, db => db.prepare(
    `SELECT ${columns} FROM actions WHERE uploaded_at IS NULL AND at >= ? ORDER BY at, id LIMIT ?`,
  ).all(since, limit).map(parse)) ?? []
}

/** Marks uploaded actions, unless an update changed the outcome while they were in flight. */
export function markUploaded(dir, sent, now = Date.now()) {
  using(dir, {}, (db) => {
    const mark = db.prepare("UPDATE actions SET uploaded_at = ? WHERE id = ? AND outcome = ?")
    for (const { id, outcome } of sent) mark.run(now, id, outcome)
  })
}

/** After sharing is enabled again the server has nothing, so everything goes up once more. */
export function resetUploaded(dir) {
  using(dir, {}, db => db.exec("UPDATE actions SET uploaded_at = NULL"))
}
