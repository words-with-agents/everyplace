import { createDatabaseConnectionStore } from "@vite-hub/connections/server"
import type { Db } from "./everyplace.ts"

function readKeys(value: string) {
  const keys = value.split(",").map(key => key.trim()).filter(Boolean).map(key => new Uint8Array(Buffer.from(key, "base64")))
  if (!keys.length || keys.some(key => key.length !== 32))
    throw new Error("EVERYPLACE_SERVICES_KEYS needs one or more keys from `openssl rand -base64 32`, the current one first")
  return keys
}

/**
 * The only file that may touch the key of a connected service. It works for one person, takes and returns plain JSON,
 * and never returns a key, so it can move to a Worker of its own over the same tables and `EVERYPLACE_SERVICES_KEYS`.
 */
export function serviceVault(db: Db, keys: string, userId: string) {
  const store = createDatabaseConnectionStore({ db, encryptionKeys: readKeys(keys), owner: userId })
  return {
    /** Which of these services the person is signed in to now. */
    async connected(ids: string[]) {
      const states = await store.state.getMany!(ids)
      return ids.filter(id => states[id]?.status === "connected")
    },
  }
}
