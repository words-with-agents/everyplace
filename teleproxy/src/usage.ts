import { chmodSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { RequestMetrics } from "./server.ts"

export function recordUsage(directory: string, prompts = false) {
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
  const request = (event: RequestMetrics) => {
    add.run(event.endpoint, event.route, Number(event.failed), event.bytes, event.durationMs)
  }
  if (!prompts) return { request }
  db.exec(`CREATE TABLE IF NOT EXISTS prompt_signals (
    day TEXT, signal TEXT, hits INTEGER, PRIMARY KEY (day, signal)
  )`)
  const increment = db.prepare(`INSERT INTO prompt_signals VALUES (date('now'), ?, 1)
    ON CONFLICT(day, signal) DO UPDATE SET hits = hits + 1`)
  const signals = (hits: Set<string>) => {
    for (const signal of hits) increment.run(signal)
  }
  return { request, signals }
}
