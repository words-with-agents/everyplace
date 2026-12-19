import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { user } from "../server/databases/default/auth.ts"
import { claimPairing, createPairing, initializeWorkspaces } from "../server/utils/everyplace.ts"
import { sweepExpiredSessions } from "../server/utils/sessions.ts"
import { testDb } from "./helpers.ts"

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
  await claimPairing(db, (await createPairing(db, "ana", workspaceId)).code, "Laptop")
  await createPairing(db, "ana", workspaceId)
  sqlite.prepare("UPDATE loadout_pairings SET expires_at = 1 WHERE used_at IS NULL").run()
  const fresh = await createPairing(db, "ana", workspaceId)
  assert.equal(count(sqlite, "loadout_pairings"), 1)
  await claimPairing(db, fresh.code, "Desktop")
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
