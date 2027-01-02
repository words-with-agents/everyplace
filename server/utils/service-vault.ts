import { and, asc, eq, isNotNull, isNull, lt, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import { type ServiceTool, services } from "../databases/default/everyplace.ts"
import { isListedUser } from "./access.ts"
import { type Db, newId } from "./everyplace.ts"
import { requireRecentPasskey } from "./recent-passkey.ts"
import type { LiveTool } from "./service-mcp.ts"
import { serviceAddressHelp, serviceUrl } from "../../shared/service-address.ts"
import { DESCRIPTION_LENGTH } from "../../shared/service-scope.ts"
import { type Caller, endPermissions, whoCalls } from "./service-access.ts"
import { resealConnections, type Service, serviceConnections } from "./service-connections.ts"

const MAX_SERVICES = 50
/** How long the page of a service waits for the person to sign in. */
const SIGN_IN_MS = 10 * 60 * 1000
/** The most characters that one tool gets. It is far more than a long document, and a request that waits keeps them. */
const MAX_INPUT = 100_000
/** How long ago an assistant read something that could still be in what it wants to send. */
const READ_BEFORE_MS = 24 * 60 * 60 * 1000

export interface VaultEnv {
  db: Db
  /** `EVERYPLACE_SERVICES_KEYS`. */
  keys: () => string
  /** `EVERYPLACE_MEMBERS`. */
  members: () => string
  /** `EVERYPLACE_PRODUCT_ADMINS`. */
  operators: () => string
  /** The address of Everyplace. */
  origin: string
  /** Counts something that is about to leave for a service, and answers whether this person may still send it. */
  mayGoOut: (userId: string) => Promise<boolean>
}

type Row = typeof services.$inferSelect

/** Only the kind of the error: its text can hold an address, or something that the service said. */
const report = (what: string, error: unknown) => console.error(`[services] ${what}`, (error as { code?: string }).code ?? (error as Error).name)

const mine = (userId: string, id: string) => and(eq(services.userId, userId), eq(services.id, id))

const known = ({ name, description, reads, hash }: Pick<LiveTool, keyof ServiceTool & keyof LiveTool>): ServiceTool => ({ name, description: description.slice(0, DESCRIPTION_LENGTH), reads, hash })

/** The tool as the person knows it, unless it waits for them to look at it. */
const knownTool = ({ tools }: Row, name: string) => tools?.find(tool => tool.name === name && !tool.pendingReview)

/**
 * The only door to the online services of a person. It alone reads their keys, their addresses and what the person allowed,
 * and it checks who calls for every operation. It takes and answers plain JSON, and never a key, so it can move to a Worker
 * of its own over the same tables.
 */
export function serviceVault(env: VaultEnv, caller: Caller) {
  const { db, keys, origin, mayGoOut } = env
  let who: ReturnType<typeof whoCalls> | undefined
  const whoIsIt = () => who ??= whoCalls(env, caller)
  let opened: ReturnType<typeof serviceConnections> | undefined
  const connections = (userId: string) => opened ??= serviceConnections(db, keys(), userId)

  const refuse = (message: string) => new HTTPError({ status: 403, message })
  async function person() {
    const { userId, session } = await whoIsIt()
    if (!session) throw refuse("Only the person can do this, in Everyplace.")
    return { userId, session }
  }
  async function reader() {
    const { userId, may, session } = await whoIsIt()
    if (!may.read) throw refuse("The person did not let this assistant use their online services.")
    return { userId, session }
  }
  async function asker() {
    const { userId, may, session } = await whoIsIt()
    if (!may.ask) throw refuse("The person did not let this assistant ask for changes.")
    return { userId, session }
  }

  async function goOut(userId: string) {
    if (!await mayGoOut(userId)) throw new HTTPError({ status: 429, message: "Your online services were used too often just now, so nothing was sent. Wait a minute and try again." })
  }
  function checkSize(input: Record<string, unknown>) {
    if (JSON.stringify(input).length > MAX_INPUT) throw new HTTPError({ status: 413, message: `This is too long for one request. Send up to ${MAX_INPUT} characters.` })
  }

  async function find(userId: string, id: string) {
    const [service] = await db.select().from(services).where(mine(userId, id))
    if (!service) throw new HTTPError({ status: 404, message: "No service with that id." })
    return service
  }
  /** The services that the person finished connecting. */
  const finished = (userId: string) => db.select().from(services).where(and(eq(services.userId, userId), isNotNull(services.tools)))
    .orderBy(asc(services.createdAt), asc(services.id))
  const shown = async (userId: string, { id, name, url }: Row) => ({ id, name, url, ...(await connections(userId).accounts([id]))[id]! })

  async function findApproval(userId: string, id: string) {
    const approval = await connections(userId).approval(id)
    if (!approval) throw new HTTPError({ status: 404, message: "This request is not here any more. If nobody approved it in 15 minutes, nothing was sent." })
    return { ...approval, service: await find(userId, approval.service) }
  }

  /** The names of the other services that an assistant read from before this request. */
  async function readBefore(userId: string, service: Row, at: number) {
    const [ran, others] = await Promise.all([connections(userId).ran(at - READ_BEFORE_MS, at), finished(userId)])
    return others.filter(({ id, tools }) => id !== service.id
      && ran.some(({ service, tool }) => service === id && tools!.find(({ name }) => name === tool)?.reads !== false)).map(({ name }) => name)
  }

  /** Disconnects these services. The answer names the ones that did not confirm it, and the ones that are still here. */
  async function remove(userId: string, rows: (Service & { name: string; tools?: unknown; signedIn?: boolean })[]) {
    const unconfirmed: string[] = [], failed: string[] = []
    await Promise.all(rows.map(async row => {
      // Nothing that a service or a key does can keep a service here: deleting its row takes everything else with it.
      const confirmed = await (async () => connections(userId).disconnect(row))().catch(error => report("A service could not be signed out", error))
      try {
        await db.delete(services).where(mine(userId, row.id))
        // A sign-in that the person never finished gave no key that a service could still accept.
        if (!confirmed && (row.signedIn || row.tools)) unconfirmed.push(row.name)
      } catch (error) {
        report("A service could not be removed", error)
        failed.push(row.name)
      }
    }))
    return { unconfirmed, failed }
  }

  const operations = {
    /** The services that the person finished connecting, with the tools as the person knows them. */
    async services() {
      const { userId } = await reader()
      const rows = await finished(userId), accounts = await connections(userId).accounts(rows.map(row => row.id))
      return rows.map(({ id, name, url, tools }) => ({ id, name, url, tools: tools!, ...accounts[id]! }))
    },

    /** What the person sees about one service: its tools, what ran there, and the other services that assistants can read. */
    async service(id: string) {
      const { userId } = await person()
      const service = await find(userId, id)
      const opened = connections(userId)
      const [about, activity, all] = await Promise.all([shown(userId, service), opened.activity(service), finished(userId)])
      return { ...about, tools: service.tools ?? [], activity, alsoReads: all.filter(other => other.id !== id && other.tools!.some(tool => tool.allowed)).map(({ name }) => name) }
    },

    /** Starts a connection and answers the page of the service where the person signs in. */
    async signIn(address: string) {
      const { userId, session } = await person()
      const url = serviceUrl(address)?.href
      if (!url) throw new HTTPError({ status: 400, message: serviceAddressHelp })
      // The same host can end in a dot or answer on another port.
      const hostname = (address: string) => new URL(address).hostname.replace(/\.+$/, "")
      if (hostname(url) === hostname(origin)) throw new HTTPError({ status: 400, message: "This is the address of Everyplace itself. Enter the address of another service." })
      await requireRecentPasskey(db, session)
      await goOut(userId)
      // A sign-in that the person never finished leaves nothing behind once they start another.
      await remove(userId, await db.select().from(services)
        .where(and(eq(services.userId, userId), isNull(services.tools), lt(services.createdAt, Date.now() - SIGN_IN_MS))))
      const service = { id: newId("sv_"), name: new URL(url).host, url }
      const [added] = await db.insert(services).select(sql`SELECT ${service.id}, ${userId}, ${service.name}, ${url}, NULL, ${Date.now()}
        WHERE (SELECT count(*) FROM ${services} WHERE ${eq(services.userId, userId)}) < ${MAX_SERVICES}`).returning({ id: services.id })
      if (!added) throw new HTTPError({ status: 409, message: `You can connect up to ${MAX_SERVICES} services. Disconnect one first.` })
      try {
        return await connections(userId).signIn(service, `${origin}/api/services/${service.id}/callback`)
      } catch (error) {
        report("A sign-in could not be started", error)
        await remove(userId, [service])
        throw new HTTPError({ status: 502, message: `Everyplace could not start a sign-in with ${service.name}. Check the address.` })
      }
    },

    /** Finishes a connection with what the service sent back. One that does not work leaves nothing. An answer to no sign-in that waits changes nothing. */
    async finishSignIn(id: string, answer: { state: string; code?: string; error?: string }): Promise<{ connected: true } | { connected: false; url: string; unconfirmed: string[] }> {
      const { userId } = await person()
      const service = await find(userId, id)
      if (service.tools) return { connected: true }
      await goOut(userId)
      let signedIn = false
      try {
        if (!await connections(userId).finishSignIn(service, answer)) {
          // The same answer can arrive twice, and the first one may have connected it.
          const [now] = await db.select({ tools: services.tools }).from(services).where(mine(userId, id))
          return now?.tools ? { connected: true } : { connected: false, url: service.url, unconfirmed: [] }
        }
        signedIn = true
        const tools = (await connections(userId).tools(service)).map(known)
        const saved = await db.update(services).set({ tools }).where(mine(userId, id)).returning({ id: services.id })
        if (!saved.length) throw new Error("The service was disconnected during the sign-in.")
        return { connected: true }
      } catch (error) {
        report("A service could not be connected", error)
        const { unconfirmed } = await remove(userId, [{ ...service, signedIn }])
        return { connected: false, url: service.url, unconfirmed }
      }
    },

    /** What the service says now about its tools, and what the person decided about each one. */
    async tools(id: string) {
      const { userId } = await reader()
      const service = await find(userId, id)
      await goOut(userId)
      const before = new Map(service.tools?.map(tool => [tool.name, tool]))
      const tools = (await connections(userId).tools(service)).map(({ name, description, reads, hash, inputSchema }) => {
        const previous = before.get(name), same = previous?.hash === hash
        return { name, description, reads, hash, inputSchema, allowed: same && previous.allowed === true, changed: !same || previous.pendingReview === true }
      })
      return { id, name: service.name, url: service.url, tools }
    },

    /** Runs a tool that reads and that the person allowed, and answers what the service said, or why it did not run. */
    async read(id: string, tool: string, input: Record<string, unknown>): Promise<{ result: unknown } | { stopped: "writes" | "unseen" | "not allowed" | "changed" }> {
      const { userId } = await reader()
      checkSize(input)
      const service = await find(userId, id), before = knownTool(service, tool)
      if (before && !before.reads) return { stopped: "writes" }
      if (before && !before.allowed) return { stopped: "not allowed" }
      await goOut(userId)
      if (!before) {
        if ((await connections(userId).tools(service)).some(({ name }) => name === tool)) return { stopped: "unseen" }
        throw new HTTPError({ status: 404, message: "This service has no tool with that name. Call search_services." })
      }
      const answer = await connections(userId).read(service, before, input)
      return answer.changed ? { stopped: "changed" } : { result: answer.result }
    },

    /** Keeps a change for the person to approve, and answers its id. Nothing is sent. With `look`, they have to see the tool first. */
    async ask(id: string, tool: string, input: Record<string, unknown>) {
      const { userId } = await asker()
      checkSize(input)
      const service = await find(userId, id), before = knownTool(service, tool)
      if (before?.reads) throw new HTTPError({ status: 400, message: "This tool only reads, so nobody has to approve it. Use read_service." })
      await goOut(userId)
      return connections(userId).ask(service, tool, before, input)
    },

    /** A change that waits for the person, or what became of it. The person also sees from where an assistant read before it. */
    async approval(id: string) {
      const { userId, session } = await asker()
      const { at, service, ...approval } = await findApproval(userId, id)
      return { ...approval, service: await shown(userId, service), ...(session ? { readBefore: await readBefore(userId, service, at) } : {}) }
    },

    /** Runs a change once, exactly as the person saw it, or drops it. */
    async decide(id: string, approve: boolean) {
      const { userId, session } = await person()
      const { service, tool, status } = await findApproval(userId, id)
      if (status !== "waiting") throw new HTTPError({ status: 409, message: "This request does not wait for you any more." })
      if (approve) {
        await requireRecentPasskey(db, session)
        await goOut(userId)
        await connections(userId).approve(service, id, tool)
      } else await connections(userId).deny(service, id)
      return { status: (await findApproval(userId, id)).status }
    },

    /** Keeps what the person decided about the tools that they looked at, and answers what is there now. Each decision identifies the definition the person saw. */
    async allow(id: string, decided: { name: string; hash: string }[], allowed: boolean) {
      const { userId, session } = await person()
      const service = await find(userId, id), tools = service.tools ?? []
      if (allowed) await requireRecentPasskey(db, session)
      const before = new Map(tools.map(tool => [tool.name, tool]))
      // Taking back a permission does not wait for the service.
      const asked = allowed || !decided.every(({ name, hash }) => !before.get(name)?.pendingReview && before.get(name)?.hash === hash)
      if (asked) await goOut(userId)
      const catalog = asked ? await connections(userId).tools(service) : tools
      const now = new Map(catalog.map(tool => [tool.name, tool]))
      const next = new Map(decided.flatMap(({ name, hash }) => {
        const tool = now.get(name)
        // The service dropped it since the person saw the list, so there is nothing left to decide.
        if (!tool) return []
        if (tool.hash !== hash) throw new HTTPError({ status: 409, message: `The tool ${name} changed since you last saw it. Open its page to see what it does now.` })
        if (allowed && !tool.reads) throw new HTTPError({ status: 400, message: "This tool can change something, so Everyplace asks you every time." })
        return [[name, { ...known(tool), allowed }] as const]
      }))
      const saving = catalog.map(tool => {
        const previous = before.get(tool.name)
        return next.get(tool.name) ?? (previous?.hash === tool.hash ? previous : { ...known(tool), pendingReview: true })
      })
      const [saved] = await db.update(services).set({ tools: saving })
        .where(and(mine(userId, id), eq(services.tools, tools))).returning({ id: services.id })
      if (!saved) throw new HTTPError({ status: 409, message: "This service changed at the same time. Try again." })
      return { tools: saving }
    },

    /** Signs the person out of one service and removes everything kept for it. Without an id it does so for all of them, and no assistant keeps its permission for the next one. */
    async disconnect(id?: string) {
      const { userId } = await person()
      if (id) return remove(userId, [await find(userId, id)])
      await endPermissions(db, userId)
      return remove(userId, await db.select().from(services).where(eq(services.userId, userId)))
    },

    /** Seals what people have with the first key, for a few people at a time. Only whoever runs Everyplace can do it. */
    async reseal() {
      const { userId } = await person()
      if (!isListedUser(userId, env.operators())) throw new HTTPError({ status: 404 })
      return resealConnections(db, keys())
    },
  }

  /** An error that nobody expected can hold an address, a key or what a service said, so only its kind goes on. */
  const safely = <A extends unknown[], T>(name: string, run: (...input: A) => Promise<T>) => async (...input: A) => {
    try {
      return await run(...input)
    } catch (error) {
      if (error instanceof HTTPError) throw error
      report(`${name} failed`, error)
      throw new HTTPError({ status: 500, message: "Everyplace could not do this. Try again." })
    }
  }
  return Object.fromEntries(Object.entries(operations).map(([name, run]) => [name, safely(name, run as (...input: unknown[]) => Promise<unknown>)])) as typeof operations
}

export type Vault = ReturnType<typeof serviceVault>
