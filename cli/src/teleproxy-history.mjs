import { existsSync } from "node:fs"
import { join } from "node:path"
import { maintain, openLocalStore } from "./local-store.mjs"
import { DatabaseSync } from "node:sqlite"

// Teleproxy quota history, kept only on the primary. `teleproxy share` records every report here and
// `everyplace link serve` reads it for a paired browser. The cloud never gets a copy.
// Only what the report already carries is stored: the hashed account id, its label, and numbers.

const HOUR = 3_600_000
const DAY = 24 * HOUR
const HOURLY_DAYS = 90
const DAILY_DAYS = 730
const ROW_LIMIT = 5000
/** A window that gains at least this many points before it was due to renew was reset early. */
const RESET_JUMP = 20

const fileIn = data => join(data, "teleproxy-history.sqlite")

export function openHistory(data, { create = true } = {}) {
  const path = fileIn(data)
  if (!create) {
    if (!existsSync(path)) return null
    const db = new DatabaseSync(path, { readOnly: true })
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY;")
    return db
  }
  const db = openLocalStore(path)
  db.exec(`
    PRAGMA temp_store = MEMORY;
    -- One maintenance marker per task. Hourly snapshots last 90 days, daily summaries two years.
    -- Keep transition events indefinitely and one baseline per account while readings remain.
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS snapshots (
      account_id TEXT NOT NULL, hour INTEGER NOT NULL, provider TEXT NOT NULL, name TEXT NOT NULL, state TEXT NOT NULL,
      session_left REAL, session_renews INTEGER, week_left REAL, week_renews INTEGER, limit_left REAL,
      plan TEXT, credits INTEGER, credit_kind TEXT, next_expiry INTEGER,
      PRIMARY KEY (account_id, hour)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS snapshots_hour ON snapshots (hour, account_id);
    CREATE TABLE IF NOT EXISTS daily (
      account_id TEXT NOT NULL, day INTEGER NOT NULL, provider TEXT NOT NULL, name TEXT NOT NULL,
      session_min REAL, week_min REAL, limit_min REAL, session_left REAL, week_left REAL, limit_left REAL,
      plan TEXT, credits INTEGER, credit_kind TEXT,
      PRIMARY KEY (account_id, day)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS daily_day ON daily (day, account_id);
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY, at INTEGER NOT NULL, account_id TEXT NOT NULL, kind TEXT NOT NULL, window TEXT,
      delta REAL, credit_kind TEXT, expires_at INTEGER, source TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_at ON events (at DESC);
    CREATE INDEX IF NOT EXISTS events_account ON events (account_id, at DESC);
    CREATE TABLE IF NOT EXISTS last_state (
      account_id TEXT PRIMARY KEY, state TEXT NOT NULL, plan TEXT, session_left REAL, session_renews INTEGER,
      week_left REAL, week_renews INTEGER, credits INTEGER, credit_kind TEXT, expiries TEXT NOT NULL
    ) WITHOUT ROWID;
  `)
  return db
}

const leastModel = account =>
  account.provider === "antigravity" ? account.models.reduce((least, model) => Math.min(least, model.left), Infinity) : Infinity

/** Entries of `next` that `previous` does not have, and entries of `previous` that `next` no longer has, as multisets. */
function difference(previous, next) {
  const left = [...previous]
  const added = []
  for (const value of next) {
    const index = left.indexOf(value)
    if (index < 0) added.push(value)
    else left.splice(index, 1)
  }
  return { removed: left, added }
}

