import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { pairingKey } from "./files.mjs"

const SQLITE_BUSY = 5

// applied is state (one row per pairing, overwritten), so it needs no age limit.
/** Use one SQLite writer per store so concurrent CLI processes cannot interleave local applies. */
export async function applySyncRevision(data, config, revision, apply) {
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(join(data, "sync-revision.db"))
  try {
    const deadline = Date.now() + 10_000
    while (true) {
      try {
        db.exec("BEGIN IMMEDIATE")
        break
      } catch (error) {
        if (error.errcode !== SQLITE_BUSY) throw error
        if (Date.now() >= deadline) throw new Error("Another sync is applying changes. Try again.")
        await sleep(50)
      }
    }
    db.exec("CREATE TABLE IF NOT EXISTS applied (pairing TEXT PRIMARY KEY, revision INTEGER NOT NULL)")
    const pairing = pairingKey(config)
    const previous = db.prepare("SELECT revision FROM applied WHERE pairing = ?").get(pairing)
    if (previous && revision < previous.revision) {
      db.exec("ROLLBACK")
      return null
    }
    const result = await apply()
    if (previous?.revision === revision) {
      db.exec("ROLLBACK")
    } else {
      db.prepare("INSERT OR REPLACE INTO applied (pairing, revision) VALUES (?, ?)").run(pairing, revision)
      db.exec("COMMIT")
    }
    return result
  } finally {
    db.close()
  }
}
