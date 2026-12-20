import { apiKey } from "@better-auth/api-key"
import { HTTPError } from "h3"
import { and, eq, sql, type SQL } from "drizzle-orm"
import { apikey } from "../databases/default/auth.ts"
import { everyplaceMachines } from "../databases/default/everyplace.ts"
import { bearerToken, sha256 } from "./tokens.ts"

/** Matches the `ep_` token of a CLI, agent or skill key, and the longer token the release before the plugin made. */
export const EP_TOKEN = /^Bearer (ep_[A-Za-z0-9-]+)$/i

/**
 * Every Everyplace token is a Better Auth API key. `vite-hub/rate-limit` limits the routes, so the plugin's own per-key
 * limit is off, and `deferUpdates` keeps its `lastRequest` write off the request path.
 *
 * - `default`: a computer, `lo_`, owned by the workspace owner, metadata `{ machineId, workspaceId }`.
 * - `cli`: `everyplace org` on a computer, owned by the user, metadata `{ workspaceId }`. It stands in for a session on
 *   the organization plugin's endpoints only, which the server calls itself, so it signs in nowhere else.
 * - `skill`: reads one skill (`itemId`) or manages a profile's skills (`itemId: null`), owned by the user, metadata
 *   `{ workspaceId, itemId }`.
 * - `agent`: reads the listed skills of an organization, owned by the organization, metadata `{ itemIds }`.
 */
export const apiKeys = () => {
  const common = { enableMetadata: true, rateLimit: { enabled: false }, deferUpdates: true }
  return apiKey([
    { ...common, configId: "default", defaultPrefix: "lo_" },
    {
      ...common, configId: "cli", defaultPrefix: "ep_", enableSessionForAPIKeys: true,
      customAPIKeyGetter: ctx => ctx.path?.startsWith("/organization/")
        ? bearerToken(ctx.headers?.get("authorization"), EP_TOKEN) ?? null : null,
    },
    { ...common, configId: "skill", defaultPrefix: "ep_" },
    { ...common, configId: "agent", defaultPrefix: "ep_", references: "organization", maximumNameLength: 80 },
  ])
}

export type KeyConfig = "default" | "cli" | "skill" | "agent"
export type MachineKeyMetadata = { machineId: string; workspaceId: string }

/** The part of `useAuth(event).api` that Everyplace tokens use. */
export interface MachineKeys {
  createApiKey(input: { body: {
    configId?: KeyConfig; userId: string; organizationId?: string; name?: string; prefix?: string; metadata: object
  } }): Promise<{ id: string; key: string }>
  verifyApiKey(input: { body: { key: string; configId?: KeyConfig } }): Promise<{
    valid: boolean; key: { id: string; configId: string; referenceId: string; metadata?: unknown } | null
  }>
}

/** The keys of one config that `referenceId` owns in `workspaceId`, for listing and revoking them. */
export const keysInWorkspace = (configId: KeyConfig, referenceId: string, workspaceId: string) => and(
  eq(apikey.configId, configId), eq(apikey.referenceId, referenceId),
  sql`json_extract(${apikey.metadata}, '$.workspaceId') = ${workspaceId}`,
)

/** Where the computer of `Authorization: Bearer lo_...` is in `loadout_machines`, for the caller's own query. */
export async function machineWhere(keys: MachineKeys, authorization: string | null | undefined): Promise<SQL> {
  const token = bearerToken(authorization, /^Bearer\s+(lo_[A-Za-z0-9_-]+)$/)
  if (!token) throw new HTTPError({ status: 401, message: "Pair this computer first." })
  const { valid, key } = await keys.verifyApiKey({ body: { key: token, configId: "default" } })
  const machineId = valid ? (key?.metadata as Partial<MachineKeyMetadata> | null)?.machineId : undefined
  if (machineId && key) return and(eq(everyplaceMachines.id, machineId), eq(everyplaceMachines.tokenHash, key.id))!
  // Remove once every `loadout_machines.token_hash` holds an API key id: only a token minted by the release before
  // the api-key plugin, after its migration ran, still has a hex SHA-256 there. A migrated row holds its key id, so
  // a revoked or expired key never matches here.
  return eq(everyplaceMachines.tokenHash, await sha256(token))
}
