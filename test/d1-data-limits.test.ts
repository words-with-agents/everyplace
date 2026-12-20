import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { user } from "../server/databases/default/auth.ts"
import { bindDevice, initializeWorkspaces } from "../server/utils/everyplace.ts"
import { sweepExpiredSessions } from "../server/utils/sessions.ts"
import { pairComputer, testDb } from "./helpers.ts"

async function setup() {
  const db = testDb()
  const sqlite = (db as typeof db & { $client: DatabaseSync }).$client
  await db.insert(user).values({ id: "ana", name: "ana", email: "ana@example.org", emailVerified: true })
  const [space] = await initializeWorkspaces(db, "ana")
  return { db, sqlite, workspaceId: space!.id }
}

const count = (sqlite: DatabaseSync, table: string) => (sqlite.prepare(`SELECT count(*) AS total FROM ${table}`).get() as { total: number }).total

test("a new pairing code removes used and expired ones", async () => {
  const { db, sqlite, workspaceId } = await setup()
  await bindDevice(db, "ana", workspaceId, "ABCD2345")
  sqlite.prepare("UPDATE pairings SET expires_at = 1").run()
  await pairComputer(db, "ana", workspaceId, "Laptop")
  assert.equal(count(sqlite, "pairings"), 1)
  await pairComputer(db, "ana", workspaceId, "Desktop")
  assert.equal(count(sqlite, "pairings"), 1)
})

test("signing in sweeps expired sessions and keeps live ones", async () => {
  const { db, sqlite } = await setup()
  const insert = sqlite.prepare("INSERT INTO session(id, expires_at, token, updated_at, user_id) VALUES (?, ?, ?, 0, 'ana')")
  const now = Date.now()
  for (let i = 0; i < 150; i++) insert.run(`old${i}`, now - 1000, `old-token-${i}`)
  insert.run("live", now + 60_000, "live-token")
  await sweepExpiredSessions(db, now)
  assert.equal(count(sqlite, "session"), 51)
  assert.ok(sqlite.prepare("SELECT 1 FROM session WHERE id = 'live'").get())
})
