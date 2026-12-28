import { and, asc, eq, getTableColumns, isNotNull, isNull, lt, sql } from "drizzle-orm"
import { getRouterParam, H3, type H3Event, HTTPError, redirect } from "h3"
import * as v from "valibot"
import { services } from "../databases/default/everyplace.ts"
import { type Db, newId } from "./everyplace.ts"
import { type Service, serviceVault } from "./service-vault.ts"

type Vault = ReturnType<typeof serviceVault>

const MAX_SERVICES = 50
/** How long the page of a service waits for the person to sign in. */
const SIGN_IN_MS = 10 * 60 * 1000

const connectBody = v.object({
  address: v.pipe(v.string(), v.trim(), v.maxLength(500), v.check(address => {
    if (!URL.canParse(address)) return false
    const { protocol, username, password, search, hash } = new URL(address)
    return protocol === "https:" && !username && !password && !search && !hash
  }, "Enter an address that starts with https://, without a password, ? or #."), v.transform(address => new URL(address).href)),
})

/** Only the kind of the error: its text can hold an address, or something that the service said. */
const report = (what: string, error: unknown) => console.error(`[services] ${what}`, (error as { code?: string }).code ?? (error as Error).name)

const mine = (userId: string, id: string) => and(eq(services.userId, userId), eq(services.id, id))

/** The services that the person finished connecting. */
export async function listServices(db: Db, vault: Vault, userId: string) {
  const { userId: _owner, ...columns } = getTableColumns(services)
  const rows = await db.select(columns).from(services).where(and(eq(services.userId, userId), isNotNull(services.tools)))
    .orderBy(asc(services.createdAt), asc(services.id))
  const accounts = await vault.accounts(rows.map(row => row.id))
  return rows.map(row => ({ ...row, tools: row.tools!, ...accounts[row.id]! }))
}

/** Disconnects these services. The answer names the ones that did not confirm it, and the ones that are still here. */
async function disconnect(db: Db, vault: Vault, userId: string, rows: (Service & { name: string; tools?: unknown; signedIn?: boolean })[]) {
  const unconfirmed: string[] = [], failed: string[] = []
  await Promise.all(rows.map(async row => {
    try {
      // A sign-in that the person never finished gave no key that a service could still accept.
      if (!await vault.disconnect(row) && (row.signedIn || row.tools)) unconfirmed.push(row.name)
      await db.delete(services).where(mine(userId, row.id))
    } catch (error) {
      report("A service could not be disconnected", error)
      failed.push(row.name)
    }
  }))
  return { unconfirmed, failed }
}

/** Starts a connection and returns the page of the service where the person signs in. */
async function connect(db: Db, vault: Vault, userId: string, url: string, origin: string) {
  // A sign-in that the person never finished leaves nothing behind once they start another.
  await disconnect(db, vault, userId, await db.select().from(services)
    .where(and(eq(services.userId, userId), isNull(services.tools), lt(services.createdAt, Date.now() - SIGN_IN_MS))))
  const service = { id: newId("sv_"), name: new URL(url).host, url }
  const [added] = await db.insert(services).select(sql`SELECT ${service.id}, ${userId}, ${service.name}, ${url}, NULL, ${Date.now()}
    WHERE (SELECT count(*) FROM ${services} WHERE ${eq(services.userId, userId)}) < ${MAX_SERVICES}`).returning({ id: services.id })
  if (!added) throw new HTTPError({ status: 409, message: `You can connect up to ${MAX_SERVICES} services. Disconnect one first.` })
  try {
    return await vault.signIn(service, `${origin}/api/services/${service.id}/callback`)
  } catch (error) {
    report("A sign-in could not be started", error)
    await disconnect(db, vault, userId, [service])
    throw new HTTPError({ status: 502, message: `Everyplace could not start a sign-in with ${service.name}. Check the address.` })
  }
}

/** Finishes a connection when the service sends the person back, and returns the page that they see next. */
async function finish(db: Db, vault: Vault, userId: string, service: Service & { name: string; tools: unknown }, answer: URLSearchParams) {
  let signedIn = false
  if (!service.tools) try {
    await vault.finishSignIn(service, {
      state: answer.get("state") ?? "", code: answer.get("code") ?? undefined, error: answer.get("error") ?? undefined,
    })
    signedIn = true
    const tools = (await vault.tools(service)).map(({ name, description, reads, hash }) => ({ name, description: description.slice(0, 200), reads, hash }))
    const saved = await db.update(services).set({ tools }).where(mine(userId, service.id)).returning({ id: services.id })
    if (!saved.length) throw new Error("The service was disconnected during the sign-in.")
  } catch (error) {
    report("A service could not be connected", error)
    const { unconfirmed } = await disconnect(db, vault, userId, [{ ...service, signedIn }])
    const params = new URLSearchParams({ connect: service.url, problem: answer.get("error") === "access_denied" ? "cancelled" : "failed" })
    if (unconfirmed.length) params.set("unconfirmed", unconfirmed[0]!)
    return `/services?${params}`
  }
  return `/services?service=${service.id}`
}

/** The routes under `/api/services`, for the person who is signed in. */
export function serveServices(event: H3Event, db: Db, userId: string, keys: string) {
  const vault = serviceVault(db, keys, userId)
  const own = async (event: H3Event) => {
    const [service] = await db.select().from(services).where(mine(userId, getRouterParam(event, "id")!))
    if (!service) throw new HTTPError({ status: 404, message: "No service with that id." })
    return service
  }
  return new H3()
    .get("/api/services", async () => ({ services: await listServices(db, vault, userId) }))
    .post("/api/services", async event => {
      const body = v.safeParse(connectBody, await event.req.json().catch(() => null))
      if (!body.success) throw new HTTPError({ status: 400, message: body.issues[0].message })
      return { url: await connect(db, vault, userId, body.output.address, event.url.origin) }
    })
    .delete("/api/services", async () => disconnect(db, vault, userId, await db.select().from(services).where(eq(services.userId, userId))))
    .get("/api/services/:id/callback", async event => redirect(await finish(db, vault, userId, await own(event), event.url.searchParams)))
    .delete("/api/services/:id", async event => disconnect(db, vault, userId, [await own(event)]))
    .handler(event)
}
