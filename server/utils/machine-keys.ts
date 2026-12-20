import { apiKey } from "@better-auth/api-key"
import { HTTPError } from "h3"
import { and, eq, type SQL } from "drizzle-orm"
import { everyplaceMachines } from "../databases/default/everyplace.ts"
import { bearerToken, sha256 } from "./tokens.ts"

/**
 * A computer token is a Better Auth API key owned by the workspace owner, with `{ machineId, workspaceId }` as metadata.
 * `vite-hub/rate-limit` limits the device routes, so the plugin's own per-key limit is off, and `deferUpdates` keeps its
 * `lastRequest` write off the polling path.
 */
export const machineKeys = () => apiKey({ defaultPrefix: "lo_", enableMetadata: true, rateLimit: { enabled: false }, deferUpdates: true })

export type MachineKeyMetadata = { machineId: string; workspaceId: string }

/** The part of `useAuth(event).api` that computer tokens use. */
export interface MachineKeys {
  createApiKey(input: { body: { userId: string; prefix: string; metadata: MachineKeyMetadata } }): Promise<{ id: string; key: string }>
  verifyApiKey(input: { body: { key: string } }): Promise<{ valid: boolean; key: { id: string; metadata?: unknown } | null }>
}

/** Where the computer of `Authorization: Bearer lo_...` is in `everyplace_machines`, for the caller's own query. */
export async function machineWhere(keys: MachineKeys, authorization: string | null | undefined): Promise<SQL> {
  const token = bearerToken(authorization, /^Bearer\s+(lo_[A-Za-z0-9_-]+)$/)
  if (!token) throw new HTTPError({ status: 401, message: "Pair this computer first." })
  const { valid, key } = await keys.verifyApiKey({ body: { key: token } })
  const machineId = valid ? (key?.metadata as Partial<MachineKeyMetadata> | null)?.machineId : undefined
  if (machineId && key) return and(eq(everyplaceMachines.id, machineId), eq(everyplaceMachines.tokenHash, key.id))!
  // Remove once every `everyplace_machines.token_hash` holds an API key id: only a token minted by the release before
  // the api-key plugin, after its migration ran, still has a hex SHA-256 there. A migrated row holds its key id, so
  // a revoked or expired key never matches here.
  return eq(everyplaceMachines.tokenHash, await sha256(token))
}
