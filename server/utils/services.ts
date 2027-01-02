import { and, asc, eq, getTableColumns, isNotNull, isNull, lt, sql } from "drizzle-orm"
import { getRouterParam, H3, type H3Event, HTTPError, redirect } from "h3"
import * as v from "valibot"
import { type ServiceTool, services } from "../databases/default/everyplace.ts"
import { type Db, newId } from "./everyplace.ts"
import { requireRecentPasskey } from "./recent-passkey.ts"
import type { LiveTool } from "./service-mcp.ts"
import { serviceAddressHelp, serviceAddressLimit, serviceUrl } from "../../shared/service-address.ts"
import { type Service, serviceVault } from "./service-vault.ts"

type Vault = ReturnType<typeof serviceVault>

const MAX_SERVICES = 50
/** How long the page of a service waits for the person to sign in. */
const SIGN_IN_MS = 10 * 60 * 1000

export const serviceAddress = v.pipe(v.string(), v.trim(), v.maxLength(serviceAddressLimit), v.check(address => !!serviceUrl(address), serviceAddressHelp))

async function readBody<T extends v.GenericSchema>(event: H3Event, schema: T) {
  const body = v.safeParse(schema, await event.req.json().catch(() => null))
  if (!body.success) throw new HTTPError({ status: 400, message: body.issues[0].message })
  return body.output
}

/** Only the kind of the error: its text can hold an address, or something that the service said. */
const report = (what: string, error: unknown) => console.error(`[services] ${what}`, (error as { code?: string }).code ?? (error as Error).name)

const mine = (userId: string, id: string) => and(eq(services.userId, userId), eq(services.id, id))

export async function findService(db: Db, userId: string, id: string) {
  const [service] = await db.select().from(services).where(mine(userId, id))
  if (!service) throw new HTTPError({ status: 404, message: "No service with that id." })
  return { ...service, tools: service.tools ?? [], finished: service.tools !== null }
}

/** A request to change something in a service, with the service that it is for. */
export async function findApproval(db: Db, vault: Vault, userId: string, id: string) {
  const approval = await vault.approval(id)
  if (!approval) throw new HTTPError({ status: 404, message: "This request is not here any more. If nobody approved it in 15 minutes, nothing was sent." })
  return { ...approval, service: await findService(db, userId, approval.service) }
}

/** What the list of services shows: the ones that the person finished connecting, without their tools. */
async function listConnected(db: Db, vault: Vault, userId: string) {
  const rows = await db.select({ id: services.id, name: services.name }).from(services).where(and(eq(services.userId, userId), isNotNull(services.tools)))
    .orderBy(asc(services.createdAt), asc(services.id))
  const accounts = await vault.accounts(rows.map(row => row.id))
  return rows.map(row => ({ ...row, ...accounts[row.id]! }))
}

/** The services that the person finished connecting, with their tools. */
export async function listServices(db: Db, vault: Vault, userId: string) {
  const { userId: _owner, ...columns } = getTableColumns(services)
  const rows = await db.select(columns).from(services).where(and(eq(services.userId, userId), isNotNull(services.tools)))
    .orderBy(asc(services.createdAt), asc(services.id))
  const accounts = await vault.accounts(rows.map(row => row.id))
  return rows.map(row => ({ ...row, tools: row.tools!, ...accounts[row.id]! }))
}

/** Disconnects these services. The answer names the ones that did not confirm it, and the ones that are still here. */
async function disconnect(db: Db, vault: Vault, userId: string, rows: (Service & { name: string; tools?: unknown; finished?: boolean; signedIn?: boolean })[]) {
  const unconfirmed: string[] = [], failed: string[] = []
  await Promise.all(rows.map(async row => {
    try {
      // A sign-in that the person never finished gave no key that a service could still accept.
      if (!await vault.disconnect(row) && (row.signedIn || (row.finished ?? row.tools))) unconfirmed.push(row.name)
      await db.delete(services).where(mine(userId, row.id))
    } catch (error) {
      report("A service could not be disconnected", error)
      failed.push(row.name)
    }
  }))
  return { unconfirmed, failed }
}

/** Disconnects every service of this person, also one that they never finished connecting. */
export async function disconnectAll(db: Db, userId: string, keys: () => string) {
  const rows = await db.select().from(services).where(eq(services.userId, userId))
  return rows.length ? disconnect(db, serviceVault(db, keys(), userId), userId, rows) : { unconfirmed: [], failed: [] }
}

const known = ({ name, description, reads, hash }: Pick<LiveTool, keyof ServiceTool & keyof LiveTool>): ServiceTool => ({ name, description: description.slice(0, 200), reads, hash })

/** What the service says now about one tool, and whether the person knew it like that. */
async function lookAt(vault: Vault, service: Awaited<ReturnType<typeof findService>>, name: string) {
  const tool = (await vault.tools(service)).find(tool => tool.name === name)
  if (!tool) throw new HTTPError({ status: 404, message: `${service.name} does not offer this tool now.` })
  const before = service.tools.find(tool => tool.name === name)
  return { ...known(tool), description: tool.description, allowed: before?.hash === tool.hash && before.allowed === true, changed: before?.hash !== tool.hash || before.pendingReview === true }
}

