import { createHash } from "node:crypto"
import { mkdirSync, statSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { maintain, openLocalStore } from "@everyplace/ai-recovery/local-store"

const IDLE_CLOSE_MS = 60_000
const queues = new Map()
const pool = new Map()
const digest = value => createHash("sha256").update(value).digest("hex")
const uncertain = Object.freeze({ status: "uncertain" })

// Keep the latest route per subject until unbound and one receipt per delivery
// indefinitely for replay protection. Pending claims survive until resolved.
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS routes (
    scope TEXT, subject TEXT, session TEXT, binding TEXT, PRIMARY KEY (scope, subject)
  );
  CREATE TABLE IF NOT EXISTS events (
    scope TEXT, delivery TEXT, subject TEXT, pid INTEGER, receipt TEXT, PRIMARY KEY (scope, delivery)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS pending ON events(scope, subject) WHERE receipt IS NULL;
`

function closeEntry(key, entry) {
  if (entry.timer) {
    clearTimeout(entry.timer)
    entry.timer = null
  }
  if (pool.get(key) === entry) pool.delete(key)
  try {
    entry.db.close()
  } catch {
    // Already closed.
  }
}

/** Close pooled SQLite handles (for one database file or all open files). */
export function closeAutomationStores(file) {
  if (file !== undefined) {
    const key = resolve(file)
    const entry = pool.get(key)
    if (entry) closeEntry(key, entry)
    return
  }
  for (const [key, entry] of pool) closeEntry(key, entry)
}

process.on("beforeExit", () => closeAutomationStores())

function openEntry(resolved) {
  mkdirSync(dirname(resolved), { recursive: true, mode: 0o700 })
  const db = openLocalStore(resolved)
  try {
    db.exec(SCHEMA)
    maintain(db, { budgets: [] })
    const stmts = {
      findEvent: db.prepare("SELECT * FROM events WHERE scope = ? AND delivery = ?"),
      findPending: db.prepare("SELECT pid, delivery FROM events WHERE scope = ? AND subject = ? AND receipt IS NULL"),
      findRoute: db.prepare("SELECT session, binding FROM routes WHERE scope = ? AND subject = ?"),
      insertEvent: db.prepare("INSERT INTO events VALUES (?, ?, ?, ?, NULL)"),
      deleteEvent: db.prepare("DELETE FROM events WHERE scope = ? AND delivery = ?"),
      updateEvent: db.prepare("UPDATE events SET receipt = ?, pid = NULL WHERE scope = ? AND delivery = ?"),
      deleteRoute: db.prepare("DELETE FROM routes WHERE scope = ? AND subject = ?"),
      replaceRoute: db.prepare("INSERT OR REPLACE INTO routes VALUES (?, ?, ?, ?)"),
    }
    const { dev, ino } = statSync(resolved)
    const entry = { db, stmts, dev, ino, timer: null, inFlight: 0 }
    pool.set(resolved, entry)
    return entry
  } catch (error) {
    try {
      db.close()
    } catch {
      // Ignore cleanup errors on failed open.
    }
    throw error
  }
}

function acquire(resolved) {
  const entry = pool.get(resolved)
  if (entry) {
    const stat = statSync(resolved, { throwIfNoEntry: false })
    if (stat && stat.ino === entry.ino && stat.dev === entry.dev) return entry
    closeEntry(resolved, entry)
  }
  return openEntry(resolved)
}

function release(resolved, entry) {
  if (pool.get(resolved) !== entry || entry.inFlight > 0) return
  if (entry.timer) {
    entry.timer.refresh()
  } else {
    entry.timer = setTimeout(() => {
      if (entry.inFlight === 0) closeEntry(resolved, entry)
    }, IDLE_CLOSE_MS)
    entry.timer.unref()
  }
}

function withTransaction(resolved, fn, onAcquire) {
  const entry = acquire(resolved)
  onAcquire?.(entry)
  let broken = false
  try {
    entry.db.exec("BEGIN IMMEDIATE")
    try {
      const result = fn(entry.stmts)
      entry.db.exec("COMMIT")
      return result
    } catch (error) {
      try {
        entry.db.exec("ROLLBACK")
      } catch {
        broken = true
      }
      if (error?.code?.startsWith?.("ERR_SQLITE")) broken = true
      throw error
    }
  } catch (error) {
    if (error?.code?.startsWith?.("ERR_SQLITE")) broken = true
    throw error
  } finally {
    if (broken) closeEntry(resolved, entry)
    else release(resolved, entry)
  }
}

// Keep network calls outside the transaction. A committed reservation survives even a hard exit.
function reserve(stmts, scope, subject, delivery) {
  const earlier = stmts.findEvent.get(scope, delivery)
  if (earlier && earlier.subject !== subject) throw new Error("Delivery was reserved for a different subject.")
  if (earlier?.receipt) return { receipt: JSON.parse(earlier.receipt) }
  const pending = stmts.findPending.get(scope, subject)
  if (pending) {
    // A vanished sender could have died after submission. Only a new authorization can resume this route.
    try {
      process.kill(pending.pid, 0)
      return { receipt: { status: "busy" } }
    } catch (error) {
      if (error.code !== "ESRCH") throw error
      return { receipt: pending.delivery === delivery ? uncertain : { status: "blocked" } }
    }
  }
  const route = stmts.findRoute.get(scope, subject)
  if (route?.session === null) return { receipt: { status: "blocked" } }
  stmts.insertEvent.run(scope, delivery, subject, process.pid)
  return { session: route?.session ?? null, binding: route?.binding ?? null }
}

async function deliver(resolved, scope, subject, delivery, dispatch) {
  let pinned = null
  try {
    const claim = withTransaction(resolved, stmts => reserve(stmts, scope, subject, delivery), entry => {
      pinned = entry
      entry.inFlight++
    })
    if (claim.receipt) return claim.receipt
    let receipt = uncertain
    let binding = null
    try {
      const result = await dispatch(claim.session, claim.binding)
      const { status, session, via } = result
      binding = result.binding ?? null
      if (!["failed", "gone", "delivered", "queued", "uncertain"].includes(status))
        throw new Error("Unknown delivery status.")
      if (["delivered", "queued"].includes(status) && !(typeof session === "string" && session.trim()))
        throw new Error("A confirmed delivery needs a session id.")
      receipt = { status, ...(session && { session }), ...(via && { via }) }
    } finally {
      withTransaction(resolved, stmts => {
        if (receipt.status === "failed") {
          // Only a known non-send is retryable. Missing confirmation is never a failure here.
          stmts.deleteEvent.run(scope, delivery)
        } else {
          stmts.updateEvent.run(JSON.stringify(receipt), scope, delivery)
          if (receipt.status === "gone") stmts.deleteRoute.run(scope, subject)
          else stmts.replaceRoute.run(scope, subject, receipt.status === "uncertain" ? null : receipt.session, binding)
        }
      })
    }
    return receipt
  } finally {
    if (pinned) {
      pinned.inFlight--
      release(resolved, pinned)
    }
  }
}

/** Serialize distinct deliveries for the same subject. Other processes get busy until the caller finishes. */
export async function routeDelivery({ file, scope, subject, delivery }, dispatch) {
  if (![file, scope, subject, delivery].every(value => typeof value === "string" && value.trim()))
    throw new TypeError("Provide a database file, scope, subject and delivery id.")
  const resolved = resolve(file)
  const key = JSON.stringify([resolved, scope, subject])
  const run = () => deliver(resolved, digest(scope), digest(subject), digest(delivery), dispatch)
  const queued = (queues.get(key) ?? Promise.resolve()).then(run, run)
  queues.set(key, queued)
  try {
    return await queued
  } finally {
    if (queues.get(key) === queued) queues.delete(key)
  }
}
