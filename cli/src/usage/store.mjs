import { createHash, randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

export const DAY = 86_400_000

const dbPath = (data) => join(data, "usage", "usage.db")

export function open(data, { create = true } = {}) {
  const file = dbPath(data)
  const fresh = !existsSync(file)
  if (!create && fresh) return null
  mkdirSync(join(data, "usage"), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file, create ? {} : { readOnly: true })
  if (!create) return db
  if (fresh) chmodSync(file, 0o600)
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, cursor TEXT NOT NULL, mtime INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY, source TEXT NOT NULL, session TEXT, kind TEXT, name TEXT, server TEXT,
      ts INTEGER, end_ts INTEGER, duration_ms INTEGER, error INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS session_state (id TEXT PRIMARY KEY, project TEXT, status TEXT, state_at INTEGER);
    CREATE INDEX IF NOT EXISTS session_end ON events (end_ts) WHERE kind = 'session';
    CREATE INDEX IF NOT EXISTS events_ts ON events (coalesce(ts, end_ts));
  `)
  const version = db.prepare("PRAGMA user_version")
  if (version.get().user_version < 3) {
    try {
      db.exec("BEGIN IMMEDIATE")
      if (version.get().user_version < 3) {
        if (!db.prepare("PRAGMA table_info(events)").all().some(column => column.name === "invocation_id"))
          db.exec("ALTER TABLE events ADD COLUMN invocation_id TEXT")
        db.exec("DELETE FROM files; PRAGMA user_version = 3")
      }
      db.exec("COMMIT")
    } catch (error) {
      db.close()
      throw error
    }
  }
  return db
}

export function hasher(db) {
  let salt = db.prepare("SELECT value FROM meta WHERE key = 'salt'").get()?.value
  if (!salt) {
    salt = randomBytes(32).toString("hex")
    db.prepare("INSERT INTO meta (key, value) VALUES ('salt', ?)").run(salt)
  }
  return (...parts) => createHash("sha256").update([salt, ...parts].join("\0")).digest("hex").slice(0, 24)
}

const UPSERT = `
  INSERT INTO events (id, source, session, kind, name, server, ts, end_ts, duration_ms, error, invocation_id)
  VALUES (:id, :source, :session, :kind, :name, :server, :ts, :endTs, :durationMs, :error, :invocationId)
  ON CONFLICT (id) DO UPDATE SET
    session = coalesce(events.session, excluded.session),
    invocation_id = coalesce(events.invocation_id, excluded.invocation_id),
    kind = coalesce(CASE WHEN :measured THEN excluded.kind END, events.kind, excluded.kind),
    name = coalesce(CASE WHEN :measured THEN excluded.name END, events.name, excluded.name),
    server = coalesce(CASE WHEN :measured THEN excluded.server END, events.server, excluded.server),
    ts = coalesce(min(events.ts, excluded.ts), events.ts, excluded.ts),
    end_ts = coalesce(max(events.end_ts, excluded.end_ts), events.end_ts, excluded.end_ts),
    duration_ms = coalesce(CASE WHEN :measured THEN excluded.duration_ms END, events.duration_ms, excluded.duration_ms),
    error = max(events.error, excluded.error)`

export const writer = (db) => {
  const stmt = db.prepare(UPSERT)
  const state = db.prepare(`
    INSERT INTO session_state VALUES (?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      project = coalesce(session_state.project, excluded.project),
      status = CASE WHEN excluded.state_at >= coalesce(session_state.state_at, 0) THEN excluded.status ELSE session_state.status END,
      state_at = max(coalesce(session_state.state_at, 0), coalesce(excluded.state_at, 0))`)
  return (r) => {
    stmt.run({
      measured: r.measured ? 1 : 0, id: r.id, source: r.source, session: r.session ?? null, kind: r.kind ?? null, name: r.name ?? null, server: r.server ?? null,
      ts: r.ts ?? null, endTs: r.endTs ?? null, durationMs: r.durationMs ?? null, error: r.error ? 1 : 0,
      invocationId: r.invocationId ?? null,
    })
    if (r.project || r.status) state.run(r.id, r.project ?? null, r.status ?? null, r.stateAt ?? null)
  }
}

// A tool row's duration is the explicit one, or the gap between its call and its result.
const rows = (includeInvocation = false) => `
  SELECT rowid, ${includeInvocation ? "id, invocation_id, end_ts, " : ""}coalesce(ts, end_ts) AS at, source, session, kind, name, server, error,
    CASE WHEN duration_ms IS NOT NULL THEN duration_ms WHEN end_ts > ts THEN end_ts - ts END AS dur
  FROM events WHERE kind IS NOT NULL AND name IS NOT NULL`

export const summaryQuery = `
  SELECT strftime('%Y-%m-%d', at / 1000, 'unixepoch') AS day, kind, name, coalesce(server, '') AS server,
    count(*) AS calls, sum(error) AS errors, count(dur) AS timed, coalesce(sum(dur), 0) AS durationMs
  FROM (${rows()}) WHERE at >= ? AND at < ?
  GROUP BY day, kind, name, server ORDER BY day, kind, name, server LIMIT ? OFFSET ?`

export const recentQuery = `SELECT * FROM (${rows()}) WHERE at >= ? AND at < ? ORDER BY at DESC, rowid DESC LIMIT ? OFFSET ?`

export const skillSamplesQuery = `
  WITH activity AS (
    SELECT *, CASE WHEN server != '' THEN server || '/' || name ELSE name END AS label
    FROM (${rows(true)}) WHERE at >= ? AND at < ? AND kind != 'session'
  ), context AS (
    SELECT *, CASE WHEN session IS NOT NULL THEN lag(label) OVER history END AS previous,
              CASE WHEN session IS NOT NULL THEN lead(label) OVER history END AS next,
              CASE WHEN session IS NOT NULL THEN lag(kind) OVER history END AS previous_kind
    FROM activity
    WHERE id NOT IN (SELECT invocation_id FROM activity WHERE invocation_id IS NOT NULL)
    WINDOW history AS (PARTITION BY source, session ORDER BY at, rowid)
  ), skills AS (
    SELECT *, row_number() OVER (PARTITION BY name ORDER BY at, rowid) AS occurrence
    FROM context WHERE kind = 'skill'
  )
  SELECT skills.*, call.error AS read_error
  FROM skills LEFT JOIN events AS call ON call.id = skills.invocation_id
  WHERE occurrence % 3 = 1 ORDER BY at DESC, skills.rowid DESC LIMIT ? OFFSET ?`
