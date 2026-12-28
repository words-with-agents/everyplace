import { defineConnection } from "@vite-hub/connections"
import { createConnectionsRuntime, createDatabaseConnectionStore, isConnectionError } from "@vite-hub/connections/server"
import { HTTPError } from "h3"
import { decodeJwt } from "jose"
import * as v from "valibot"
import type { ServiceTool } from "../databases/default/everyplace.ts"
import type { Db } from "./everyplace.ts"
import { openService } from "./service-mcp.ts"

export interface Service {
  id: string
  url: string
}

/** A tool as the person knows it. Nothing runs when the service describes it differently now. */
type KnownTool = Pick<ServiceTool, "name" | "hash">
type Permissions = Record<string, "allow" | { approve: string }>

/** How long a person can approve a request. The connections store refuses an older one. */
const APPROVAL_MS = 15 * 60 * 1000

const requestSchema = v.object({ tool: v.string(), body: v.pipe(v.string(), v.parseJson(), v.object({ params: v.object({ arguments: v.record(v.string(), v.unknown()) }) })) })

/** Who calls a service for the person. They decide as themselves, so an approval always carries their own id. */
const ASSISTANT = "assistant"

function readKeys(value: string) {
  const keys = value.split(",").map(key => key.trim()).filter(Boolean).map(key => new Uint8Array(Buffer.from(key, "base64")))
  if (!keys.length || keys.some(key => key.length !== 32))
    throw new Error("EVERYPLACE_SERVICES_KEYS needs one or more keys from `openssl rand -base64 32`, the current one first")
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
 * The only file that may touch the key of a connected service. It works for one person, takes and returns plain JSON,
 * and never returns a key, so it can move to a Worker of its own over the same tables and `EVERYPLACE_SERVICES_KEYS`.
 */
export function serviceVault(db: Db, keys: string, userId: string) {
  const store = createDatabaseConnectionStore({ db, encryptionKeys: readKeys(keys), owner: userId })
  const actor = `user:${userId}`
  const runtime = ({ id, url }: Service, mcpTools: Permissions = {}) => createConnectionsRuntime({
    store,
    definitions: {
      [id]: defineConnection({
        provider: { id, mcp: url, clientName: "Everyplace", account },
        scopes: [],
        access: { [ASSISTANT]: { mcpTools } },
      }),
    },
  })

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
          if (tool || !isConnectionError(error, ["CONNECTIONS_EXECUTION_UNKNOWN"])) throw error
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

    /** Keeps a request to run a tool until the person approves it, and answers its id. Nothing is sent. */
    async askToWrite(service: Service, tool: KnownTool, input: Record<string, unknown>) {
      const request = crypto.randomUUID()
      try {
        await withService(service, { [tool.name]: { approve: tool.hash } }, async session => {
          if (await isUnchanged(session, tool)) await session.run(tool.name, input)
        }, request)
        return { changed: true as const }
      } catch (error) {
        if (!isConnectionError(error)) throw error
      }
      const { approvals } = await store.approvals.list({ name: service.id, status: "pending" })
      return { changed: false as const, approval: approvals.find(approval => approval.invocationId === request)!.id }
    },

    /** A request that waits for the person, or what became of it. */
    async approval(id: string) {
      await store.approvals.recover(new Date().toISOString())
      const approval = await store.approvals.get(id)
      if (!approval) return
      const { tool, body } = v.parse(requestSchema, approval.input)
      const status = {
        pending: Date.now() - approval.createdAt.getTime() < APPROVAL_MS ? "waiting" as const : "expired" as const,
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
      return (await runtime(service).forget({ actor, name: service.id })).confirmed
    },
  }
}
