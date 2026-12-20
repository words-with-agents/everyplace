import { and, eq } from "drizzle-orm"
import { HTTPError } from "h3"
import * as v from "valibot"
import { HOSTED_ORIGIN } from "../../shared/origin.ts"
import { everyplaceWorkspaces, teleproxyActions as grants } from "../databases/default/everyplace.ts"
import { canUseTeleproxy } from "./access.ts"
import { batchQueries, ownWorkspace, ownWorkspaceQuery, type Db } from "./everyplace.ts"
import { OWNER, withHistory, type Actor } from "./history.ts"
import { MachineParams, WorkspaceParams } from "./everyplace-schemas.ts"

const githubId = v.pipe(v.string(), v.regex(/^[1-9]\d{0,19}$/))
export const ActionsQuery = v.strictObject({ ...WorkspaceParams.entries, repositoryId: v.optional(githubId) })
export const ActionsRevoke = v.strictObject({ ...MachineParams.entries, repositoryId: githubId })
export const ActionsGrant = v.strictObject({
  ...ActionsRevoke.entries,
  repository: v.pipe(v.string(), v.regex(/^[a-zA-Z\d][a-zA-Z\d-]{0,38}\/[a-zA-Z\d_.-]{1,100}$/)),
  ownerId: githubId,
  workflow: v.optional(v.pipe(v.string(), v.regex(/^[\w.-]{1,100}\.ya?ml$/)), "pullfrog.yml"),
  branch: v.optional(v.pipe(v.string(), v.regex(/^[\w.-][\w./-]{0,199}$/)), "main"),
})

export function exchangeUrl(id: string) {
  const origin = new URL(process.env.VITEHUB_PUBLIC_URL || HOSTED_ORIGIN)
  if (origin.protocol !== "https:") throw new HTTPError({ status: 409, message: "Configure an HTTPS public origin." })
  return `${origin.origin}/api/teleproxy/v1/actions-token/${id}`
}

function setupStep(url: string) {
  return `- name: Connect to Teleproxy
  id: teleproxy
  shell: bash
  run: |
    set -euo pipefail
    jwt=$(curl -fsSG -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" --data-urlencode 'audience=${url}' "$ACTIONS_ID_TOKEN_REQUEST_URL" | jq -er .value)
    token=$(curl -fsS -X POST -H "Authorization: Bearer $jwt" '${url}' | jq -er .token)
    echo "::add-mask::$token"
    echo "token=$token" >> "$GITHUB_OUTPUT"`
}

export async function actionsAccess(db: Db, userId: string, users: string, input: v.InferOutput<typeof ActionsQuery>, signingEnabled: boolean) {
  const [owned, rows] = await batchQueries(db, [
    () => db.select({ primaryMachineId: everyplaceWorkspaces.primaryMachineId }).from(everyplaceWorkspaces)
      .where(and(eq(everyplaceWorkspaces.id, input.id), eq(everyplaceWorkspaces.userId, userId))),
    () => db.select().from(grants).where(and(eq(grants.workspaceId, input.id),
      input.repositoryId ? eq(grants.repositoryId, input.repositoryId) : undefined)),
  ] as const)
  const workspace = owned[0]
  if (!workspace) throw new HTTPError({ status: 404, message: "No profile with that id." })
  if (!canUseTeleproxy(userId, users)) throw new HTTPError({ status: 403, message: "Teleproxy is disabled." })
  const { primaryMachineId } = workspace
  const url = exchangeUrl(input.id)
  return {
    primaryMachineId, signingEnabled, exchangeUrl: url, audience: url, step: setupStep(url),
    grants: rows.map(row => ({ ...row, active: signingEnabled && row.machineId === primaryMachineId })),
  }
}

export async function changeActionsAccess(db: Db, userId: string, users: string,
  input: v.InferOutput<typeof ActionsGrant> | v.InferOutput<typeof ActionsRevoke>, by: Actor = OWNER) {
  const { id, machineId, repositoryId } = input
  if (!("repository" in input)) {
    const match = and(eq(grants.workspaceId, id), eq(grants.machineId, machineId), eq(grants.repositoryId, repositoryId))
    const [owned, found] = await batchQueries(db, [
      () => ownWorkspaceQuery(db, userId, id),
      () => db.select({ repository: grants.repository }).from(grants).where(match),
    ] as const)
    if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
    if (!canUseTeleproxy(userId, users)) throw new HTTPError({ status: 403, message: "Teleproxy is disabled." })
    const grant = found[0]
    const removed = await withHistory(db, () => db.delete(grants).where(match).returning({ repositoryId: grants.repositoryId }),
      grant ? { workspaceId: id, type: "access.actions.changed", data: { granted: false }, subject: `repository:${repositoryId}`, label: grant.repository, machineId } : null, by)
    return { revoked: removed.length > 0, repositoryId }
  }
  const { primaryMachineId } = await ownWorkspace(db, userId, id)
  if (!canUseTeleproxy(userId, users)) throw new HTTPError({ status: 403, message: "Teleproxy is disabled." })
  if (machineId !== primaryMachineId) throw new HTTPError({ status: 409, message: "Check the primary server." })
  const { repository, ownerId, branch, workflow } = input
  const [grant] = await withHistory(db, () => db.insert(grants).values({ workspaceId: id, machineId, repositoryId, repository, ownerId, branch, workflow })
    .onConflictDoNothing().returning(),
  { workspaceId: id, type: "access.actions.changed", data: { granted: true }, subject: `repository:${repositoryId}`, label: repository, machineId }, by)
  if (!grant) throw new HTTPError({ status: 409, message: "Review and revoke the existing grant before replacing it." })
  return grant
}
