import { and, eq, exists } from "drizzle-orm"
import { HTTPError } from "h3"
import * as v from "valibot"
import { ProxyEndpoint } from "../../shared/teleproxy.ts"
import { everyplaceMachines as machines, everyplaceWorkspaces as spaces } from "../databases/default/everyplace.ts"
import { canUseTeleproxy } from "./access.ts"
import { ownWorkspace, ownWorkspaceQuery, withBatchGate, type Db } from "./everyplace.ts"
import { OWNER, withHistory, type Actor } from "./history.ts"
import { MachineParams } from "./everyplace-schemas.ts"

export const EndpointBody = v.strictObject({
  machineId: MachineParams.entries.machineId,
  endpoint: v.nullable(ProxyEndpoint),
})

function setup({ hostname, address }: ProxyEndpoint) {
  return {
    hostname, address,
    dns: { type: address.includes(":") ? "AAAA" : "A", name: hostname, content: address, proxied: false },
    providers: {
      Cloudflare: "https://dash.cloudflare.com/?to=/:account/:zone/dns/records",
      Vercel: "https://vercel.com/dashboard/domains",
    },
    gateway: `https://${hostname}`,
    caddyfile: `${hostname} {
  @client {
    path /v1/models /v1/responses /v1/messages /v1/messages/count_tokens /v1/chat/completions
    expression \`size({env.CLIPROXY_API_KEY}) >= 32 && ({http.request.header.Authorization} == "Bearer " + {env.CLIPROXY_API_KEY} || {http.request.header.X-Api-Key} == {env.CLIPROXY_API_KEY})\`
  }
  handle @client {
    reverse_proxy 127.0.0.1:8317
  }
  handle {
    respond 404
  }
}`,
  }
}

export async function proxyEndpoint(db: Db, userId: string, workspaceId: string, users: string, edit?: v.InferOutput<typeof EndpointBody>, by: Actor = OWNER) {
  if (!edit) {
    const [row] = await db.select({
      primaryMachineId: spaces.primaryMachineId,
      machineId: machines.id,
      endpoint: machines.proxyEndpoint,
    }).from(spaces)
      .leftJoin(machines, and(eq(machines.id, spaces.primaryMachineId), eq(machines.workspaceId, spaces.id)))
      .where(and(eq(spaces.id, workspaceId), eq(spaces.userId, userId)))
    if (!row) throw new HTTPError({ status: 404, message: "No profile with that id." })
    if (!canUseTeleproxy(userId, users)) throw new HTTPError({ status: 403, message: "Teleproxy is disabled." })
    if (!row.primaryMachineId) return { machineId: null, endpoint: null }
    if (!row.machineId) throw new HTTPError({ status: 409, message: "Check the primary server and try again." })
    return { machineId: row.machineId, endpoint: row.endpoint && setup(row.endpoint) }
  }
  if (!canUseTeleproxy(userId, users)) {
    await ownWorkspace(db, userId, workspaceId)
    throw new HTTPError({ status: 403, message: "Teleproxy is disabled." })
  }
  const machineId = edit.machineId
  const target = and(eq(machines.workspaceId, workspaceId), eq(machines.id, machineId),
    exists(db.select({ id: spaces.id }).from(spaces).where(and(eq(spaces.id, workspaceId), eq(spaces.userId, userId), eq(spaces.primaryMachineId, machineId)))))
  const fields = { machineId: machines.id, endpoint: machines.proxyEndpoint }
  const { allowed, result: [row] } = await withBatchGate(
    db,
    () => ownWorkspaceQuery(db, userId, workspaceId),
    d => withHistory(d, () => db.update(machines).set({ proxyEndpoint: edit.endpoint }).where(target).returning(fields),
      { workspaceId, type: "teleproxy.endpoint.changed", data: { hostname: edit.endpoint?.hostname ?? null }, machineId }, by),
  )
  if (!allowed) throw new HTTPError({ status: 404, message: "No profile with that id." })
  if (!row) throw new HTTPError({ status: 409, message: "Check the primary server and try again." })
  return { machineId: row.machineId, endpoint: row.endpoint && setup(row.endpoint) }
}
