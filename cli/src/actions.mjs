import { randomUUID } from "node:crypto"
import { maintain, openLocalStore } from "./local-store.mjs"
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { ACTION_ACTORS, ACTION_CAUSES, ACTION_KINDS, ACTION_OUTCOMES, ACTION_SUBJECTS } from "../../shared/action-constants.ts"

export { ACTION_ACTORS, ACTION_CAUSES, ACTION_KINDS, ACTION_OUTCOMES, ACTION_SUBJECTS }

const MAX_LIMIT = 500
// The server keeps 30 days of uploads and the list pages through local history, so 90 days is plenty.
const ACTION_KEEP_MS = 90 * 86_400_000
const MAINTAIN_EVERY_MS = 3_600_000
const BUSY_TIMEOUT_MS = 30_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const columns = "id, at, kind, actor, subject_kind AS subjectKind, subject, cause, outcome, parent_id AS parentId, detail"

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS actions (
    id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL,
    subject_kind TEXT NOT NULL, subject TEXT NOT NULL, cause TEXT, outcome TEXT NOT NULL,
    parent_id TEXT, detail TEXT
  );
  CREATE INDEX IF NOT EXISTS actions_at ON actions (at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS actions_kind ON actions (kind, at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS actions_subject_id ON actions (subject, at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS actions_subject_kind ON actions (subject, kind, at DESC, id DESC);
  DROP INDEX IF EXISTS actions_subject;
`

const INSERT_SQL = `
  INSERT OR IGNORE INTO actions (id, at, kind, actor, subject_kind, subject, cause, outcome, parent_id, detail)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
const SELECT_FOR_UPDATE_SQL = "SELECT outcome, detail FROM actions WHERE id = ?"
const UPDATE_SQL = "UPDATE actions SET outcome = ?, detail = ? WHERE id = ?"
const SCHEMA_CHECK_SQL = "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('actions', 'actions_at', 'actions_subject_id', 'actions_kind', 'actions_subject_kind')"
const TABLE_CHECK_SQL = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'actions'"
const MAINTAIN_CHECK_SQL = "SELECT at FROM store_maintenance WHERE name = 'actions'"

const handles = new WeakMap()

function isDb(target) {
  return target != null && typeof target === "object" && typeof target.prepare === "function"
}

function check(name, value, allowed, optional) {
  if (optional && value == null) return
  if (!allowed.includes(value)) throw new Error(`Action ${name} must be one of ${allowed.join(", ")}.`)
}

function handleState(db) {
  let state = handles.get(db)
  if (!state) {
    state = { schemaReady: false, hasTable: false }
    handles.set(db, state)
  }
  return state
}

function hasTable(db) {
  const state = handleState(db)
  if (state.hasTable || state.schemaReady) return true
  if (db.prepare(TABLE_CHECK_SQL).get()) {
    state.hasTable = true
    return true
  }
  return false
}

function ensureSchema(db, { seedMaintain = false } = {}) {
  const state = handleState(db)
  if (state.schemaReady) return state
  if (db.prepare(SCHEMA_CHECK_SQL).get().n !== 5) {
    const create = () => {
      if (db.prepare(SCHEMA_CHECK_SQL).get().n === 5) return
      db.exec(SCHEMA)
      if (seedMaintain) {
        db.exec("CREATE TABLE IF NOT EXISTS store_maintenance (name TEXT PRIMARY KEY, at INTEGER NOT NULL)")
        db.prepare("INSERT OR IGNORE INTO store_maintenance VALUES ('actions', ?)").run(Date.now())
      }
    }
    if (db.isTransaction) {
      create()
    } else {
      db.exec("BEGIN IMMEDIATE")
      try {
        create()
        db.exec("COMMIT")
      } catch (error) {
        try { db.exec("ROLLBACK") } catch {}
        throw error
      }
    }
  }
  state.schemaReady = true
  state.hasTable = true
  return state
}

/** Runs retention cleanup on an open `actions.db` handle at most once per hour. */
export function maintainActions(db, now = Date.now()) {
  if (!hasTable(db)) return false
  try {
    const state = handleState(db)
    const last = (state.maintainCheck ??= db.prepare(MAINTAIN_CHECK_SQL)).get()
    if (last && last.at > now - MAINTAIN_EVERY_MS) return false
  } catch {
    // store_maintenance does not exist yet; let maintain() create it.
  }
  return maintain(db, { name: "actions", now, budgets: [{ table: "actions", column: "at", before: now - ACTION_KEEP_MS }] })
}

/** Opens `actions.db` for repeated reads or writes. Close the returned handle when done. */
export function openActions(dir, { create = true } = {}) {
  const file = join(dir, "actions.db")
  if (!create && !existsSync(file)) return null
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!create) return new DatabaseSync(file, { readOnly: true, timeout: BUSY_TIMEOUT_MS })
  // Several processes write here: the supervisor, webhooks, rotation and sync. The rollback journal stays on because
  // switching a new file to WAL ignores the timeout and fails when two of them start together.
  const db = openLocalStore(file, { wal: false, busyMs: BUSY_TIMEOUT_MS })
  db.exec("PRAGMA synchronous = NORMAL")
  ensureSchema(db, { seedMaintain: true })
  return db
}

function using(target, { create = true, writable = true, maintain: runMaintain = false } = {}, run) {
  if (isDb(target)) return run(target)
  const file = join(target, "actions.db")
  if (!create && !existsSync(file)) return undefined
  let db
  if (writable) {
    if (create) {
      db = openActions(target, { create: true })
    } else {
      db = openLocalStore(file, { wal: false, busyMs: BUSY_TIMEOUT_MS })
      db.exec("PRAGMA synchronous = NORMAL")
    }
  } else {
    db = new DatabaseSync(file, { readOnly: true, timeout: BUSY_TIMEOUT_MS })
  }
  try {
    if (runMaintain) maintainActions(db)
    return run(db)
  } finally {
    db.close()
  }
}

const parse = row => ({ ...row, detail: row.detail ? JSON.parse(row.detail) : null })

/** Inserts one action and returns its id. A repeated id changes nothing. `detail` is a small object that stays on this computer unless a field is allow-listed for link readers. */
export function recordAction(target, action) {
  check("kind", action.kind, ACTION_KINDS)
  check("actor", action.actor, ACTION_ACTORS)
  check("subjectKind", action.subjectKind, ACTION_SUBJECTS)
  check("cause", action.cause, ACTION_CAUSES, true)
  check("outcome", action.outcome, ACTION_OUTCOMES)
  if (action.id !== undefined && !UUID.test(action.id)) throw new Error("Action id must be a lowercase uuid.")
  if (action.parentId != null && !UUID.test(action.parentId)) throw new Error("Action parentId must be a lowercase uuid.")
  if (!action.subject || typeof action.subject !== "string") throw new Error("Action subject must be a non-empty string.")
  const id = action.id ?? randomUUID()
  using(target, { create: true, writable: true, maintain: true }, (db) => {
    const state = ensureSchema(db)
    ;(state.insert ??= db.prepare(INSERT_SQL)).run(
      id, action.at ?? Date.now(), action.kind, action.actor, action.subjectKind, action.subject,
      action.cause ?? null, action.outcome, action.parentId ?? null, action.detail ? JSON.stringify(action.detail) : null)
  })
  return id
}

/** Sets the outcome and merges `detail` into the stored detail. */
export function updateAction(target, id, { outcome, detail }) {
  check("outcome", outcome, ACTION_OUTCOMES, true)
  return using(target, { create: false, writable: true }, (db) => {
    if (!hasTable(db)) return false
    const state = handleState(db)
    const row = (state.selectForUpdate ??= db.prepare(SELECT_FOR_UPDATE_SQL)).get(id)
    if (!row) return false
    const merged = detail ? JSON.stringify({ ...(row.detail ? JSON.parse(row.detail) : {}), ...detail }) : row.detail
    ;(state.update ??= db.prepare(UPDATE_SQL)).run(outcome ?? row.outcome, merged, id)
    return true
  }) ?? false
}

/** Newest first. `after` keeps actions with `at` later than that epoch ms; `before` is a cursor from `actionCursor` and returns the page of older actions. */
export function listActions(target, { after, before, limit = 100, subject, kind } = {}) {
  const where = []
  const values = []
  if (after !== undefined) {
    where.push("at > ?")
    values.push(after)
  }
  if (before) {
    const [at, id] = splitCursor(before)
    where.push("(at, id) < (?, ?)")
    values.push(at, id)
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
  return using(target, { create: false, writable: false }, (db) => {
    if (!hasTable(db)) return []
    return db.prepare(
      `SELECT ${columns} FROM actions ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY at DESC, id DESC LIMIT ?`,
    ).all(...values, size).map(parse)
  }) ?? []
}

export const actionCursor = row => `${row.at}.${row.id}`

function splitCursor(cursor) {
  const dot = String(cursor).indexOf(".")
  const at = Number(String(cursor).slice(0, dot))
  if (dot < 1 || !Number.isSafeInteger(at)) throw new Error("Use a cursor from an earlier result.")
  return [at, cursor.slice(dot + 1)]
}
