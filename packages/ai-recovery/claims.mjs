import { chmodSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

const iso = ms => new Date(ms).toISOString()

/** One shared claim per quota failure. Teleproxy also holds the thread for 15 minutes. */
export function openQuotaClaims(home, now = Date.now()) {
  const file = join(home, "everyplace-recovery.sqlite")
  const db = new DatabaseSync(file)
  chmodSync(file, 0o600)
  db.exec(`
    PRAGMA busy_timeout = 30000;
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS attempts (thread TEXT PRIMARY KEY, run TEXT UNIQUE, at TEXT);
    CREATE TABLE IF NOT EXISTS quota_claims (run TEXT PRIMARY KEY, at TEXT NOT NULL);
    INSERT OR IGNORE INTO quota_claims SELECT run, at FROM attempts;
  `)
  db.prepare("DELETE FROM attempts WHERE at < ?").run(iso(now - 15 * 60_000))
  db.prepare("DELETE FROM quota_claims WHERE at < ?").run(iso(now - 7 * 86_400_000))
  db.exec("COMMIT")
  const held = db.prepare("SELECT 1 FROM attempts WHERE thread = ?")
  const insert = db.prepare("INSERT OR IGNORE INTO quota_claims VALUES (?, ?)")
  const hold = db.prepare("INSERT OR IGNORE INTO attempts VALUES (?, ?, ?)")
  const at = iso(now)
  return {
    held: thread => !!held.get(thread),
    claim(run, thread) {
      // Both reservations commit before dispatch. No lock is held during the send.
      db.exec("BEGIN IMMEDIATE")
      const won = insert.run(run, at).changes && (thread == null || hold.run(thread, run, at).changes)
      db.exec(won ? "COMMIT" : "ROLLBACK")
      return !!won
    },
    release(run) {
      // Only a definite refusal permits another attempt. A timeout keeps both rows.
      db.exec("BEGIN IMMEDIATE")
      db.prepare("DELETE FROM attempts WHERE run = ? AND at = ?").run(run, at)
      db.prepare("DELETE FROM quota_claims WHERE run = ? AND at = ?").run(run, at)
      db.exec("COMMIT")
    },
    close: () => db.close(),
  }
}
