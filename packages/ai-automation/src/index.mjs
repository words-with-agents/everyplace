import { createHash } from "node:crypto"
import { chmodSync, mkdirSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"

const queues = new Map()
const digest = value => createHash("sha256").update(value).digest("hex")
const uncertain = Object.freeze({ status: "uncertain" })

// Keep network calls outside the transaction. A committed reservation survives even a hard exit.
function reserve(db, scope, subject, delivery) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS routes (
      scope TEXT, subject TEXT, session TEXT, binding TEXT, PRIMARY KEY (scope, subject)
    );
    CREATE TABLE IF NOT EXISTS events (
      scope TEXT, delivery TEXT, subject TEXT, pid INTEGER, receipt TEXT, PRIMARY KEY (scope, delivery)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS pending ON events(scope, subject) WHERE receipt IS NULL;
    BEGIN IMMEDIATE;
  `)
  const earlier = db.prepare("SELECT * FROM events WHERE scope = ? AND delivery = ?").get(scope, delivery)
  if (earlier && earlier.subject !== subject) throw new Error("Delivery was reserved for a different subject.")
  if (earlier?.receipt) return { receipt: JSON.parse(earlier.receipt) }
  const pending = db.prepare("SELECT pid, delivery FROM events WHERE scope = ? AND subject = ? AND receipt IS NULL").get(scope, subject)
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
  const route = db.prepare("SELECT session, binding FROM routes WHERE scope = ? AND subject = ?").get(scope, subject)
  if (route?.session === null) return { receipt: { status: "blocked" } }
  db.prepare("INSERT INTO events VALUES (?, ?, ?, ?, NULL)").run(scope, delivery, subject, process.pid)
  return { session: route?.session ?? null, binding: route?.binding ?? null }
}

async function deliver(file, scope, subject, delivery, dispatch) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file, { timeout: 5000 })
  try {
    chmodSync(file, 0o600)
    const claim = reserve(db, scope, subject, delivery)
    db.exec("COMMIT")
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
      db.exec("BEGIN IMMEDIATE")
      if (receipt.status === "failed") {
        // Only a known non-send is retryable. Missing confirmation is never a failure here.
        db.prepare("DELETE FROM events WHERE scope = ? AND delivery = ?").run(scope, delivery)
      } else {
        db.prepare("UPDATE events SET receipt = ?, pid = NULL WHERE scope = ? AND delivery = ?").run(JSON.stringify(receipt), scope, delivery)
        if (receipt.status === "gone") db.prepare("DELETE FROM routes WHERE scope = ? AND subject = ?").run(scope, subject)
        else db.prepare("INSERT OR REPLACE INTO routes VALUES (?, ?, ?, ?)").run(scope, subject, receipt.status === "uncertain" ? null : receipt.session, binding)
      }
      db.exec("COMMIT")
    }
    return receipt
  } finally {
    db.close()
  }
}

/** Serialize distinct deliveries for the same subject. Other processes get busy until the caller finishes. */
export async function routeDelivery({ file, scope, subject, delivery }, dispatch) {
  if (![file, scope, subject, delivery].every(value => typeof value === "string" && value.trim()))
    throw new TypeError("Provide a database file, scope, subject and delivery id.")
  const key = JSON.stringify([resolve(file), scope, subject])
  const run = () => deliver(file, digest(scope), digest(subject), digest(delivery), dispatch)
  const queued = (queues.get(key) ?? Promise.resolve()).then(run, run)
  queues.set(key, queued)
  try {
    return await queued
  } finally {
    if (queues.get(key) === queued) queues.delete(key)
  }
}
