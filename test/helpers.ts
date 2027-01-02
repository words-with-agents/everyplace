import { readdirSync, readFileSync } from "node:fs"
import { createServer } from "node:http"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { eq } from "drizzle-orm"
import * as v from "valibot"
import * as everyplaceSchema from "../server/databases/default/everyplace.ts"
import { everyplaceMachines } from "../server/databases/default/everyplace.ts"
import { type OrganizationAuth, organizationPlugin } from "../server/utils/organization-plugin.ts"
import { drizzle as drizzleD1 } from "drizzle-orm/d1"
import { drizzle } from "drizzle-orm/node-sqlite"
import { betterAuth } from "better-auth"
import { makeSignature } from "better-auth/crypto"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { authSchema, deviceCode, user } from "../server/databases/default/auth.ts"
import { apiKeys, type MachineKeys } from "../server/utils/machine-keys.ts"
import { BundlePeer, BundleTicket, PairBody, SyncBody } from "../server/utils/everyplace-schemas.ts"
import { skillLibrary } from "../server/utils/skill-library.ts"
import { claimDeliveriesFromToken, DeviceHooksBody, reportDeliveryFromToken } from "../server/utils/webhooks.ts"
import { restrictToSkillsFromToken, bindDevice, claimDevice, createWorkspace, initializeWorkspaces, unpairMachineFromToken, deviceSync, machineFromToken, type Db } from "../server/utils/everyplace.ts"
import { issueBundleTicketFromToken, verifyBundlePeerFromToken } from "../server/utils/device-inline.ts"

/** Names a computer by its id where an endpoint passes the computer's own token. */
export const byId = (machine: string | { id: string }) => eq(everyplaceMachines.id, typeof machine === "string" ? machine : machine.id)

/** A fresh SQLite database with all application migrations applied, using the same Drizzle schema as D1. */
export function testDb(logger?: { logQuery(query: string, params: unknown[]): void }): Db {
  const { db, migrate } = seededDb()
  migrate()
  return logger ? drizzle({ client: db.$client, logger }) : db
}

/** The same database behind the D1 driver of production, which can run several statements as one. `before` runs ahead of each request to it. */
export function testD1(before = async () => {}) {
  const sqlite = testDb().$client as DatabaseSync
  const prepare = (query: string, params: SQLInputValue[] = []) => ({
    bind: (...values: SQLInputValue[]) => prepare(query, values),
    rows: () => ({ results: sqlite.prepare(query).all(...params) }),
    all: async () => {
      await before()
      return { results: sqlite.prepare(query).all(...params) }
    },
    run: async () => {
      await before()
      return { results: [], meta: { changes: Number(sqlite.prepare(query).run(...params).changes) } }
    },
    raw: async () => {
      await before()
      const statement = sqlite.prepare(query)
      statement.setReturnArrays(true)
      return statement.all(...params)
    },
  })
  const batch = async (statements: ReturnType<typeof prepare>[]) => {
    await before()
    sqlite.exec("BEGIN")
    try {
      const results = statements.map(statement => statement.rows())
      sqlite.exec("COMMIT")
      return results
    } catch (error) {
      sqlite.exec("ROLLBACK")
      throw error
    }
  }
  return { db: drizzleD1({ prepare, batch } as unknown as Parameters<typeof drizzleD1>[0]) as Db, sqlite }
}

/** Production's D1 driver with its trips, the bytes it returned and the bytes it was sent. `before` runs ahead of each trip. */
export async function measuredD1() {
  const seen = { trips: 0, read: 0, sent: 0, statements: [] as string[], before: undefined as ((trip: number) => unknown) | undefined }
  const { db, sqlite } = testD1(async () => {
    seen.trips++
    await seen.before?.(seen.trips)
  })
  const prepare = sqlite.prepare.bind(sqlite)
  sqlite.prepare = (query: string) => {
    const statement = prepare(query)
    const all = statement.all.bind(statement) as (...params: SQLInputValue[]) => Record<string, unknown>[]
    statement.all = ((...params: SQLInputValue[]) => {
      const rows = all(...params)
      seen.statements.push(query)
      seen.read += JSON.stringify(rows).length
      seen.sent += params.reduce<number>((sum, value) => sum + String(value).length, 0)
      return rows
    }) as typeof statement.all
    return statement
  }
  const track = async <T>(run: () => T, before = (_trip: number): unknown => undefined) => {
    Object.assign(seen, { trips: 0, read: 0, sent: 0, statements: [], before })
    try {
      return { result: await run(), ...seen, statements: [...seen.statements] }
    } finally {
      seen.before = undefined
    }
  }
  const account = async (id: string) => {
    const email = `${id}@example.test`
    await db.insert(user).values({ id, name: id, email, emailVerified: true })
    const { id: workspace } = await createWorkspace(db, id, "Work")
    return { id, workspace, library: await skillLibrary(db, id, workspace, { email, emailVerified: true }) }
  }
  return { db, sqlite, track, account, prepare }
}

/** A database with the migrations before `migration` applied; `migrate()` applies the rest, as a deploy does. `early` names later ones whose columns the current code reads. */
export function seededDb(migration = "", early: string[] = []) {
  const sqlite = new DatabaseSync(":memory:")
  sqlite.exec("PRAGMA foreign_keys = ON")
  const root = new URL("../server/databases/default/migrations/", import.meta.url)
  const dirs = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  const apply = (names: string[]) => {
    for (const dir of names) sqlite.exec(readFileSync(new URL(dir + "/migration.sql", root), "utf8"))
  }
  const before = (dir: string) => dir < migration || early.includes(dir)
  apply(dirs.filter(before))
  return { db: drizzle({ client: sqlite }), migrate: () => apply(dirs.filter(dir => !before(dir))) }
}

