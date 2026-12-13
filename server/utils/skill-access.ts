import { eq } from "drizzle-orm"
import { HTTPError, getRouterParam, type H3Event } from "h3"
import { useServerEnv } from "vite-hub/env"
import { user } from "../databases/default/auth.ts"
import { everyplaceWorkspaces, skillTokens } from "../databases/default/everyplace.ts"
import { type Db, sha256 } from "./everyplace.ts"
import { isMember } from "./access.ts"
import { skillLibrary } from "./skill-library.ts"

const unauthorized = () => new HTTPError({ status: 401, message: "Use a valid skill token for this workspace or skill." })

export async function skillToken(db: Db, authorization: string | null) {
  const match = authorization?.match(/^Bearer (ep_[a-f0-9-]+)$/i)
  if (!match) throw unauthorized()
  const [token] = await db.select({
    workspaceId: skillTokens.workspaceId, itemId: skillTokens.itemId, userId: user.id,
    email: user.email, emailVerified: user.emailVerified,
  }).from(skillTokens)
    .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, skillTokens.workspaceId))
    .innerJoin(user, eq(user.id, everyplaceWorkspaces.userId))
    .where(eq(skillTokens.tokenHash, await sha256(match[1]!)))
  if (!token) throw unauthorized()
  return token
}

export async function authorizedSkillToken(db: Db, event: H3Event) {
  const token = await skillToken(db, event.req.headers.get("authorization"))
  if (!isMember(token, useServerEnv(event))) throw unauthorized()
  return token
}

export async function readRelease(db: Db, token: Awaited<ReturnType<typeof skillToken>>, itemId: string, version: number) {
  if (!itemId || token.itemId !== itemId || !Number.isSafeInteger(version) || version < 1) throw unauthorized()
  const library = await skillLibrary(db, token.userId, token.workspaceId)
  const { original } = await library.resolve(itemId)
  const release = await library.releaseAt(original.id, version)
  return { ...release, itemId }
}

export async function requestedRelease(db: Db, event: H3Event) {
  const token = await authorizedSkillToken(db, event)
  return readRelease(db, token, getRouterParam(event, "itemId") ?? "", Number(getRouterParam(event, "version")))
}
