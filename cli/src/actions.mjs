import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

// The local action log: one row for each thing Everyplace did on its own on this computer.
// Placeholder with the agreed interface; the action-log PR's version replaces it.

const columns = "id, at, kind, actor, subject_kind AS subjectKind, subject, cause, outcome, parent_id AS parentId, detail, uploaded_at AS uploadedAt"

function open(dir, { create = true } = {}) {
  const file = join(dir, "actions.db")
  const fresh = !existsSync(file)
  if (!create && fresh) return null
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file)
  if (fresh) chmodSync(file, 0o600)
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS actions (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL,
      subject_kind TEXT NOT NULL, subject TEXT NOT NULL, cause TEXT, outcome TEXT NOT NULL,
      parent_id TEXT, detail TEXT, uploaded_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS actions_at ON actions (at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS actions_subject ON actions (subject, at DESC);
  `)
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

/** Inserts one action and returns its id. A repeated id changes nothing. */
export function recordAction(dir, action) {
  const id = action.id ?? randomUUID()
  using(dir, {}, db => db.prepare(`
    INSERT OR IGNORE INTO actions (id, at, kind, actor, subject_kind, subject, cause, outcome, parent_id, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, action.at ?? Date.now(), action.kind, action.actor, action.subjectKind, action.subject,
    action.cause ?? null, action.outcome, action.parentId ?? null, action.detail ? JSON.stringify(action.detail) : null))
  return id
}

/** Sets the outcome and merges `detail` into the stored detail. */
export function updateAction(dir, id, { outcome, detail }) {
  return using(dir, {}, (db) => {
    const row = db.prepare("SELECT outcome, detail FROM actions WHERE id = ?").get(id)
    if (!row) return false
    const merged = detail ? JSON.stringify({ ...(row.detail ? JSON.parse(row.detail) : {}), ...detail }) : row.detail
    db.prepare("UPDATE actions SET outcome = ?, detail = ?, uploaded_at = NULL WHERE id = ?").run(outcome ?? row.outcome, merged, id)
    return true
  })
}

/** Newest first. `after` keeps actions with `at` later than that epoch ms. */
export function listActions(dir, { after, limit = 100, subject, kind } = {}) {
  const where = []
  const values = []
  if (after !== undefined) {
    where.push("at > ?")
    values.push(after)
  }
  if (subject) {
    where.push("subject = ?")
    values.push(subject)
  }
  if (kind) {
    where.push("kind = ?")
    values.push(kind)
  }
  return using(dir, { create: false }, db => db.prepare(
    `SELECT ${columns} FROM actions ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY at DESC, id DESC LIMIT ?`,
  ).all(...values, Math.min(Math.max(Math.trunc(limit) || 100, 1), 500)).map(row => ({ ...row, detail: row.detail ? JSON.parse(row.detail) : null }))) ?? []
}