/** Keeps what the person decided about the tools that they looked at, and answers what is there now. Each decision identifies the definition the person saw. */
async function decide(db: Db, vault: Vault, service: Awaited<ReturnType<typeof findService>>, decided: { name: string; hash: string }[], allowed: boolean) {
  const before = new Map(service.tools.map(tool => [tool.name, tool]))
  // Taking back a permission does not wait for the service.
  const catalog = !allowed && decided.every(({ name, hash }) => !before.get(name)?.pendingReview && before.get(name)?.hash === hash) ? service.tools : await vault.tools(service)
  const now = new Map(catalog.map(tool => [tool.name, tool]))
  const next = new Map(decided.flatMap(({ name, hash }) => {
    const tool = now.get(name)
    // The service dropped it since the person saw the list, so there is nothing left to decide.
    if (!tool) return []
    if (tool.hash !== hash) throw new HTTPError({ status: 409, message: `The tool ${name} changed since you last saw it. Open its page to see what it does now.` })
    if (allowed && !tool.reads) throw new HTTPError({ status: 400, message: "This tool can change something, so Everyplace asks you every time." })
    return [[name, { ...known(tool), allowed }] as const]
  }))
  const tools = catalog.map(tool => {
    const previous = before.get(tool.name)
    return next.get(tool.name) ?? (previous?.hash === tool.hash ? previous : { ...known(tool), pendingReview: true })
  })
  const [saved] = await db.update(services).set({ tools })
    .where(and(mine(service.userId, service.id), eq(services.tools, service.tools))).returning({ id: services.id })
  if (!saved) throw new HTTPError({ status: 409, message: "This service changed at the same time. Try again." })
  return tools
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
async function finish(db: Db, vault: Vault, userId: string, service: Awaited<ReturnType<typeof findService>>, answer: URLSearchParams) {
  let signedIn = false
  if (!service.finished) try {
    await vault.finishSignIn(service, {
      state: answer.get("state") ?? "", code: answer.get("code") ?? undefined, error: answer.get("error") ?? undefined,
    })
    signedIn = true
    const tools = (await vault.tools(service)).map(known)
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

/** The routes under `/api/services`, for the person who is signed in. What lets an assistant act needs their passkey, and what stops it never does. */
export function serveServices(event: H3Event, db: Db, session: { id: string; userId: string }, keys: string) {
  const { userId } = session
  const vault = serviceVault(db, keys, userId)
  const service = (event: H3Event) => findService(db, userId, getRouterParam(event, "id")!)
  const tool = (event: H3Event) => getRouterParam(event, "tool", { decode: true })!
  const approval = (event: H3Event) => findApproval(db, vault, userId, getRouterParam(event, "approval")!)
  /** What the pages show about a service. */
  const shown = async ({ id, name, url }: Service & { name: string }) => ({ id, name, url, ...(await vault.accounts([id]))[id]! })

  return new H3()
    .get("/api/services", async () => ({ services: await listConnected(db, vault, userId) }))
    .post("/api/services", async event => {
      const url = new URL((await readBody(event, v.object({ address: serviceAddress }))).address)
      if (url.hostname.replace(/\.+$/, "") === event.url.hostname) throw new HTTPError({ status: 400, message: "This is the address of Everyplace itself. Enter the address of another service." })
      await requireRecentPasskey(db, session)
      return { url: await connect(db, vault, userId, url.href, event.url.origin) }
    })
    .delete("/api/services", async () => disconnectAll(db, userId, () => keys))
    .get("/api/services/approvals/:approval", async event => {
      const found = await approval(event)
      return { ...found, service: await shown(found.service) }
    })
    .post("/api/services/approvals/:approval", async event => {
      const { approve } = await readBody(event, v.object({ approve: v.boolean() }))
      const { id, service, tool, status } = await approval(event)
      if (status !== "waiting") throw new HTTPError({ status: 409, message: "This request does not wait for you any more." })
      if (approve) {
        await requireRecentPasskey(db, session)
        await vault.approve(service, id, tool)
      } else await vault.deny(service, id)
      return { status: (await approval(event)).status }
    })
    .post("/api/services/:id/approvals", async event => {
      const { tool, input } = await readBody(event, v.object({ tool: v.string(), input: v.record(v.string(), v.unknown()) }))
      const found = await service(event), known = found.tools.find(({ name }) => name === tool)
      const asked = known && !known.reads ? await vault.askToWrite(found, known, input) : undefined
      if (!asked || !("approval" in asked)) throw new HTTPError({ status: 409, message: "You have to look at this first, because it is new or changed." })
      return { approval: asked.approval }
    })
    .get("/api/services/:id", async event => {
      const found = await service(event)
      return { ...await shown(found), tools: found.tools, activity: await vault.activity(found) }
    })
    .delete("/api/services/:id", async event => disconnect(db, vault, userId, [await service(event)]))
    .get("/api/services/:id/callback", async event => redirect(await finish(db, vault, userId, await service(event), event.url.searchParams)))
    .get("/api/services/:id/tools/:tool", async event => {
      const found = await service(event)
      return { ...await lookAt(vault, found, tool(event)), service: await shown(found) }
    })
    .post("/api/services/:id/tools", async event => {
      const { allow } = await readBody(event, v.object({ allow: v.array(v.object({ name: v.string(), hash: v.string() })) }))
      const found = await service(event)
      await requireRecentPasskey(db, session)
      return { tools: await decide(db, vault, found, allow, true) }
    })
    .post("/api/services/:id/tools/:tool", async event => {
      const { hash, allowed } = await readBody(event, v.object({ hash: v.string(), allowed: v.boolean() }))
      const found = await service(event)
      if (allowed) await requireRecentPasskey(db, session)
      const tools = await decide(db, vault, found, [{ name: tool(event), hash }], allowed)
      if (!tools.some(({ name }) => name === tool(event))) throw new HTTPError({ status: 404, message: `${found.name} does not offer this tool now.` })
      return { allowed }
    })
    .handler(event)
}
