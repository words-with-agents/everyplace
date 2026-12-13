import { chmodSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { RequestMetrics } from "./server.ts"

export function recordUsage(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, "teleproxy.db")
  const db = new DatabaseSync(file)
  chmodSync(file, 0o600)
  db.exec("PRAGMA busy_timeout = 1000; PRAGMA journal_mode = WAL")
  db.exec(`CREATE TABLE IF NOT EXISTS requests (
    day TEXT, endpoint TEXT, route TEXT, requests INTEGER, errors INTEGER, bytes INTEGER, durationMs INTEGER,
    PRIMARY KEY (day, endpoint, route)
  )`)
  const add = db.prepare(`INSERT INTO requests VALUES (date('now'), ?, ?, 1, ?, ?, ?)
    ON CONFLICT(day, endpoint, route) DO UPDATE SET
      requests = requests + 1, errors = errors + excluded.errors,
      bytes = bytes + excluded.bytes, durationMs = durationMs + excluded.durationMs`)
  return (event: RequestMetrics) => {
    add.run(event.endpoint, event.route, Number(event.failed), event.bytes, event.durationMs)
  }
}