function detect(before, account, now, source) {
  const events = []
  const add = event => events.push({ at: now, account_id: account.id, source, window: null, delta: null, credit_kind: null, expires_at: null, ...event })
  const expiries = account.creditExpiries ?? []
  const credits = account.credits
  const was = before.credits
  if (credits != null && was !== null) {
    const previous = JSON.parse(before.expiries)
    const { removed, added } = difference(previous, expiries)
    const complete = previous.length === was && expiries.length === credits
    const losses = complete ? removed.length : Math.max(0, was - credits)
    const gains = complete ? added.length : Math.max(0, credits - was)
    const expired = Math.min(removed.filter(at => at <= now).length, losses)
    for (let i = 0; i < losses; i++)
      add({ kind: i < expired ? "credit_expired" : "credit_spent", delta: -1, credit_kind: before.credit_kind })
    for (let i = 0; i < gains; i++)
      add({ kind: "credit_granted", delta: 1, credit_kind: account.creditKind ?? before.credit_kind, expires_at: added[i] ?? null })
  }
  for (const window of ["session", "week"]) {
    const left = account[window]?.left
    const earlier = before[`${window}_left`]
    const due = before[`${window}_renews`]
    if (left !== undefined && earlier !== null && left - earlier >= RESET_JUMP && due !== null && due > now)
      add({ kind: "window_reset", window, delta: left - earlier })
  }
  if (account.state !== before.state) add({ kind: "state_changed" })
  // A failed quota read has no plan. Only two known plans can differ.
  if (account.plan != null && before.plan !== null && account.plan !== before.plan) add({ kind: "plan_changed" })
  return events
}

/**
 * Stores one report: a row per account for the current hour (the last reading of the hour wins) and an
 * event for every change in credits, early window resets, sign-in state and plan since the last report.
 * Only the account targeted by a successful reset gets Everyplace attribution.
 */
