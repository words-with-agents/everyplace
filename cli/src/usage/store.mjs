import { createHash, randomBytes } from "node:crypto"
import { maintain, openLocalStore } from "../local-store.mjs"
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

export const DAY = 86_400_000
const MAX_UTC_DAY = 2_932_896 // 9999-12-31T00:00:00.000Z / DAY
const MAX_UTC_MS = MAX_UTC_DAY * DAY
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10)

export function utcDayRange(start, end) {
  if (!Number.isSafeInteger(start) || start < 0 || start >= MAX_UTC_MS || start % DAY !== 0) return null
  if (end === Infinity) return { startDay: utcDay(start), endDay: null }
  if (!Number.isSafeInteger(end) || end < 0 || end > MAX_UTC_MS || end % DAY !== 0) return null
  return { startDay: utcDay(start), endDay: utcDay(end) }
}

// Local usage reads all of history by default, so events stay two years. Their attribution, session and daily rollup rows go with them.
// meta (salt) and files (one scan cursor per transcript) are state, not history: dropping a cursor would re-read the whole transcript.
export const EVENT_KEEP_MS = 730 * DAY
const PRUNE_BATCH = 1000

function pruneExpiredUsage(db, now, collectDays) {
  const cutoff = Math.trunc(now - EVENT_KEEP_MS)
  if (!db.prepare("SELECT 1 FROM events WHERE coalesce(ts, end_ts) < ? AND coalesce(end_ts, ts) < ? LIMIT 1").get(cutoff, cutoff)) {
    return null
  }
  const dropEvents = db.prepare(`
    DELETE FROM events
    WHERE rowid IN (
      SELECT rowid FROM events
      WHERE coalesce(ts, end_ts) < ? AND coalesce(end_ts, ts) < ?
      LIMIT ?
    )
    RETURNING id, coalesce(ts, end_ts) AS at`)
  const dropAttribution = db.prepare("DELETE FROM model_attribution WHERE id IN (SELECT value FROM json_each(?))")
  const dropSessionState = db.prepare("DELETE FROM session_state WHERE id IN (SELECT value FROM json_each(?))")
  const expiredDayNums = collectDays ? new Set() : null
  while (true) {
    db.exec("BEGIN IMMEDIATE")
    let count = 0
    try {
      const batch = dropEvents.all(cutoff, cutoff, PRUNE_BATCH)
      count = batch.length
      if (count) {
        const ids = JSON.stringify(batch.map(row => row.id))
        dropAttribution.run(ids)
        dropSessionState.run(ids)
        if (expiredDayNums) {
          for (const row of batch) {
            if (row.at != null && row.at >= 0) expiredDayNums.add(Math.floor(row.at / DAY))
          }
        }
      }
      db.exec("COMMIT")
    } catch (error) {
      try { db.exec("ROLLBACK") } catch {}
      throw error
    }
    if (count < PRUNE_BATCH) break
  }
  return expiredDayNums
}

const TOKENS = ["input", "cache_read", "cache_write", "output"]

const dbPath = (data) => join(data, "usage", "usage.db")

export function isDailyCacheOk(db) {
  return db.prepare("SELECT value FROM meta WHERE key = 'daily_cache_ok'").get()?.value === "1"
}

export function dailyCacheReady(db) {
  const tables = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('meta', 'daily_summary', 'daily_tokens')").get()?.n
  if (tables !== 3) return false
  return isDailyCacheOk(db)
}

export function clearDailyCacheOk(db) {
  db.prepare("DELETE FROM meta WHERE key = 'daily_cache_ok'").run()
}

export function setDailyCacheOk(db) {
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('daily_cache_ok', '1')").run()
}

