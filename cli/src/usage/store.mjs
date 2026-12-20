import { createHash, randomBytes } from "node:crypto"
import { maintain, openLocalStore } from "../local-store.mjs"
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

export const DAY = 86_400_000

// Local usage reads all of history by default, so events stay two years. Their attribution and session rows go with them.
// meta (salt) and files (one scan cursor per transcript) are state, not history: dropping a cursor would re-read the whole transcript.
export const EVENT_KEEP_MS = 730 * DAY
const usageBudgets = now => [
  { table: "events", column: "coalesce(end_ts, ts)", before: now - EVENT_KEEP_MS },
  { table: "model_attribution", where: "id NOT IN (SELECT id FROM events)" },
  { table: "session_state", where: "id NOT IN (SELECT id FROM events)" },
]

const TOKENS = ["input", "cache_read", "cache_write", "output"]

const dbPath = (data) => join(data, "usage", "usage.db")

export function open(data, { create = true } = {}) {
  const file = dbPath(data)
  if (!create && !existsSync(file)) return null
  mkdirSync(join(data, "usage"), { recursive: true, mode: 0o700 })
  if (!create) return new DatabaseSync(file, { readOnly: true })
  const db = openLocalStore(file)
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, cursor TEXT NOT NULL, mtime INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY, source TEXT NOT NULL, session TEXT, kind TEXT, name TEXT, server TEXT,
      ts INTEGER, end_ts INTEGER, duration_ms INTEGER, error INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS model_attribution (id TEXT PRIMARY KEY, actor TEXT, run TEXT, cost_usd REAL);
    CREATE TABLE IF NOT EXISTS session_state (id TEXT PRIMARY KEY, project TEXT, status TEXT, state_at INTEGER);
    CREATE INDEX IF NOT EXISTS session_end ON events (end_ts) WHERE kind = 'session';
    CREATE INDEX IF NOT EXISTS events_ts ON events (coalesce(ts, end_ts));
    CREATE INDEX IF NOT EXISTS events_model_ts ON events (ts) WHERE kind = 'model';
  `)
  const version = db.prepare("PRAGMA user_version")
  if (version.get().user_version < 4) {
    try {
      db.exec("BEGIN IMMEDIATE")
      if (version.get().user_version < 4) {
        const columns = db.prepare("PRAGMA table_info(events)").all().map(column => column.name)
        for (const column of ["invocation_id TEXT", ...TOKENS.map(name => `${name} INTEGER`)])
          if (!columns.includes(column.split(" ")[0])) db.exec(`ALTER TABLE events ADD COLUMN ${column}`)
        db.exec("DELETE FROM files; PRAGMA user_version = 4")
      }
      db.exec("COMMIT")
    } catch (error) {
      db.close()
      throw error
    }
  }
  maintain(db, { name: "usage", budgets: usageBudgets(Date.now()) })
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
  INSERT INTO events (id, source, session, kind, name, server, ts, end_ts, duration_ms, error, invocation_id, input, cache_read, cache_write, output)
  VALUES (:id, :source, :session, :kind, :name, :server, :ts, :endTs, :durationMs, :error, :invocationId, :input, :cacheRead, :cacheWrite, :output)
  ON CONFLICT (id) DO UPDATE SET
    input = max(events.input, excluded.input), cache_read = max(events.cache_read, excluded.cache_read),
    cache_write = max(events.cache_write, excluded.cache_write), output = max(events.output, excluded.output),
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
  const attribute = db.prepare(`
    INSERT INTO model_attribution VALUES (?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      actor = CASE WHEN actor = 'human' AND excluded.actor = 'automation' AND run IS excluded.run
        THEN excluded.actor ELSE coalesce(actor, excluded.actor) END,
      run = coalesce(run, excluded.run),
      cost_usd = coalesce(max(cost_usd, excluded.cost_usd), cost_usd, excluded.cost_usd)`)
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
      input: r.tokens?.input ?? null, cacheRead: r.tokens?.cacheRead ?? null, cacheWrite: r.tokens?.cacheWrite ?? null, output: r.tokens?.output ?? null,
    })
    if (r.kind === "model") attribute.run(r.id, r.actor ?? null, r.run ?? null, r.costUsd ?? null)
    if (r.project || r.status) state.run(r.id, r.project ?? null, r.status ?? null, r.stateAt ?? null)
  }
}

// A tool row's duration is the explicit one, or the gap between its call and its result.
const rows = (includeInvocation = false) => `
  SELECT rowid, ${includeInvocation ? "id, invocation_id, end_ts, " : ""}coalesce(ts, end_ts) AS at, source, session, kind, name, server, error,
    CASE WHEN duration_ms IS NOT NULL THEN duration_ms WHEN end_ts > ts THEN end_ts - ts END AS dur
  FROM events WHERE kind IS NOT NULL AND kind != 'model' AND name IS NOT NULL`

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
  ), calls AS (
    SELECT * FROM activity
    WHERE id NOT IN (SELECT invocation_id FROM activity WHERE invocation_id IS NOT NULL)
  ), skills AS (
    SELECT *, row_number() OVER (PARTITION BY name ORDER BY at, rowid) AS occurrence
    FROM calls WHERE kind = 'skill'
  ), samples AS (
    SELECT * FROM skills WHERE occurrence % 3 = 1 ORDER BY at DESC, rowid DESC LIMIT ? OFFSET ?
  ), context AS (
    SELECT rowid, lag(label) OVER history AS previous, lead(label) OVER history AS next,
           lag(kind) OVER history AS previous_kind
    FROM calls WHERE (source, session) IN (SELECT source, session FROM samples)
    WINDOW history AS (PARTITION BY source, session ORDER BY at, rowid)
  )
  SELECT samples.*, context.previous, context.next, context.previous_kind, call.error AS read_error
  FROM samples LEFT JOIN context ON context.rowid = samples.rowid
  LEFT JOIN events AS call ON call.id = samples.invocation_id
  ORDER BY samples.at DESC, samples.rowid DESC`

// Streaming repeats a message, so each id keeps its largest count per field.
export const tokensQuery = `
  SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch') AS day, source, name, count(*) AS calls,
    sum(input) AS input, sum(cache_read) AS cacheRead, sum(cache_write) AS cacheWrite, sum(output) AS output
  FROM events WHERE kind = 'model' AND name IS NOT NULL AND ts >= ? AND ts < ?
  GROUP BY day, source, name ORDER BY day, source, name`
