import { and, eq, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import type { OrganizationAction } from "../../shared/organizations.ts"
import { member, organization } from "../databases/default/auth.ts"
import { everyplaceItems as items, skillGrants as grants, skillReleases as releases } from "../databases/default/everyplace.ts"
import { type Db, newId } from "./everyplace.ts"

export async function installOrganizationSkill(db: Db, workspaceId: string, self: { id: string; orgId: string },
  input: Extract<OrganizationAction, { action: "install" }>) {
  const [original] = await db.select({
    id: items.id,
    release: {
      name: releases.name, version: releases.version, body: releases.body,
      files: releases.files, digest: releases.digest,
    },
  }).from(items)
    .leftJoin(releases, and(
      eq(releases.itemId, items.id),
      eq(releases.version, input.version !== undefined ? input.version : items.version),
    ))
    .where(and(eq(items.workspaceId, self.orgId), eq(items.kind, "skill"), eq(items.name, input.name)))
  if (!original) throw new HTTPError({ status: 404, message: "Skill unavailable." })
  if (!original.release) throw new HTTPError({ status: 404, message: "Skill or release unavailable." })
  const { name, version, body, files, digest } = original.release
  // Personal shares key the recipient by email. A member can install once per workspace.
  const recipient = and(eq(grants.itemId, original.id), eq(grants.email, workspaceId), eq(grants.memberId, self.id))
  const [insertedGrant] = await db.insert(grants)
    .values({ id: newId("gr_"), memberId: self.id, itemId: original.id, email: workspaceId, role: "propose" })
    .onConflictDoNothing()
    .returning({ id: grants.id })
  const grant = insertedGrant ?? (await db.select({ id: grants.id }).from(grants).where(recipient))[0]
  if (!grant) throw new HTTPError({ status: 404, message: "Membership unavailable." })
  const [insertedItem] = await db.insert(items).values({
    id: newId("it_"), workspaceId, kind: "skill", optIn: true, source: "org:" + input.slug,
    grantId: grant.id, name, version, body, files, digest, updatedAt: Date.now(),
  }).onConflictDoNothing({ target: items.grantId }).returning({ itemId: items.id, version: items.version })
  const installed = insertedItem ?? (await db.select({ itemId: items.id, version: items.version }).from(items).where(eq(items.grantId, grant.id)))[0]
  if (installed?.version !== version) throw new HTTPError({ status: 409, message: "Already installed. Use skills update or choose a version in Versions." })
  return { ok: true, ...installed }
}

export async function updateOrganizationSkills(db: Db, userId: string, workspaceId: string,
  input: Extract<OrganizationAction, { action: "update" }>) {
  // SQLite RETURNING can only reference the target, so look up the slug by the updated item's grant.
  const updated = await db.all<{ itemId: string; slug: string; name: string; version: number }>(sql`
    UPDATE ${items} AS dest
    SET (name, version, body, files, digest, updated_at) =
        (source.name, source.version, source.body, source.files, source.digest, ${Date.now()})
    FROM ${grants} AS g
    JOIN ${member} AS m ON m.id = g.member_id
    JOIN ${organization} AS org ON org.id = m.organization_id
    JOIN ${items} AS source ON source.id = g.item_id AND source.workspace_id = org.id
    WHERE dest.grant_id = g.id AND m.user_id = ${userId} AND dest.workspace_id = ${workspaceId}
      AND dest.following = 0 AND dest.version < source.version
      ${input.slug ? sql`AND org.slug = ${input.slug}` : sql``}
      ${input.name ? sql`AND source.name = ${input.name}` : sql``}
    RETURNING id AS itemId, (
      SELECT org.slug FROM ${grants} AS g
      JOIN ${member} AS m ON m.id = g.member_id
      JOIN ${organization} AS org ON org.id = m.organization_id
      WHERE g.id = items.grant_id
    ) AS slug, name, version`)
  updated.sort((a, b) => a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0)
  return { updated }
}
