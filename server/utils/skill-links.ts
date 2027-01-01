import { createHmac } from "node:crypto"
import { and, eq } from "drizzle-orm"
import { HTTPError } from "h3"
import { skillLinks, skillReleases } from "../databases/default/everyplace.ts"
import type { Db } from "./everyplace.ts"
import { bearerToken, timingEqual } from "./tokens.ts"

// Owners can copy the link again without storing a usable bearer token in D1.
export function skillLinkToken(id: string, secret: string) {
  const proof = createHmac("sha256", secret).update("skill-link:" + id).digest("base64url")
  return id + "." + proof
}

export async function linkedSkill(db: Db, authorization: string | null, secret: string) {
  const token = bearerToken(authorization, /^Bearer ([a-f0-9-]{36}\.[\w-]{43})$/i)
  const missing = new HTTPError({ status: 404, message: "Skill link unavailable." })
  if (!token) throw missing
  const id = token.slice(0, 36)
  if (!timingEqual(token, skillLinkToken(id, secret))) throw missing
  const [release] = await db.select({
    name: skillReleases.name, version: skillReleases.version, body: skillReleases.body, files: skillReleases.files,
  }).from(skillLinks).innerJoin(skillReleases, and(
    eq(skillReleases.itemId, skillLinks.itemId), eq(skillReleases.version, skillLinks.version),
  )).where(eq(skillLinks.id, id))
  if (!release) throw missing
  return release
}
