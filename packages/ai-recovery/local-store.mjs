import { chmodSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"

const HOUR = 3_600_000
const BATCH = 1000
const WAL_LIMIT = 4 * 1024 * 1024 // a checkpointed WAL file is cut back to this size instead of staying at its peak

/** Opens a private SQLite file the CLI or Teleproxy writes on this computer. Pass `wal: false` for files that must stay on a rollback journal. */
export function openLocalStore(file, { wal = true, busyMs = 5000 } = {}) {
  const db = new DatabaseSync(file)
  chmodSync(file, 0o600)
  db.exec(`PRAGMA busy_timeout = ${busyMs}; PRAGMA journal_size_limit = ${WAL_LIMIT}; PRAGMA wal_autocheckpoint = 1000;`)
  if (wal) db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL")
  return db
}

/**
 * Deletes rows past each table's budget in batches, then truncates the WAL and refreshes statistics.
 * A budget is { table, column, before } (rows with column < before), { table, keep } (all but the newest `keep` rowids)
 * or { table, where } alone (rows that match); `where` also narrows the other two. It runs at most once per `every` ms per `name` in the file,
 * across processes, so calling it on every open costs one indexed read.
 */
export function maintain(db, { name = "main", budgets = [], now = Date.now(), every = HOUR, batch = BATCH } = {}) {
  db.exec("CREATE TABLE IF NOT EXISTS store_maintenance (name TEXT PRIMARY KEY, at INTEGER NOT NULL)")
  // A read first, so the common case takes no write lock on files several processes share.
  const last = db.prepare("SELECT at FROM store_maintenance WHERE name = ?").get(name)
  if (last && last.at > now - every) return false
  const claimed = db.prepare("INSERT INTO store_maintenance VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET at = excluded.at WHERE at <= ?")
    .run(name, now, now - every).changes
  if (!claimed) return false
  for (const { table, column, before, keep, where } of budgets) {
    const rows = [column && `${column} < ?`, where && `(${where})`].filter(Boolean).join(" AND ") || "1"
    const args = column ? [before] : []
    const drop = db.prepare(keep == null
      ? `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${rows} LIMIT ?)`
      : `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${rows} ORDER BY rowid DESC LIMIT ? OFFSET ?)`)
    while ((keep == null ? drop.run(...args, batch) : drop.run(...args, batch, keep)).changes === batch);
  }
  db.exec("PRAGMA optimize; PRAGMA wal_checkpoint(TRUNCATE)")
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
  const dayOf = alias => `strftime('%Y-%m-%d', ${alias}.${ts} / 1000, 'unixepoch')`
  const same = keys.map(key => ` AND s.${key} IS o.${key}`).join("")
  db.exec(`CREATE TABLE IF NOT EXISTS ${target} (day TEXT NOT NULL, ${names}min, max, final, PRIMARY KEY (day${keys.map(key => `, ${key}`).join("")}))`)
  db.exec("BEGIN IMMEDIATE")
  try {
    db.prepare(`INSERT OR REPLACE INTO ${target} (day, ${names}min, max, final)
      SELECT ${dayOf("o")}, ${keys.map(key => `o.${key}, `).join("")}MIN(o.${value}), MAX(o.${value}),
        (SELECT s.${value} FROM ${source} s WHERE ${dayOf("s")} = ${dayOf("o")}${same} AND s.${ts} < ? ORDER BY s.${ts} DESC LIMIT 1)
      FROM ${source} o WHERE o.${ts} < ? GROUP BY ${dayOf("o")}${keys.map(key => `, o.${key}`).join("")}`).run(cut, cut)
    db.prepare(`DELETE FROM ${source} WHERE ${ts} < ?`).run(cut)
    db.exec("COMMIT")
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}
