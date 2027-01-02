import { chmodSync, statSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"

const HOUR = 3_600_000
const BATCH = 1000
const WAL_LIMIT = 4 * 1024 * 1024 // a checkpointed WAL file is cut back to this size instead of staying at its peak

/** Opens a private SQLite file the CLI or Teleproxy writes on this computer. Pass `wal: false` for files that must stay on a rollback journal. */
export function openLocalStore(file, { wal = true, busyMs = 5000 } = {}) {
  const db = new DatabaseSync(file)
  chmodSync(file, 0o600)
  db.exec(`PRAGMA busy_timeout = ${busyMs}; PRAGMA journal_size_limit = ${WAL_LIMIT}; PRAGMA wal_autocheckpoint = 1000; PRAGMA synchronous = NORMAL;`)
  if (wal) db.exec("PRAGMA journal_mode = WAL")
  return db
}

/**
 * Runs optional synchronous beforeCheckpoint work after budget deletes, only on the claimed pass.
 * The callback can return false when it made no changes. Budget deletes and oversized WALs still trigger truncation.
 * A budget is { table, column, before } (rows with column < before), { table, keep } (all but the newest `keep` rowids)
 * or { table, where } alone (rows that match); `where` also narrows the other two. It runs at most once per `every` ms per `name` in the file,
 * across processes, so calling it on every open costs one indexed read.
 */
export function maintain(db, { name = "main", budgets = [], now = Date.now(), every = HOUR, batch = BATCH, beforeCheckpoint } = {}) {
  let tableExists = false
  try {
    // A read first, so the common case takes no write lock on files several processes share.
    const last = db.prepare("SELECT at FROM store_maintenance WHERE name = ?").get(name)
    tableExists = true
    if (last && last.at > now - every) return false
  } catch (error) {
    if (!String(error?.message).includes("no such table")) throw error
  }
  let claimed = 0
  const inTx = db.isTransaction
  if (!inTx) db.exec("BEGIN IMMEDIATE")
  try {
    if (!tableExists) db.exec("CREATE TABLE IF NOT EXISTS store_maintenance (name TEXT PRIMARY KEY, at INTEGER NOT NULL)")
    claimed = db.prepare("INSERT INTO store_maintenance VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET at = excluded.at WHERE at <= ?")
      .run(name, now, now - every).changes
    if (!inTx) db.exec("COMMIT")
  } catch (error) {
    if (!inTx) {
      try {
        db.exec("ROLLBACK")
      } catch {
        // Ignore rollback cleanup errors.
      }
    }
    throw error
  }
  if (!claimed) return false
  let deleted = 0
  for (const { table, column, before, keep, where } of budgets) {
    const rows = [column && `${column} < ?`, where && `(${where})`].filter(Boolean).join(" AND ") || "1"
    const args = column ? [before] : []
    const drop = db.prepare(keep == null
      ? `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${rows} LIMIT ?)`
      : `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${rows} ORDER BY rowid DESC LIMIT ? OFFSET ?)`)
    for (;;) {
      const changes = (keep == null ? drop.run(...args, batch) : drop.run(...args, batch, keep)).changes
      deleted += changes
      if (changes < batch) break
    }
  }
  const callbackChanged = beforeCheckpoint && beforeCheckpoint() !== false
  let walFile
  const oversized = () => walFile && (statSync(walFile, { throwIfNoEntry: false })?.size ?? 0) > WAL_LIMIT
  let shouldCheckpoint = false
  if (db.prepare("PRAGMA journal_mode").get().journal_mode === "wal") {
    shouldCheckpoint = deleted > 0 || callbackChanged
    if (!shouldCheckpoint) {
      const file = typeof db.location === "function"
        ? db.location()
        : db.prepare("PRAGMA database_list").all().find(row => row.name === "main")?.file
      if (file) walFile = `${file}-wal`
      shouldCheckpoint = oversized()
    }
  }
  // 0x10000 checks every table. Plain optimize skips those this connection has not queried, which for a short-lived CLI is most of them.
  // Writing statistics can shrink an oversized WAL or push it over the limit, so check both sides.
  db.exec("PRAGMA optimize=0x10002")
  if (shouldCheckpoint || oversized()) db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
  return true
}

/**
 * Folds samples older than `before` (rounded down to a UTC midnight) into one row per UTC day and key in `target`,
 * with the day's min, max and last value, then deletes them. `source` has `ts` (epoch ms), the `keys` and `value`.
 * Whole days only, so running it again finds nothing left to fold.
 */
export function compactDaily(db, { source, target, keys = [], value = "value", ts = "ts", before }) {
  const cut = Math.floor(before / 86_400_000) * 86_400_000
  const names = keys.map(key => `${key}, `).join("")
  const groupKeys = keys.map(key => `, ${key}`).join("")
  const dayExpr = `strftime('%Y-%m-%d', ${ts} / 1000, 'unixepoch')`
  db.exec(`CREATE TABLE IF NOT EXISTS ${target} (day TEXT NOT NULL, ${names}min, max, final, PRIMARY KEY (day${groupKeys}))`)
  db.exec("BEGIN IMMEDIATE")
  try {
    db.prepare(`WITH ranked AS (
        SELECT ${dayExpr} AS _day, ${names}${value} AS _val,
          ROW_NUMBER() OVER (PARTITION BY ${dayExpr}${groupKeys} ORDER BY ${ts} DESC) AS _rn
        FROM ${source} WHERE ${ts} < ?
      )
      INSERT OR REPLACE INTO ${target} (day, ${names}min, max, final)
      SELECT _day, ${names}MIN(_val), MAX(_val), MAX(CASE WHEN _rn = 1 THEN _val END)
      FROM ranked GROUP BY _day${groupKeys}`).run(cut)
    db.prepare(`DELETE FROM ${source} WHERE ${ts} < ?`).run(cut)
    db.exec("COMMIT")
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}
