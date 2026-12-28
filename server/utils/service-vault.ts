import { defineConnection } from "@vite-hub/connections"
import { createConnectionsRuntime, createDatabaseConnectionStore } from "@vite-hub/connections/server"
import { decodeJwt } from "jose"
import type { Db } from "./everyplace.ts"
import { openService } from "./service-mcp.ts"

export interface Service {
  id: string
  url: string
}

/** Who calls a service for the person. They decide as themselves, so an approval always carries their own id. */
const ASSISTANT = "assistant"

function readKeys(value: string) {
  const keys = value.split(",").map(key => key.trim()).filter(Boolean).map(key => new Uint8Array(Buffer.from(key, "base64")))
  if (!keys.length || keys.some(key => key.length !== 32))
    throw new Error("EVERYPLACE_SERVICES_KEYS needs one or more keys from `openssl rand -base64 32`, the current one first")
  return keys
}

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
  const runtime = ({ id, url }: Service) => createConnectionsRuntime({
    store,
    definitions: {
      [id]: defineConnection({
        provider: { id, mcp: url, clientName: "Everyplace", account },
        scopes: [],
        access: { [ASSISTANT]: { mcpTools: {} } },
      }),
    },
  })
  const open = (service: Service) => {
    const client = runtime(service).client(service.id, { actor: ASSISTANT })
    return openService((body, headers) => client.fetch(service.url, { method: "POST", headers, body }))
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

    async tools(service: Service) {
      return (await open(service)).tools()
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
