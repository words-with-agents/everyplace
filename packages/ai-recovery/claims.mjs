import { chmodSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

const iso = ms => new Date(ms).toISOString()

/** One shared claim per quota failure. Teleproxy also holds the thread for 15 minutes. */
export function openQuotaClaims(home, now = Date.now()) {
  const file = join(home, "everyplace-recovery.sqlite")
  const db = new DatabaseSync(file)
  chmodSync(file, 0o600)
  db.exec("PRAGMA busy_timeout = 30000")
  const attemptExpiry = iso(now - 15 * 60_000)
  const claimExpiry = iso(now - 7 * 86_400_000)
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0)
  if (version < 1) {
    db.exec("BEGIN IMMEDIATE")
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS attempts (thread TEXT PRIMARY KEY, run TEXT UNIQUE, at TEXT);
        CREATE TABLE IF NOT EXISTS quota_claims (run TEXT PRIMARY KEY, at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS attempts_at_idx ON attempts (at);
        CREATE INDEX IF NOT EXISTS quota_claims_at_idx ON quota_claims (at);
        INSERT OR IGNORE INTO quota_claims SELECT run, at FROM attempts;
      `)
      db.prepare("DELETE FROM attempts WHERE at < ?").run(attemptExpiry)
      db.prepare("DELETE FROM quota_claims WHERE at < ?").run(claimExpiry)
      db.exec("PRAGMA user_version = 1; COMMIT")
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  } else {
    const work = db.prepare(`
      SELECT
        EXISTS(SELECT 1 FROM attempts a WHERE a.run IS NOT NULL AND a.at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM quota_claims q WHERE q.run = a.run)) AS unmigrated,
        EXISTS(SELECT 1 FROM attempts WHERE at < ?) AS expired_attempts,
        EXISTS(SELECT 1 FROM quota_claims WHERE at < ?) AS expired_claims
    `).get(attemptExpiry, claimExpiry)
    if (work.unmigrated || work.expired_attempts || work.expired_claims) {
      db.exec("BEGIN IMMEDIATE")
      try {
        if (work.unmigrated) db.exec("INSERT OR IGNORE INTO quota_claims SELECT run, at FROM attempts")
        if (work.expired_attempts) db.prepare("DELETE FROM attempts WHERE at < ?").run(attemptExpiry)
        if (work.expired_claims) db.prepare("DELETE FROM quota_claims WHERE at < ?").run(claimExpiry)
        db.exec("COMMIT")
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
    }
  }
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