export function recordReport(db, accounts, { now = Date.now(), resetAccount } = {}) {
  const hour = Math.floor(now / HOUR) * HOUR
  const snapshot = db.prepare("INSERT OR REPLACE INTO snapshots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
  const state = db.prepare("INSERT OR REPLACE INTO last_state VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
  const last = db.prepare("SELECT * FROM last_state WHERE account_id = ?")
  const insert = db.prepare("INSERT INTO events (at, account_id, kind, window, delta, credit_kind, expires_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
  db.exec("BEGIN IMMEDIATE")
  try {
    for (const account of accounts) {
      const expiries = account.creditExpiries ?? []
      const before = last.get(account.id)
      const source = account.id === resetAccount ? "everyplace" : "observed"
      if (before) for (const e of detect(before, account, now, source)) insert.run(e.at, e.account_id, e.kind, e.window, e.delta, e.credit_kind, e.expires_at, e.source)
      const worst = leastModel(account)
      snapshot.run(account.id, hour, account.provider, account.name, account.state,
        account.session?.left ?? null, account.session?.renews ?? null, account.week?.left ?? null, account.week?.renews ?? null,
        Number.isFinite(worst) ? worst : null, account.plan ?? null, account.credits, account.creditKind ?? null, expiries.length ? Math.min(...expiries) : null)
      state.run(account.id, account.state, account.plan ?? before?.plan ?? null, account.session?.left ?? null, account.session?.renews ?? null,
        account.week?.left ?? null, account.week?.renews ?? null, account.credits ?? before?.credits ?? null,
        account.credits == null ? before?.credit_kind ?? null : account.creditKind ?? null,
        account.credits == null ? before?.expiries ?? "[]" : JSON.stringify(expiries))
    }
    db.exec("COMMIT")
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
  compact(db, now)
  maintain(db, { now })
}

const meta = (db, key) => db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value
const setMeta = (db, key, value) => db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(key, String(value))
const WIDE_ROLLUP_DAYS = 20

/**
 * Once a day: hourly rows older than 90 days become one row per account and day, daily rows older than two
 * years go, and the file is vacuumed weekly. Events stay, there are only a few a month.
 */
export function compact(db, now = Date.now()) {
  const today = Math.floor(now / DAY)
  if (meta(db, "compacted") === String(today)) return
  // Whole days only, so a day is never half in each table.
  const cutoff = Math.floor((now - HOURLY_DAYS * DAY) / DAY) * DAY
  db.exec("BEGIN IMMEDIATE")
  try {
    db.prepare(`
      INSERT OR REPLACE INTO daily (
        account_id, day, provider, name,
        session_min, week_min, limit_min,
        session_left, week_left, limit_left, plan, credits, credit_kind
      )
      SELECT g.account_id, g.day, s.provider, s.name,
        g.session_min, g.week_min, g.limit_min,
        s.session_left, s.week_left, s.limit_left, s.plan, s.credits, s.credit_kind
      FROM (
        SELECT account_id, (hour / 86400000) * 86400000 AS day,
          min(session_left) AS session_min, min(week_left) AS week_min, min(limit_left) AS limit_min,
          max(hour) AS last_hour
        FROM snapshots
        WHERE +hour < ?
        GROUP BY account_id, (hour / 86400000)
      ) g
      JOIN snapshots s ON s.account_id = g.account_id AND s.hour = g.last_hour
    `).run(cutoff)
    db.prepare("DELETE FROM snapshots WHERE hour < ?").run(cutoff)
    db.prepare("DELETE FROM daily WHERE day < ?").run(now - DAILY_DAYS * DAY)
    db.exec("DELETE FROM last_state WHERE NOT EXISTS (SELECT 1 FROM snapshots s WHERE s.account_id = last_state.account_id) AND NOT EXISTS (SELECT 1 FROM daily d WHERE d.account_id = last_state.account_id)")
    setMeta(db, "compacted", today)
    db.exec("COMMIT")
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
  const week = Math.floor(today / 7)
  if (meta(db, "vacuumed") !== String(week)) {
    if ((db.prepare("PRAGMA freelist_count").get()?.freelist_count ?? 0) > 0) {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM")
    }
    setMeta(db, "vacuumed", week)
  }
}

export const clampLimit = (value, max) => Math.min(Math.max(1, Math.floor(value)), max)

function rollUpDays(db, { account, start, to, after, afterAccount, limit }) {
  // Single-account seeks PK (account_id, hour); wide multi-account scans WITHOUT ROWID PK
  // sequentially (+hour bypasses snapshots_hour); narrow windows use snapshots_hour.
  const where = account
    ? "account_id = ? AND hour >= ? AND hour <= ?"
    : to - start >= WIDE_ROLLUP_DAYS * DAY
      ? "+hour >= ? AND +hour <= ?"
      : "hour >= ? AND hour <= ?"
  const whereArgs = account ? [account, start, to] : [start, to]
  return db.prepare(`
    SELECT g.account_id, g.day,
      g.session_min, g.week_min, g.limit_min,
      s.session_left, s.week_left, s.limit_left, s.plan, s.credits, s.credit_kind
    FROM (
      SELECT account_id, (hour / 86400000) * 86400000 AS day,
        min(session_left) AS session_min, min(week_left) AS week_min, min(limit_left) AS limit_min,
        max(hour) AS last_hour
      FROM snapshots
      WHERE ${where}
      GROUP BY account_id, (hour / 86400000)
      HAVING ((hour / 86400000) * 86400000, account_id) > (?, ?)
      ORDER BY day, account_id
      LIMIT ?
    ) g
    JOIN snapshots s ON s.account_id = g.account_id AND s.hour = g.last_hour
    ORDER BY g.day, g.account_id
  `).all(...whereArgs, after, afterAccount, limit)
}

function readSnapshotDays(db, query) {
  if (query.account) return rollUpDays(db, query)
  const { start, to, after, afterAccount, limit } = query
  // Skip gaps and use the first populated day to estimate how many more days fit on the page.
  const next = db.prepare("SELECT hour FROM snapshots WHERE hour >= ? AND hour <= ? ORDER BY hour LIMIT 1")
  const rows = []
  for (let from = start, days = 1; rows.length < limit;) {
    const first = next.get(from, to)?.hour
    if (first === undefined) break
    from = (Math.floor(first / DAY) + days) * DAY
    const found = rollUpDays(db, { start: first, to: Math.min(to, from - 1), after, afterAccount, limit: limit - rows.length })
    rows.push(...found)
    // The cursor can leave a single account in the first day, so never grow more than four times at once.
    days = Math.min(days * 4, Math.ceil((limit - rows.length) * days / Math.max(1, found.length)))
  }
  return rows
}

/** Rows between `from` and `to` (ms). `hour` reads the hourly table; `day` also folds in the hours not yet compacted. */
export function readHistory(db, { account, from = 0, to = Date.now(), resolution = "hour", after = -1, afterAccount = "", limit = ROW_LIMIT } = {}) {
  const max = clampLimit(limit, ROW_LIMIT)
  const filter = account ? " AND account_id = ?" : ""
  // The cursor can leave more accounts in the same hour or day.
  const start = Math.max(from, after)
  const args = account ? [start, to, account] : [start, to]
  if (resolution === "hour") {
    return db.prepare(`SELECT account_id AS account, hour AS at, state, session_left AS session, week_left AS week, limit_left AS "limit",
      plan, credits, credit_kind AS creditKind, next_expiry AS nextExpiry FROM snapshots WHERE hour >= ? AND hour <= ?${filter}
      AND (hour, account_id) > (?, ?) ORDER BY hour, account_id LIMIT ?`).all(...args, after, afterAccount, max)
  }
  const old = db.prepare(`SELECT * FROM daily WHERE day >= ? AND day <= ?${filter}
    AND (day, account_id) > (?, ?) ORDER BY day, account_id LIMIT ?`).all(...args, after, afterAccount, max)
  const firstSnap = old.length === max
    ? db.prepare(`SELECT hour FROM snapshots WHERE hour >= ? AND hour <= ?${filter} ORDER BY hour LIMIT 1`).get(...args)?.hour
    : undefined
  const skipRecent = old.length === max && (firstSnap === undefined || old[max - 1].day < Math.floor(firstSnap / DAY) * DAY)
  const recent = skipRecent
    ? []
    : readSnapshotDays(db, { account, start, to, after, afterAccount, limit: max })
  const rows = old.length && recent.length
    ? [...old, ...recent].sort((a, b) => a.day - b.day || a.account_id.localeCompare(b.account_id)).slice(0, max)
    : old.length ? old : recent
  return rows.map(r => ({
    account: r.account_id, at: r.day, session: r.session_left, week: r.week_left, limit: r.limit_left,
    sessionMin: r.session_min, weekMin: r.week_min, limitMin: r.limit_min, plan: r.plan, credits: r.credits, creditKind: r.credit_kind,
  }))
}

function* dailyReadings(db, from, to) {
  for (let after = -1, afterAccount = "";;) {
    const page = readHistory(db, { from, to, resolution: "day", after, afterAccount })
    yield* page
    if (page.length < ROW_LIMIT) return
    ;({ at: after, account: afterAccount } = page.at(-1))
  }
}

/**
 * One row per account, sorted by account: `week[i]` and `limit[i]` are the readings at `from + i * step`, null where
 * there is none. Slots fill the gaps, so the range never goes past now or spans more than its table keeps.
 */
export function readSeries(db, { resolution = "hour", from = 0, to = Date.now(), afterAccount = "" } = {}) {
  const hourly = resolution === "hour"
  const step = hourly ? HOUR : DAY
  const end = Math.min(to, Date.now())
  const start = Math.max(from, end - (hourly ? HOURLY_DAYS : DAILY_DAYS) * DAY)
  const readings = hourly
    ? db.prepare(`SELECT account_id AS account, hour AS at, week_left AS week, limit_left AS "limit"
        FROM snapshots WHERE hour >= ? AND hour <= ? ORDER BY hour`).iterate(start, end)
    : dailyReadings(db, start, end)
  const series = new Map()
  for (const { account, at, week, limit } of readings) {
    if (account <= afterAccount) continue
    const slot = Math.floor(at / step)
    let row = series.get(account)
    if (!row) series.set(account, row = { account, from: slot * step, step, week: [], limit: [] })
    // Readings come oldest first, so a slot is never before the first one. The last reading of a slot wins.
    const i = slot - row.from / step
    while (row.week.length <= i) {
      row.week.push(null)
      row.limit.push(null)
    }
    row.week[i] = week ?? row.week[i]
    row.limit[i] = limit ?? row.limit[i]
  }
  const rows = [...series.values()].sort((a, b) => a.account < b.account ? -1 : 1)
  for (const row of rows) if (row.limit.every(value => value === null)) delete row.limit
  return rows
}

/** Newest first. `before` and `beforeId` identify the last event on the previous page. */
export function readEvents(db, { account, before = Number.MAX_SAFE_INTEGER, beforeId = 0, limit = 100 } = {}) {
  const filter = account ? " AND account_id = ?" : ""
  return db.prepare(`SELECT id, at, account_id AS account, kind, window, delta, credit_kind AS creditKind, expires_at AS expiresAt, source
    FROM events WHERE (at, id) < (?, ?)${filter} ORDER BY at DESC, id DESC LIMIT ?`).all(before, beforeId, ...(account ? [account] : []), clampLimit(limit, 500))
}
