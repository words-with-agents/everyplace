import { type H3Event, HTTPError } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { useRateLimit } from "vite-hub/rate-limit"
import type { Caller } from "./service-access.ts"
import { serviceVault, type Vault } from "./service-vault.ts"

/** What the vault answers from a Worker of its own. */
export type VaultAnswer = { value: unknown } | { refused: { status: number; message: string; data?: unknown } }
export interface VaultWorker { run: (caller: Caller, operation: string, input: unknown[]) => Promise<VaultAnswer> }

const vaultIn = (worker: VaultWorker, caller: Caller) => new Proxy({} as Vault, {
  get: (_, operation: string) => async (...input: unknown[]) => {
    const answer = await worker.run(caller, operation, input)
    if ("refused" in answer) throw new HTTPError(answer.refused)
    return answer.value
  },
})

/** The vault for whoever makes this request: in the Worker that this one is bound to (see `server/vault-worker`), or here. */
export function openVault(event: H3Event, caller: Caller): Vault {
  const bound = event.req.runtime?.cloudflare?.env as { SERVICES_VAULT?: VaultWorker } | undefined
  if (bound?.SERVICES_VAULT) return vaultIn(bound.SERVICES_VAULT, caller)
  return serviceVault({
    db,
    keys: () => useServerEnv(event).everyplace.servicesKeys.unseal(),
    origin: event.url.origin,
    async mayGoOut(userId) {
      const [limit] = await useRateLimit("services", { limit: 120, window: "1m" }).check(userId)
      if (limit && limit.code !== "RATE_LIMIT_LIMITED") throw limit
      return !limit
    },
  }, caller)
}
