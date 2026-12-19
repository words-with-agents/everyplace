import { readdirSync, readFileSync } from "node:fs"
import { createServer } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { eq } from "drizzle-orm"
import { everyplaceMachines } from "../server/databases/default/everyplace.ts"
import { drizzle } from "drizzle-orm/node-sqlite"
import { betterAuth } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { authSchema } from "../server/databases/default/auth.ts"
import { machineKeys, type MachineKeys } from "../server/utils/machine-keys.ts"
import { claimDeliveries, reportDelivery } from "../server/utils/webhooks.ts"
import { restrictToSkills, issueBundleTicket, verifyBundlePeer, claimPairing, createWorkspace, initializeWorkspaces, deleteMachine, deviceSync, machineFromToken, type Db } from "../server/utils/everyplace.ts"

/** A fresh SQLite database with all application migrations applied, using the same Drizzle schema as D1. */
export function testDb(logger?: { logQuery(query: string, params: unknown[]): void }): Db {
  const sqlite = new DatabaseSync(":memory:")
  sqlite.exec("PRAGMA foreign_keys = ON")
  const root = new URL("../server/databases/default/migrations/", import.meta.url)
  const dirs = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory())
  for (const dir of dirs.map(entry => entry.name).sort()) {
    sqlite.exec(readFileSync(new URL(dir + "/migration.sql", root), "utf8"))
  }
  return drizzle({ client: sqlite, logger })
}

const keyApis = new WeakMap<object, MachineKeys>()

/** The api-key plugin over a test database. It gets its own unlogged Drizzle, so query counts show only the app's queries. */
export function testKeys(db: Db): MachineKeys {
  const client = (db as unknown as { $client: DatabaseSync }).$client
  let keys = keyApis.get(client)
  if (!keys) {
    keys = betterAuth({
      baseURL: "http://localhost:3000",
      secret: "test-only-auth-secret-2uz8en6tvw4m3ypq",
      database: drizzleAdapter(drizzle({ client }), { provider: "sqlite", schema: authSchema }),
      plugins: [machineKeys()],
      logger: { disabled: true },
    }).api
    keyApis.set(client, keys)
  }
  return keys
}

/** Existing accounts may have several private libraries. */
export async function privateWorkspaces(db: Db, userId: string) {
  await initializeWorkspaces(db, userId)
  await createWorkspace(db, userId, "Work")
  return initializeWorkspaces(db, userId)
}

/** Serves the device routes over HTTP, so the CLI talks to the real logic. */
export const TEST_SECRET = "test-server-secret"

export async function deviceServer(db: Db) {
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    try {
      const input = JSON.parse(body)
      if (req.url === "/api/device/skills-only") {
        const machine = await machineFromToken(db, testKeys(db), req.headers.authorization)
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(await restrictToSkills(db, machine.id)))
        return
      }
      if (req.url === "/api/device/unpair") {
        const machine = await machineFromToken(db, testKeys(db), req.headers.authorization)
        await deleteMachine(db, eq(everyplaceMachines.id, machine.id))
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }))
        return
      }
      if (req.url === "/api/device/hooks") {
        const machine = await machineFromToken(db, testKeys(db), req.headers.authorization)
        const result = input.action === "claim" ? await claimDeliveries(db, machine, input.runners, Date.now(), input.limit) : await reportDelivery(db, machine, input)
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result))
        return
      }
      if (req.url === "/api/device/bundle-peer") {
        const source = await machineFromToken(db, testKeys(db), req.headers.authorization)
        const verified = await verifyBundlePeer(db, source, input, TEST_SECRET)
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(verified))
        return
      }
      if (req.url === "/api/device/bundle-ticket") {
        const ticket = await issueBundleTicket(db, await machineFromToken(db, testKeys(db), req.headers.authorization), input, TEST_SECRET)
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(ticket))
        return
      }
      const result =
        req.url === "/api/device/pair"
          ? await claimPairing(db, testKeys(db), input.code, input.name, input.skillsOnly)
          : await deviceSync(db, await machineFromToken(db, testKeys(db), req.headers.authorization), input)
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result))
    } catch (error: any) {
      res.writeHead(error.status ?? 500, { "content-type": "application/json" }).end(JSON.stringify({ message: error.message }))
    }
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as { port: number }
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(resolve)) }
}
