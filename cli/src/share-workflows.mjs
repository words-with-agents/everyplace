import { chmodSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { DAY, hasher } from "./usage/store.mjs"
import { workflowCounters, workflowKey } from "./usage/workflow-report.mjs"
import { distinctWorkflowRows, maxWorkflowRows, validWorkflowRow } from "./usage/workflow-rows.mjs"

const UPLOAD_CONCURRENCY = 5

function pick(row) {
  const { source, intent, actor, server, tool } = row
  const result = { source, intent, actor, server, tool }
  for (const field of workflowCounters) result[field] = row[field]
  if (!validWorkflowRow(result)) throw new Error("Invalid workflow summary.")
  return result
}

function normalizeDays(snapshots, { name, distinct, pick, key }) {
  const days = new Map()
  for (const { day, complete, rows } of snapshots) {
    if (!complete) continue
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || days.has(day) || rows.length > maxWorkflowRows || !distinct(rows))
      throw new Error(`Send one complete summary per day with up to ${maxWorkflowRows} distinct groups for ${name}.`)
    days.set(day, rows.map(pick).sort((a, b) => key(a).localeCompare(key(b))))
  }
  return days
}

function planChanges(days, previous, hash, { withdraw }) {
  const target = withdraw ? new Map(days) : days
  // Retract only days that may have left this computer, including uploads with a lost response.
  if (withdraw) for (const { day } of previous) target.set(day, [])
  const confirmed = new Map(previous.map(row => [row.day, row.confirmed]))
  const changes = []
  const empty = []
  for (const day of [...target.keys()].sort()) {
    const rows = target.get(day)
    const digest = hash(JSON.stringify(rows))
    if (confirmed.get(day) === digest) continue
    if (rows.length) changes.push({ day, rows, digest })
    else empty.push(day)
  }
  if (empty.length) changes.push({ day: empty[0], rows: [], digest: hash("[]"), emptyDays: empty.slice(1) })
  return { changes, empty }
}

function reserve(db, machine, hash, days, now, kind) {
  const first = new Date(now - 89 * DAY).toISOString().slice(0, 10)
  db.prepare("DELETE FROM shared WHERE day < ?").run(first)
  const previous = db.prepare("SELECT day, confirmed, revision FROM shared WHERE machine = ?").all(machine)
  const updatedAt = Math.max(now, ...previous.map(row => row.revision + 1))
  const { changes } = planChanges(days, previous, hash, kind)
  const pending = db.prepare("INSERT OR REPLACE INTO shared VALUES (?, ?, ?, NULL)")
  for (const { day, emptyDays = [] } of changes) {
    pending.run(machine, day, updatedAt)
    for (const extra of emptyDays) pending.run(machine, extra, updatedAt)
  }
  return { changes, updatedAt }
}

export function shareWorkflows(...args) {
  return shareDays({ name: "workflows", distinct: distinctWorkflowRows, pick, key: workflowKey }, ...args)
}

export async function shareDays(kind, data, machineId, read, send, now = Date.now()) {
  mkdirSync(data, { recursive: true, mode: 0o700 })
  const file = join(data, `${kind.name}-shared.db`)
  const exists = existsSync(file)
  const db = new DatabaseSync(file)
  try {
    if (!exists) chmodSync(file, 0o600)
    db.exec("PRAGMA busy_timeout = 5000")
    const initialized = exists
      && db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('meta', 'shared')").get().count === 2
      && Boolean(db.prepare("SELECT 1 FROM meta WHERE key = 'salt'").get())

    let snapshots
    let days
    if (initialized) {
      const hash = hasher(db)
      const machine = hash(machineId)
      snapshots = read()
      days = normalizeDays(snapshots, kind)
      const first = new Date(now - 89 * DAY).toISOString().slice(0, 10)
      const expired = db.prepare("SELECT 1 FROM shared WHERE day < ? LIMIT 1").get(first)
      const previous = db.prepare("SELECT day, confirmed, revision FROM shared WHERE machine = ?").all(machine)
      if (!expired && planChanges(days, previous, hash, kind).changes.length === 0) return snapshots
    }

    // Serialize the scan and revision reservation, releasing the lock before any network I/O.
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS shared(machine TEXT, day TEXT, revision INTEGER, confirmed TEXT, PRIMARY KEY(machine, day));
    `)
    const hash = hasher(db)
    const machine = hash(machineId)
    if (snapshots === undefined) {
      snapshots = read()
      days = normalizeDays(snapshots, kind)
    }
    const { changes, updatedAt } = reserve(db, machine, hash, days, now, kind)
    db.exec("COMMIT")

    const confirm = db.prepare(`UPDATE shared SET confirmed = ? WHERE machine = ? AND revision = ?
      AND day IN (SELECT value FROM json_each(?))`)
    let authError
    let failure
    let next = 0
    const workers = Array.from({ length: Math.min(UPLOAD_CONCURRENCY, changes.length) }, async () => {
      while (!authError && next < changes.length) {
        const { day, rows, digest, emptyDays = [] } = changes[next++]
        try {
          const response = await send({ day, updatedAt, [kind.name]: { version: 1, rows }, ...(emptyDays.length && { emptyDays }) })
          if (response?.stored !== true) throw new Error(`The server did not store the snapshot for ${kind.name}.`)
          confirm.run(digest, machine, updatedAt, JSON.stringify([day, ...emptyDays]))
        } catch (error) {
          if (error?.status === 401) {
            authError ??= error
            return
          }
          failure ??= error
        }
      }
    })
    await Promise.all(workers)
    if (authError) throw authError
    if (failure) throw failure
    return snapshots
  } finally {
    db.close()
  }
}
