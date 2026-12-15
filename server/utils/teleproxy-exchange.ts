import { and, eq, exists } from "drizzle-orm"
import { HTTPError } from "h3"
import { createRemoteJWKSet, importPKCS8, jwtVerify, SignJWT, type JWTVerifyGetKey } from "jose"
import { user } from "../databases/default/auth.ts"
import { everyplaceWorkspaces as spaces, teleproxyActions as grants } from "../databases/default/everyplace.ts"
import { canUseTeleproxy } from "./access.ts"
import type { Db } from "./everyplace.ts"
import { exchangeUrl } from "./teleproxy-actions.ts"

const issuer = "https://token.actions.githubusercontent.com"
const githubKeys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks`))
const denied = () => new HTTPError({ status: 403, message: "No matching Teleproxy grant." })

let cachedSigningKey: { raw: string; key: Promise<Awaited<ReturnType<typeof importPKCS8>>> } | undefined
function signingKey(raw: string) {
  if (cachedSigningKey?.raw !== raw) {
    const promise = importPKCS8(atob(raw), "EdDSA").catch(error => {
      if (cachedSigningKey?.key === promise) cachedSigningKey = undefined
      throw error
    })
    cachedSigningKey = { raw, key: promise }
  }
  return cachedSigningKey.key
}

export async function exchangeActionsToken(db: Db, id: string, authorization: string | null, users: string,
  member: (person: { email: string; emailVerified: boolean }) => boolean, key: string, keys: JWTVerifyGetKey = githubKeys) {
  if (!key) throw new HTTPError({ status: 503, message: "Actions signing is disabled." })
  const jwt = authorization?.match(/^Bearer (\S+)$/i)?.[1]
  if (!jwt) throw denied()
  const audience = exchangeUrl(id)
  const { payload } = await jwtVerify(jwt, keys, {
    algorithms: ["RS256"], issuer, audience, requiredClaims: ["exp", "iat"], maxTokenAge: "5m", clockTolerance: 30,
  }).catch(() => { throw denied() })
  const { repository_id: repositoryId, run_id: runId } = payload
  if (payload.aud !== audience || payload.event_name !== "workflow_dispatch"
    || typeof repositoryId !== "string" || typeof runId !== "string" || !/^\d+$/.test(runId)) throw denied()

  const target = and(eq(grants.workspaceId, id), eq(grants.repositoryId, repositoryId))
  const [row] = await db.select({ grant: grants, owner: { id: user.id, email: user.email, emailVerified: user.emailVerified } })
    .from(grants).innerJoin(spaces, eq(spaces.id, grants.workspaceId))
    .innerJoin(user, eq(user.id, spaces.userId)).where(target)
  if (!row || !member(row.owner) || !canUseTeleproxy(row.owner.id, users)) throw denied()
  const { machineId, repository, ownerId, branch, workflow } = row.grant
  const ref = `refs/heads/${branch}`
  if (payload.repository !== repository || payload.repository_owner_id !== ownerId || payload.ref !== ref
    || payload.workflow_ref !== `${repository}/.github/workflows/${workflow}@${ref}`) throw denied()

  const privateKey = await signingKey(key)
  const token = await new SignJWT({ repositoryId, runId }).setProtectedHeader({ alg: "EdDSA", typ: "teleproxy+jwt" })
    .setIssuer("everyplace-actions").setAudience(machineId).setIssuedAt().setExpirationTime("2h").sign(privateKey)
  const [updated] = await db.update(grants).set({ lastRunId: runId, lastUsedAt: Date.now() }).where(and(
    target, eq(grants.machineId, machineId), eq(grants.repository, repository), eq(grants.ownerId, ownerId),
    eq(grants.branch, branch), eq(grants.workflow, workflow),
    exists(db.select({ id: spaces.id }).from(spaces).where(and(eq(spaces.id, id), eq(spaces.primaryMachineId, machineId)))),
  )).returning({ id: grants.repositoryId })
  if (!updated) throw denied()
  return { token }
}