export function open(data, { create = true } = {}) {
  const file = dbPath(data)
  if (!create && !existsSync(file)) return null
  mkdirSync(join(data, "usage"), { recursive: true, mode: 0o700 })
  if (!create) return new DatabaseSync(file, { readOnly: true })
  const db = openLocalStore(file)
  db.exec(`
    PRAGMA cache_size = -16384;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, cursor TEXT NOT NULL, mtime INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY, source TEXT NOT NULL, session TEXT, kind TEXT, name TEXT, server TEXT,
      ts INTEGER, end_ts INTEGER, duration_ms INTEGER, error INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS model_attribution (id TEXT PRIMARY KEY, actor TEXT, run TEXT, cost_usd REAL);
    CREATE TABLE IF NOT EXISTS session_state (id TEXT PRIMARY KEY, project TEXT, status TEXT, state_at INTEGER);
    -- 2 years, same as events, pruned with events
    CREATE TABLE IF NOT EXISTS daily_summary (
      day TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, server TEXT NOT NULL,
      calls INTEGER NOT NULL, errors INTEGER NOT NULL, timed INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
      PRIMARY KEY (day, kind, name, server)
    ) WITHOUT ROWID;
    -- 2 years, same as events, pruned with events
    CREATE TABLE IF NOT EXISTS daily_tokens (
      day TEXT NOT NULL, source TEXT NOT NULL, name TEXT NOT NULL,
      calls INTEGER NOT NULL, input INTEGER, cache_read INTEGER, cache_write INTEGER, output INTEGER,
      PRIMARY KEY (day, source, name)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS session_end ON events (end_ts) WHERE kind = 'session';
    CREATE INDEX IF NOT EXISTS events_ts ON events (coalesce(ts, end_ts));
    CREATE INDEX IF NOT EXISTS events_model_ts ON events (ts) WHERE kind = 'model';
    CREATE TRIGGER IF NOT EXISTS events_daily_insert AFTER INSERT ON events
    WHEN EXISTS (SELECT 1 FROM meta WHERE key = 'daily_cache_ok')
    BEGIN
      DELETE FROM meta WHERE key = 'daily_cache_ok';
    END;
    CREATE TRIGGER IF NOT EXISTS events_daily_update AFTER UPDATE ON events
    WHEN EXISTS (SELECT 1 FROM meta WHERE key = 'daily_cache_ok')
    BEGIN
      DELETE FROM meta WHERE key = 'daily_cache_ok';
    END;
    CREATE TRIGGER IF NOT EXISTS events_daily_delete AFTER DELETE ON events
    WHEN EXISTS (SELECT 1 FROM meta WHERE key = 'daily_cache_ok')
    BEGIN
      DELETE FROM meta WHERE key = 'daily_cache_ok';
    END;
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
  db.exec(`
    CREATE INDEX IF NOT EXISTS events_skill_ts ON events (coalesce(ts, end_ts)) WHERE kind = 'skill' AND name IS NOT NULL;
    CREATE INDEX IF NOT EXISTS events_invocation ON events (invocation_id) WHERE invocation_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS events_session_activity ON events (source, session, coalesce(ts, end_ts)) WHERE kind IS NOT NULL AND kind NOT IN ('model', 'session') AND name IS NOT NULL;
  `)
  const now = Date.now()
  const maintained = maintain(db, { name: "usage", now, beforeCheckpoint: () => maintainUsage(db, now) })
  if (!maintained && !isDailyCacheOk(db)) rebuildDailyCache(db)
  return db
}

function maintainUsage(db, now) {
  // Older versions could commit event deletion before removing its children.
  if (!db.prepare("SELECT 1 FROM meta WHERE key = 'usage_orphans_cleaned'").get()) {
    db.exec(`
      DELETE FROM model_attribution WHERE NOT EXISTS (SELECT 1 FROM events WHERE events.id = model_attribution.id);
      DELETE FROM session_state WHERE NOT EXISTS (SELECT 1 FROM events WHERE events.id = session_state.id);
      INSERT OR IGNORE INTO meta VALUES ('usage_orphans_cleaned', '1');
    `)
  }
  const dvBefore = db.prepare("PRAGMA data_version").get().data_version
  const cacheWasOk = isDailyCacheOk(db)
  const expiredDayNums = pruneExpiredUsage(db, now, cacheWasOk)
  if (expiredDayNums?.size) {
    db.exec("BEGIN IMMEDIATE")
    try {
      // Hold the writer lock from the version check through cache publication.
      const dvAfter = db.prepare("PRAGMA data_version").get().data_version
      if (dvAfter === dvBefore) {
        refreshDailyDays(db, expiredDayNums)
        setDailyCacheOk(db)
      } else {
        rebuildDailyCacheInTx(db)
      }
      db.exec("COMMIT")
    } catch (error) {
      try { db.exec("ROLLBACK") } catch {}
      throw error
    }
  } else if (!isDailyCacheOk(db)) {
    rebuildDailyCache(db)
  }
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
    error = max(events.error, excluded.error)
  RETURNING coalesce(ts, end_ts) AS at`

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
    const row = stmt.get({
      measured: r.measured ? 1 : 0, id: r.id, source: r.source, session: r.session ?? null, kind: r.kind ?? null, name: r.name ?? null, server: r.server ?? null,
      ts: r.ts ?? null, endTs: r.endTs ?? null, durationMs: r.durationMs ?? null, error: r.error ? 1 : 0,
      invocationId: r.invocationId ?? null,
      input: r.tokens?.input ?? null, cacheRead: r.tokens?.cacheRead ?? null, cacheWrite: r.tokens?.cacheWrite ?? null, output: r.tokens?.output ?? null,
    })
    if (r.kind === "model") attribute.run(r.id, r.actor ?? null, r.run ?? null, r.costUsd ?? null)
    if (r.project || r.status) state.run(r.id, r.project ?? null, r.status ?? null, r.stateAt ?? null)
    return row?.at ?? null
  }
}

