import { defineConnection } from "@vite-hub/connections"
import { createConnectionsRuntime, createDatabaseConnectionStore, isConnectionError } from "@vite-hub/connections/server"
import { eq } from "drizzle-orm"
import { HTTPError } from "h3"
import { decodeJwt } from "jose"
import * as v from "valibot"
import { type ServiceTool, services } from "../databases/default/everyplace.ts"
import type { Db } from "./everyplace.ts"
import { type LiveTool, openService } from "./service-mcp.ts"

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
    throw new Error("EVERYPLACE_SERVICES_KEYS needs one or more keys from `openssl rand -base64 32`, the current one first")
  return keys
}

/** The fields that the service needs and this input does not have. */
export function missingFields({ inputSchema: { required } }: Pick<LiveTool, "inputSchema">, input: Record<string, unknown>) {
  return Array.isArray(required) ? required.map(String).filter(field => !Object.hasOwn(input, field)) : []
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
 * The only file that may touch the key of a connected service. It works for one person, takes and returns plain JSON,
 * and never returns a key, so it can move to a Worker of its own over the same tables and `EVERYPLACE_SERVICES_KEYS`.
 */
export function serviceVault(db: Db, keys: string, userId: string) {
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
      throw new HTTPError({ status: 502, message: "The service did not give an answer that Everyplace can use.", cause: error })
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

    /** Finishes the sign-in with what the service sent back. */
    async finishSignIn(service: Service, { state, code, error }: { state: string; code?: string; error?: string }) {
      await runtime(service).complete({ actor, state, code, error })
    },

    /** What the service offers now. */
    tools: (service: Service) => withService(service, {}, session => session.tools()),

    /** Runs a tool that the person allowed, and answers what the service said. */
    read(service: Service, tool: KnownTool, input: Record<string, unknown>) {
      return withService(service, { [tool.name]: "allow" }, async session =>
        await isUnchanged(session, tool) ? { changed: false as const, result: await session.run(tool.name, input) } : { changed: true as const })
    },

    /** Keeps a request to run a tool until the person approves it, and answers its id. Nothing is sent. With `complete`, it answers the fields that are missing instead of keeping a request without them. */
    async askToWrite(service: Service, tool: KnownTool, input: Record<string, unknown>, complete = false): Promise<{ changed: true } | { changed: false; missing: string[] } | { changed: false; approval: string }> {
      const request = crypto.randomUUID()
      try {
        const missing = await withService(service, { [tool.name]: { approve: tool.hash } }, async session => {
          const now = (await session.tools()).find(({ name }) => name === tool.name)
          const missing = now && complete ? missingFields(now, input) : []
          if (now?.hash === tool.hash && !missing.length) await session.run(tool.name, input)
          return missing
        }, request)
        return missing.length ? { changed: false, missing } : { changed: true }
      } catch (error) {
        const approval = created.get(request)
        if (!approval || !isConnectionError(error)) throw error
        return { changed: false, approval }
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
      return { id, service: approval.name, tool, input: body.params.arguments, status }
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