/** Better Auth with the organization and api-key plugins on `db`. `as(userId)` signs that user in with a session cookie. */
export function testAuth(db: Db) {
  const auth = betterAuth({
    baseURL: "https://everyplace.test",
    secret: "test-only-auth-secret-2uz8en6tvw4m3ypq",
    database: drizzleAdapter(db, { provider: "sqlite", schema: { ...authSchema, ...everyplaceSchema } }),
    plugins: [organizationPlugin(), apiKeys()],
    logger: { disabled: true },
  })
  const as = (userId: string): OrganizationAuth => {
    let cookie: Promise<Headers> | undefined
    const signIn = async () => {
      const context = await auth.$context
      const { token } = await context.internalAdapter.createSession(userId)
      const value = encodeURIComponent(`${token}.${await makeSignature(token, context.secret)}`)
      return new Headers({ cookie: `${context.authCookies.sessionToken.name}=${value}` })
    }
    return { api: auth.api, headers: () => (cookie ??= signIn()) }
  }
  return { api: auth.api, as }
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
      plugins: [organizationPlugin(), apiKeys()],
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

type Approval = { userId: string; workspaceId: string; skillsOnly?: boolean }
let requests = 0

/** Stores a device request as Better Auth would, already approved for `approval`'s workspace when given. */
async function requestDevice(db: Db, approval?: Approval) {
  const userCode = "TEST" + String(++requests).padStart(4, "0")
  const code = `device-${userCode}-${crypto.randomUUID()}`
  await db.insert(deviceCode).values({
    id: crypto.randomUUID(), deviceCode: code, userCode, expiresAt: new Date(Date.now() + 600_000),
    status: approval ? "approved" : "pending", clientId: "everyplace-cli",
  })
  if (approval) await bindDevice(db, approval.userId, approval.workspaceId, userCode, approval.skillsOnly)
  return { deviceCode: code, userCode }
}

/** Pairs a computer through the device flow, as if its owner approved it, and returns its token. */
export async function pairComputer(db: Db, userId: string, workspaceId: string, name: string, skillsOnly = false) {
  const paired = await claimDevice(db, testKeys(db), (await requestDevice(db, { userId, workspaceId, skillsOnly })).deviceCode, name)
  if ("pending" in paired) throw new Error("The device request was not approved.")
  return paired
}

/**
 * The pairing routes `everyplace pair` calls. Each `approve` approves the next device request for that workspace, so a
 * CLI test pairs without a browser.
 */
export function pairingRoutes(db: Db) {
  const approvals: Approval[] = []
  return {
    approve(userId: string, workspaceId: string, skillsOnly = false) {
      approvals.push({ userId, workspaceId, skillsOnly })
    },
    async route(url: URL, input: any) {
      if (url.pathname === "/api/auth/device/code") {
        const { deviceCode: device_code, userCode } = await requestDevice(db, approvals.shift())
        return { device_code, user_code: userCode, verification_uri_complete: `${url.origin}/device?user_code=${userCode}`, expires_in: 600, interval: 0 }
      }
      if (url.pathname === "/api/device/pair") return claimDevice(db, testKeys(db), input.deviceCode, input.name, input.skillsOnly)
    },
  }
}

export const TEST_SECRET = "test-server-secret"

// What each route validates in production, so a CLI test fails when the CLI sends something the server refuses.
const deviceBodies: Record<string, v.GenericSchema> = {
  "/api/device/pair": PairBody, "/api/device/sync": SyncBody, "/api/device/hooks": DeviceHooksBody,
  "/api/device/bundle-peer": BundlePeer, "/api/device/bundle-ticket": BundleTicket,
}

/** Serves the device routes over HTTP, so the CLI talks to the real logic. */
export async function deviceServer(db: Db) {
  const pairing = pairingRoutes(db)
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    try {
      const parsed = v.safeParse(deviceBodies[req.url!] ?? v.any(), JSON.parse(body))
      if (!parsed.success) {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ message: v.summarize(parsed.issues) }))
        return
      }
      const input = parsed.output as any
      if (req.url === "/api/device/skills-only") {
        const machine = await machineFromToken(db, req.headers.authorization)
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(await restrictToSkillsFromToken(db, byId(machine.id))))
        return
      }
      if (req.url === "/api/device/unpair") {
        const machine = await machineFromToken(db, req.headers.authorization)
        const result = await unpairMachineFromToken(db, byId(machine))
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result))
        return
      }
      if (req.url === "/api/device/hooks") {
        const machine = await machineFromToken(db, req.headers.authorization)
        const result = input.action === "claim" ? await claimDeliveriesFromToken(db, byId(machine), input.runners, Date.now(), input.limit) : await reportDeliveryFromToken(db, byId(machine), input)
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result))
        return
      }
      if (req.url === "/api/device/bundle-peer") {
        const source = await machineFromToken(db, req.headers.authorization)
        const verified = await verifyBundlePeerFromToken(db, byId(source), input, TEST_SECRET)
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(verified))
        return
      }
      if (req.url === "/api/device/bundle-ticket") {
        const ticket = await issueBundleTicketFromToken(db, byId(await machineFromToken(db, req.headers.authorization)), input, TEST_SECRET)
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(ticket))
        return
      }
      const result = await pairing.route(new URL(req.url!, `http://${req.headers.host}`), input)
        ?? await deviceSync(db, await machineFromToken(db, req.headers.authorization), input)
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result))
    } catch (error: any) {
      res.writeHead(error.status ?? 500, { "content-type": "application/json" }).end(JSON.stringify({ message: error.message }))
    }
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as { port: number }
  return { url: `http://127.0.0.1:${port}`, approve: pairing.approve, close: () => new Promise((resolve) => server.close(resolve)) }
}
