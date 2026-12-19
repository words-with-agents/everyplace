import { readdirSync, readFileSync } from "node:fs"
import { createServer } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { betterAuth } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { eq } from "drizzle-orm"
import { authSchema } from "../server/databases/default/auth.ts"
import * as everyplaceSchema from "../server/databases/default/everyplace.ts"
import { everyplaceMachines } from "../server/databases/default/everyplace.ts"
import { organizationPlugin, signedInAs } from "../server/utils/organization-plugin.ts"
import { drizzle } from "drizzle-orm/node-sqlite"
import { claimDeliveries, reportDelivery } from "../server/utils/webhooks.ts"
import { restrictToSkills, verifyBundlePeer, claimPairing, createWorkspace, initializeWorkspaces, deviceSync, machineFromToken, type Db } from "../server/utils/everyplace.ts"

/** A fresh SQLite database with all application migrations applied, using the same Drizzle schema as D1. */
export function testDb(logger?: { logQuery(query: string, params: unknown[]): void }): Db {
  const { db, migrate } = seededDb()
  migrate()
  return logger ? drizzle({ client: db.$client, logger }) : db
}

/** A database with the migrations before `migration` applied; `migrate()` applies the rest, as a deploy does. */
export function seededDb(migration = "") {
  const sqlite = new DatabaseSync(":memory:")
  sqlite.exec("PRAGMA foreign_keys = ON")
  const root = new URL("../server/databases/default/migrations/", import.meta.url)
  const dirs = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  const apply = (names: string[]) => {
    for (const dir of names) sqlite.exec(readFileSync(new URL(dir + "/migration.sql", root), "utf8"))
  }
  apply(dirs.filter(dir => dir < migration))
  return { db: drizzle({ client: sqlite }), migrate: () => apply(dirs.filter(dir => dir >= migration)) }
}

/** Better Auth with the organization plugin on `db`. `as(userId)` signs that user in, as a session cookie does. */
export function testAuth(db: Db) {
  const auth = betterAuth({
    baseURL: "https://everyplace.test",
    secret: "test-only-auth-secret-2uz8en6tvw4m3ypq",
    database: drizzleAdapter(db, { provider: "sqlite", schema: { ...authSchema, ...everyplaceSchema } }),
    plugins: [organizationPlugin()],
  })
  return { api: auth.api, as: (userId: string) => signedInAs(auth, userId) }
}

/** Existing accounts may have several private libraries. */
export async function privateWorkspaces(db: Db, userId: string) {
  await initializeWorkspaces(db, userId)
  await createWorkspace(db, userId, "Work")
  return initializeWorkspaces(db, userId)
}

/** Serves the device routes over HTTP, so the CLI talks to the real logic. */
export async function deviceServer(db: Db) {
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    try {
      const input = JSON.parse(body)
      if (req.url === "/api/device/skills-only") {
        const machine = await machineFromToken(db, req.headers.authorization)
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(await restrictToSkills(db, machine.id)))
        return
      }
      if (req.url === "/api/device/unpair") {
        const machine = await machineFromToken(db, req.headers.authorization)
        await db.delete(everyplaceMachines).where(eq(everyplaceMachines.id, machine.id))
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }))
        return
      }
      if (req.url === "/api/device/hooks") {
        const machine = await machineFromToken(db, req.headers.authorization)
        const result = input.action === "claim" ? await claimDeliveries(db, machine, input.runners, Date.now(), input.limit) : await reportDelivery(db, machine, input)
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result))
        return
      }
      if (req.url === "/api/device/bundle-peer") {
        const source = await machineFromToken(db, req.headers.authorization)
        const verified = await verifyBundlePeer(db, source, input)
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(verified))
        return
      }
      const result =
        req.url === "/api/device/pair"
          ? await claimPairing(db, input.code, input.name, input.skillsOnly)
          : await deviceSync(db, await machineFromToken(db, req.headers.authorization), input)
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result))
    } catch (error: any) {
      res.writeHead(error.status ?? 500, { "content-type": "application/json" }).end(JSON.stringify({ message: error.message }))
    }
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as { port: number }
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(resolve)) }
}
