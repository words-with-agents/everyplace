import { WorkerEntrypoint } from "cloudflare:workers"
import { drizzle } from "drizzle-orm/d1"
import type { HTTPError } from "h3"
import { HOSTED_ORIGIN } from "../../shared/origin.ts"
import type { Db } from "../utils/everyplace.ts"
import type { VaultAnswer, VaultWorker } from "../utils/open-vault.ts"
import type { Caller } from "../utils/service-access.ts"
import { serviceVault } from "../utils/service-vault.ts"

interface Env {
  DB: Parameters<typeof drizzle>[0]
  LIMIT: { limit: (of: { key: string }) => Promise<{ success: boolean }> }
  EVERYPLACE_SERVICES_KEYS: string
}

/**
 * The vault of the online services in a Worker of its own, which alone has their keys. It has no address, so only a Worker
 * that is bound to it can call it, and the vault still checks who each call is for.
 */
export default class extends WorkerEntrypoint<Env> implements VaultWorker {
  async run(caller: Caller, operation: string, input: unknown[]): Promise<VaultAnswer> {
    const { DB, LIMIT, EVERYPLACE_SERVICES_KEYS } = this.env
    const vault = serviceVault({
      db: drizzle(DB) as unknown as Db,
      keys: () => EVERYPLACE_SERVICES_KEYS,
      origin: HOSTED_ORIGIN,
      mayGoOut: async userId => (await LIMIT.limit({ key: userId })).success,
    }, caller)
    if (!Object.hasOwn(vault, operation)) return { refused: { status: 404, message: "The vault does not do this." } }
    try {
      return { value: await (vault as unknown as Record<string, (...input: unknown[]) => Promise<unknown>>)[operation]!(...input) }
    } catch (error) {
      // The vault throws nothing else, and an error loses its status on the way to another Worker.
      const { status, message, data } = error as HTTPError
      return { refused: { status, message, data } }
    }
  }
}
