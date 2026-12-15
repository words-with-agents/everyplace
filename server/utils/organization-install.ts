import { and, eq, lt } from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import { HTTPError } from "h3"
import type { OrganizationAction } from "../../shared/organizations.ts"
import { member, organization } from "../databases/default/auth.ts"
import { everyplaceItems as items, skillGrants as grants, skillReleases as releases } from "../databases/default/everyplace.ts"
import { type Db, batchQueries, newId } from "./everyplace.ts"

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
  const source = alias(items, "source")
  const rows = await db.select({ itemId: items.id, current: items.version, slug: organization.slug,
    name: source.name, version: source.version, body: source.body, files: source.files, digest: source.digest }).from(items)
    .innerJoin(grants, eq(grants.id, items.grantId)).innerJoin(member, eq(member.id, grants.memberId))
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .innerJoin(source, and(eq(source.id, grants.itemId), eq(source.workspaceId, organization.id)))
    .where(and(eq(member.userId, userId), eq(items.workspaceId, workspaceId), eq(items.following, false), lt(items.version, source.version),
      input.slug ? eq(organization.slug, input.slug) : undefined, input.name ? eq(source.name, input.name) : undefined))
  if (!rows.length) return { updated: [] }
  const now = Date.now()
  const results = await batchQueries(db, rows.map(({ itemId, current, name, version, body, files, digest }) => () =>
    db.update(items).set({ name, version, body, files, digest, updatedAt: now })
      .where(and(eq(items.id, itemId), eq(items.version, current), eq(items.following, false)))
      .returning({ id: items.id }),
  ))
  const updated = rows.flatMap(({ itemId, slug, name, version }, index) =>
    results[index]?.length ? [{ itemId, slug, name, version }] : [])
  return { updated }
}