// A tool row's duration is the explicit one, or the gap between its call and its result.
const rows = `
  SELECT rowid, coalesce(ts, end_ts) AS at, source, session, kind, name, server, error,
    CASE WHEN duration_ms IS NOT NULL THEN duration_ms WHEN end_ts > ts THEN end_ts - ts END AS dur
  FROM events WHERE kind IS NOT NULL AND kind != 'model' AND name IS NOT NULL`

export const summaryQuery = `
  SELECT strftime('%Y-%m-%d', at / 1000, 'unixepoch') AS day, kind, name, coalesce(server, '') AS server,
    count(*) AS calls, sum(error) AS errors, count(dur) AS timed, coalesce(sum(dur), 0) AS durationMs
  FROM (${rows}) WHERE at >= ? AND at < ?
  GROUP BY day, kind, name, coalesce(server, '') ORDER BY day, kind, name, server LIMIT ? OFFSET ?`

export const recentQuery = `SELECT * FROM (${rows}) WHERE at >= ? AND at < ? ORDER BY at DESC, rowid DESC LIMIT ? OFFSET ?`

export const skillSamplesQuery = `
  WITH skills AS (
    SELECT e.rowid, e.id, e.invocation_id, e.end_ts, coalesce(e.ts, e.end_ts) AS at, e.source, e.session, e.kind, e.name, e.server, e.error,
      CASE WHEN e.duration_ms IS NOT NULL THEN e.duration_ms WHEN e.end_ts > e.ts THEN e.end_ts - e.ts END AS dur,
      CASE WHEN e.server != '' THEN e.server || '/' || e.name ELSE e.name END AS label,
      row_number() OVER (PARTITION BY e.name ORDER BY coalesce(e.ts, e.end_ts), e.rowid) AS occurrence
    FROM events e
    WHERE e.kind = 'skill' AND e.name IS NOT NULL
      AND coalesce(e.ts, e.end_ts) >= ?1 AND coalesce(e.ts, e.end_ts) < ?2
      AND NOT EXISTS (
        SELECT 1 FROM events inv
        WHERE inv.invocation_id = e.id
          AND coalesce(inv.ts, inv.end_ts) >= ?1 AND coalesce(inv.ts, inv.end_ts) < ?2
          AND inv.kind IS NOT NULL AND inv.kind NOT IN ('model', 'session') AND inv.name IS NOT NULL
      )
  ), samples AS (
    SELECT * FROM skills WHERE occurrence % 3 = 1 ORDER BY at DESC, rowid DESC LIMIT ?3 OFFSET ?4
  ), sample_sessions AS MATERIALIZED (
    SELECT DISTINCT source, session FROM samples WHERE session IS NOT NULL
  ), session_calls AS (
    SELECT e.rowid, e.source, e.session, e.kind, coalesce(e.ts, e.end_ts) AS at,
      CASE WHEN e.server != '' THEN e.server || '/' || e.name ELSE e.name END AS label
    FROM sample_sessions ss
    CROSS JOIN events e
    WHERE e.source = ss.source AND e.session = ss.session
      AND e.kind IS NOT NULL AND e.kind NOT IN ('model', 'session') AND e.name IS NOT NULL
      AND coalesce(e.ts, e.end_ts) >= ?1 AND coalesce(e.ts, e.end_ts) < ?2
      AND NOT EXISTS (
        SELECT 1 FROM events inv
        WHERE inv.invocation_id = e.id
          AND coalesce(inv.ts, inv.end_ts) >= ?1 AND coalesce(inv.ts, inv.end_ts) < ?2
          AND inv.kind IS NOT NULL AND inv.kind NOT IN ('model', 'session') AND inv.name IS NOT NULL
      )
  ), context AS (
    SELECT rowid, lag(label) OVER history AS previous, lead(label) OVER history AS next,
           lag(kind) OVER history AS previous_kind
    FROM session_calls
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

export const dailySummaryQuery = `
  SELECT day, kind, name, server, calls, errors, timed, duration_ms AS durationMs
  FROM daily_summary WHERE day >= ? AND day < ?
  ORDER BY day, kind, name, server LIMIT ? OFFSET ?`

export const dailySummaryFromQuery = `
  SELECT day, kind, name, server, calls, errors, timed, duration_ms AS durationMs
  FROM daily_summary WHERE day >= ?
  ORDER BY day, kind, name, server LIMIT ? OFFSET ?`

export const dailyTokensQuery = `
  SELECT day, source, name, calls, input, cache_read AS cacheRead, cache_write AS cacheWrite, output
  FROM daily_tokens WHERE day >= ? AND day < ?
  ORDER BY day, source, name`

export const dailyTokensFromQuery = `
  SELECT day, source, name, calls, input, cache_read AS cacheRead, cache_write AS cacheWrite, output
  FROM daily_tokens WHERE day >= ?
  ORDER BY day, source, name`

export function refreshDailyDays(db, dayNums) {
  const delSummary = db.prepare("DELETE FROM daily_summary WHERE day = ?")
  const insSummary = db.prepare(`
    INSERT INTO daily_summary (day, kind, name, server, calls, errors, timed, duration_ms)
    SELECT strftime('%Y-%m-%d', at / 1000, 'unixepoch') AS day, kind, name, coalesce(server, '') AS server,
      count(*) AS calls, sum(error) AS errors, count(dur) AS timed, coalesce(sum(dur), 0) AS duration_ms
    FROM (${rows}) WHERE at >= ? AND at < ?
    GROUP BY day, kind, name, coalesce(server, '')`)
  const delTokens = db.prepare("DELETE FROM daily_tokens WHERE day = ?")
  const insTokens = db.prepare(`
    INSERT INTO daily_tokens (day, source, name, calls, input, cache_read, cache_write, output)
    SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch') AS day, source, name, count(*) AS calls,
      sum(input) AS input, sum(cache_read) AS cache_read, sum(cache_write) AS cache_write, sum(output) AS output
    FROM events WHERE kind = 'model' AND name IS NOT NULL AND ts >= ? AND ts < ?
    GROUP BY day, source, name`)
  for (const dayNum of dayNums) {
    if (!Number.isSafeInteger(dayNum) || dayNum < 0 || dayNum >= MAX_UTC_DAY) continue
    const dayStart = dayNum * DAY
    const dayEnd = dayStart + DAY
    const day = utcDay(dayStart)
    delSummary.run(day)
    insSummary.run(dayStart, dayEnd)
    delTokens.run(day)
    insTokens.run(dayStart, dayEnd)
  }
}

export function rebuildDailyCacheInTx(db) {
  db.exec("DELETE FROM daily_summary; DELETE FROM daily_tokens")
  db.prepare(`
    INSERT INTO daily_summary (day, kind, name, server, calls, errors, timed, duration_ms)
    SELECT strftime('%Y-%m-%d', at / 1000, 'unixepoch') AS day, kind, name, coalesce(server, '') AS server,
      count(*) AS calls, sum(error) AS errors, count(dur) AS timed, coalesce(sum(dur), 0) AS duration_ms
    FROM (${rows}) WHERE at >= 0 AND at < ?
    GROUP BY day, kind, name, coalesce(server, '')`).run(MAX_UTC_MS)
  db.prepare(`
    INSERT INTO daily_tokens (day, source, name, calls, input, cache_read, cache_write, output)
    SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch') AS day, source, name, count(*) AS calls,
      sum(input) AS input, sum(cache_read) AS cache_read, sum(cache_write) AS cache_write, sum(output) AS output
    FROM events WHERE kind = 'model' AND name IS NOT NULL AND ts >= 0 AND ts < ?
    GROUP BY day, source, name`).run(MAX_UTC_MS)
  setDailyCacheOk(db)
}

export function rebuildDailyCache(db) {
  db.exec("BEGIN IMMEDIATE")
  try {
    rebuildDailyCacheInTx(db)
    db.exec("COMMIT")
  } catch (error) {
    try { db.exec("ROLLBACK") } catch {}
    throw error
  }
}
