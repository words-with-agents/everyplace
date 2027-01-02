import { createHash } from "node:crypto"
import { defineConnection } from "@vite-hub/connections"
import { createConnectionsRuntime, createDatabaseConnectionStore, isConnectionError } from "@vite-hub/connections/server"
import { eq, type SQL, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import { decodeJwt } from "jose"
import * as v from "valibot"
import { type ServiceTool, services } from "../databases/default/everyplace.ts"
import type { Db } from "./everyplace.ts"
import { missingFields, openService } from "./service-mcp.ts"

export interface Service {
  id: string
  url: string
}

/** A tool as the person knows it. Nothing runs when the service describes it differently now. */
type KnownTool = Pick<ServiceTool, "name" | "hash">
type Permissions = Record<string, "allow" | { approve: string }>

const requestSchema = v.object({ tool: v.string(), body: v.pipe(v.string(), v.parseJson(), v.object({ params: v.object({ arguments: v.record(v.string(), v.unknown()) }) })) })

/** Who calls a service for the person. They decide as themselves, so an approval always carries their own id. */
const ASSISTANT = "assistant"

function readKeys(value: string) {
  const keys = value.split(",").map(key => key.trim()).filter(Boolean).map(key => new Uint8Array(Buffer.from(key, "base64")))
  if (!keys.length || keys.some(key => key.length !== 32))
    throw Object.assign(new Error("EVERYPLACE_SERVICES_KEYS needs one or more keys from `openssl rand -base64 32`, the current one first"), { code: "EVERYPLACE_SERVICES_KEYS" })
  return keys
}

const isUnchanged = async (session: Awaited<ReturnType<typeof openService>>, tool: KnownTool) =>
  (await session.tools()).some(({ name, hash }) => name === tool.name && hash === tool.hash)

/** Which account the person signed in to, when the service says it. Many do not. */
function account({ id_token }: { id_token?: string }) {
  if (!id_token) return
  try {
    const { sub, email } = decodeJwt(id_token)
    if (sub) return { id: sub, ...(typeof email === "string" ? { email } : {}) }
  } catch {
    // An unreadable answer names no account.
  }
}

/**
 * The connections of one person: the only code that opens the key of a service. Only `service-vault.ts` uses it, after it
 * knows who asks and what they may do.
 */
export function serviceConnections(db: Db, keys: string, userId: string) {
  const store = createDatabaseConnectionStore({ db, encryptionKeys: readKeys(keys), owner: userId })
  const actor = `user:${userId}`
  /** The approvals this vault created, by the call that asked for them. The error of Connections names the id only in its text. */
  const created = new Map<string, string>()
  const create = store.approvals.create
  store.approvals.create = async (approval, ...rest) => {
    await create(approval, ...rest)
    if (approval.invocationId) created.set(approval.invocationId, approval.id)
  }
  const definition = ({ id, url }: Service, mcpTools: Permissions = {}) => defineConnection({
    provider: { id, mcp: url, clientName: "Everyplace", account },
    scopes: [],
    access: { [ASSISTANT]: { mcpTools } },
  })
  const runtime = (service: Service, mcpTools?: Permissions) => createConnectionsRuntime({ store, definitions: { [service.id]: definition(service, mcpTools) } })

  /** Runs `use` in a session with the service, where only these tools can run. */
  async function withService<T>(service: Service, permissions: Permissions, use: (session: Awaited<ReturnType<typeof openService>>) => Promise<T>, invocationId?: string) {
    const connections = runtime(service, permissions)
    try {
      return await use(await openService(async (body, headers, tool) => {
        const send = () => connections.client(service.id, { actor: ASSISTANT, traceId: tool, invocationId }).fetch(service.url, { method: "POST", headers, body })
        try {
          return await send()
        } catch (error) {
          // Only a tool can change something, so anything else whose answer was lost is asked again.
          if (tool || (isConnectionError(error) && !isConnectionError(error, ["CONNECTIONS_EXECUTION_UNKNOWN"]))) throw error
          return await send()
        }
      }))
    } catch (error) {
      if (error instanceof HTTPError || isConnectionError(error, ["CONNECTIONS_APPROVAL_REQUIRED"])) throw error
      if (isConnectionError(error, ["CONNECTIONS_NEEDS_RECONNECT", "CONNECTIONS_NOT_CONNECTED"]))
        throw new HTTPError({ status: 409, message: "The sign-in to this service ended. The person has to disconnect it and connect it again." })
      if (isConnectionError(error, ["CONNECTIONS_DENIED"]))
        throw new HTTPError({ status: 429, message: "Too many requests for this service wait for the person already, so this one was not kept. They have to decide about some of them first." })
      // The cause can hold what was sent or answered, and whoever catches this could print it.
      throw new HTTPError({ status: 502, message: "The service did not give an answer that Everyplace can use." })
    }
  }

  return {
    /** Which of these services the person is signed in to now, and with which account. */
    async accounts(ids: string[]) {
      const states = await store.state.getMany!(ids)
      return Object.fromEntries(ids.map(id => {
        const state = states[id]
        return [id, { connected: state?.status === "connected", account: state?.accountEmail ?? state?.accountId ?? null }]
      }))
    },

    /** The page of the service where the person signs in. It sends them back to `returnTo`. */
    async signIn(service: Service, returnTo: string) {
      return (await runtime(service).authorize({ actor, name: service.id, redirectUri: returnTo })).url
    },

    /** Finishes the sign-in with what the service sent back. `false` means that this is not the answer to a sign-in that waits. */
    async finishSignIn(service: Service, { state, code, error }: { state: string; code?: string; error?: string }) {
      try {
        await runtime(service).complete({ actor, state, code, error })
        return true
      } catch (error) {
        if (isConnectionError(error, ["CONNECTIONS_AUTHORIZATION_EXPIRED"])) return false
        throw error
      }
    },

    /** What the service offers now. */
    tools: (service: Service) => withService(service, {}, session => session.tools()),

    /** Runs a tool that the person allowed, and answers what the service said. */
    read(service: Service, tool: KnownTool, input: Record<string, unknown>) {
      return withService(service, { [tool.name]: "allow" }, async session =>
        await isUnchanged(session, tool) ? { changed: false as const, result: await session.run(tool.name, input) } : { changed: true as const })
    },

    /**
     * Keeps a request to run a tool until the person approves it, and answers its id. Nothing is sent. The person is not
     * asked about a request without fields that the service needs, or with a tool that is not the one they `know`.
     */
    async ask(service: Service, tool: string, known: KnownTool | undefined, input: Record<string, unknown>): Promise<{ look: true } | { missing: string[] } | { approval: string }> {
      const request = crypto.randomUUID()
      try {
        return await withService(service, known ? { [tool]: { approve: known.hash } } : {}, async session => {
          const now = (await session.tools()).find(({ name }) => name === tool)
          if (!now) throw new HTTPError({ status: 404, message: "This service has no tool with that name. Call search_services." })
          const missing = missingFields(now, input)
          if (missing.length) return { missing }
          if (now.hash === known?.hash) await session.run(tool, input)
          return { look: true }
        }, request)
      } catch (error) {
        const approval = created.get(request)
        if (!approval || !isConnectionError(error)) throw error
        return { approval }
      }
    },

    /** A request that waits for the person, or what became of it. One that nobody approved in 15 minutes is gone. */
    async approval(id: string) {
      await store.approvals.recover(new Date().toISOString())
      const approval = await store.approvals.get(id)
      if (!approval) return
      const { tool, body } = v.parse(requestSchema, approval.input)
      const status = {
        pending: "waiting" as const,
        approved: "running" as const,
        executed: "done" as const,
        denied: "denied" as const,
        failed: approval.error === "CONNECTIONS_EXECUTION_UNKNOWN" ? "unknown" as const : "failed" as const,
      }[approval.status]
      return { id, service: approval.name, tool, input: body.params.arguments, status, at: approval.createdAt.getTime() }
    },

    /**
     * Runs a request once, as the person saw it. It does not run when the service describes the tool differently now.
     * It throws when the request was not waiting; `approval` tells how it went.
     */
    async approve(service: Service, id: string, tool: string) {
      const now = (await withService(service, {}, session => session.tools())).find(({ name }) => name === tool)
      try {
        await runtime(service, now ? { [tool]: { approve: now.hash } } : {}).approve({ actor, id })
      } catch (error) {
        if (!isConnectionError(error)) throw error
        if (isConnectionError(error, ["CONNECTIONS_INVALID_REQUEST"])) throw new HTTPError({ status: 409, message: "This request does not wait for you any more." })
      }
    },

    async deny(service: Service, id: string) {
      await runtime(service).deny({ actor, id })
    },

    /** The last tools that ran, without what was sent or answered. */
    async activity(service: Service) {
      const events = await runtime(service).activity({ name: service.id })
      const last = new Map(events.filter(event => event.traceId).toReversed().map(event => [event.operationId, event]))
      return [...last.values()].toReversed().map(({ traceId, timestamp, outcome }) => ({ tool: traceId!, at: Date.parse(timestamp), outcome }))
    },

    /** Which tools of which services ran between these two times. */
    async ran(from: number, to: number) {
      return db.all<{ service: string; tool: string }>(sql`SELECT DISTINCT substr(key, ${"connection/".length + 1}) AS service, json_extract(payload, '$.traceId') AS tool
        FROM vitehub_env_activity WHERE namespace = ${`connections:${userId}`} AND tool IS NOT NULL
          AND json_extract(payload, '$.timestamp') BETWEEN ${new Date(from).toISOString()} AND ${new Date(to).toISOString()}`)
    },

    /** Seals everything of this person with the first key. */
    async reseal() {
      await store.rotate!()
    },

    /**
     * Signs the person out and removes everything kept for this service. `false` means that the service did not confirm
     * that it stopped accepting the key.
     */
    async disconnect(service: Service) {
      // Connections keeps what two services share, so it has to know the others.
      const all = await db.select({ id: services.id, url: services.url }).from(services).where(eq(services.userId, userId))
      const definitions = Object.fromEntries([service, ...all].map(one => [one.id, definition(one)]))
      return (await createConnectionsRuntime({ store, definitions }).forget({ actor, name: service.id })).confirmed
    },
  }
}

const PEOPLE_AT_ONCE = 20

/**
 * Seals what people have under an older key with the first one, for a few people at a time. Answers how many people moved,
 * how many are left, and who could not be moved: an old key may go only when nobody is left.
 */
export async function resealConnections(db: Db, keys: string) {
  // What ViteHub writes before a sealed value: the first 8 bytes of the hash of its key.
  const current = createHash("sha256").update(readKeys(keys)[0]!).digest("hex").slice(0, 16)
  const older = (column: SQL, version: string) => sql`${column} LIKE ${`${version}:%`} AND ${column} NOT LIKE ${`${version}:${current}:%`}`
  // In no order, so that people who cannot be moved do not keep the others waiting.
  const waiting = await db.all<{ owner: string }>(sql`SELECT owner FROM (
    SELECT substr(namespace, ${"connections:".length + 1}) AS owner FROM vitehub_env_secrets WHERE namespace LIKE 'connections:%' AND ${older(sql`payload`, "v2")}
    UNION SELECT owner_id FROM vitehub_owned_connection_authorizations WHERE ${older(sql`verifier`, "v1")}
    UNION SELECT owner_id FROM vitehub_owned_connection_approvals WHERE ${older(sql`input`, "v1")}) ORDER BY random()`)
  const now = waiting.slice(0, PEOPLE_AT_ONCE)
  const moved = await Promise.allSettled(now.map(({ owner }) => serviceConnections(db, keys, owner).reseal()))
  const failed = now.filter((_, index) => moved[index]!.status === "rejected").map(({ owner }) => owner)
  return { moved: now.length - failed.length, left: waiting.length - now.length + failed.length, failed }
}
