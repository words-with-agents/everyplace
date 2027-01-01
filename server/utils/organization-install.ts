import { sql } from "drizzle-orm"
import { HTTPError } from "h3"
import type { OrganizationAction } from "../../shared/organizations.ts"
import { member, organization } from "../databases/default/auth.ts"
import { everyplaceItems as items, skillGrants as grants, skillReleases as releases } from "../databases/default/everyplace.ts"
import { type Db, batchQueries, newId } from "./everyplace.ts"

export async function installOrganizationSkill(db: Db, workspaceId: string, self: { id: string; orgId: string },
  input: Extract<OrganizationAction, { action: "install" }>) {
  const release = sql`${releases} AS r ON r.item_id = i.id AND r.version = ${input.version ?? sql`i.version`}`
  const original = sql`i.workspace_id = ${self.orgId} AND i.kind = 'skill' AND i.name = ${input.name}`
  // Personal shares key the recipient by email. A member can install once per workspace.
  const recipient = sql`${grants} AS g ON g.item_id = i.id AND g.email = ${workspaceId} AND g.member_id = ${self.id}`
  type Installed = { released: number | null; grantId: string | null; itemId: string | null; version: number | null }
  const grant = sql`
    INSERT INTO ${grants} (id, member_id, item_id, email, role)
    SELECT ${newId("gr_")}, ${self.id}, i.id, ${workspaceId}, 'propose'
    FROM ${items} AS i JOIN ${release} WHERE ${original}
    ON CONFLICT DO NOTHING`
  const copy = sql`
    INSERT INTO ${items} (id, workspace_id, kind, opt_in, source, grant_id, name, version, body, files, digest, updated_at)
    SELECT ${newId("it_")}, ${workspaceId}, 'skill', 1, ${"org:" + input.slug}, g.id, r.name, r.version, r.body, r.files, r.digest, ${Date.now()}
    FROM ${items} AS i JOIN ${release} JOIN ${recipient} WHERE ${original}
    ON CONFLICT (grant_id) DO NOTHING`
  const lookup = sql`
    SELECT r.version AS released, g.id AS grantId, installed.id AS itemId, installed.version AS version
    FROM ${items} AS i LEFT JOIN ${release} LEFT JOIN ${recipient} LEFT JOIN ${items} AS installed ON installed.grant_id = g.id
    WHERE ${original}`
  // D1 batches are atomic. Local SQLite needs a synchronous transaction for the same rollback on name conflicts.
  const [found] = "batch" in db && typeof db.batch === "function"
    ? (await batchQueries(db, [() => db.run(grant), () => db.run(copy), () => db.all<Installed>(lookup)] as const))[2]
    : await db.transaction<Installed[]>((tx) => {
        tx.run(grant)
        tx.run(copy)
        return tx.all<Installed>(lookup)
      })
  if (!found) throw new HTTPError({ status: 404, message: "Skill unavailable." })
  if (found.released === null) throw new HTTPError({ status: 404, message: "Skill or release unavailable." })
  if (!found.grantId) throw new HTTPError({ status: 404, message: "Membership unavailable." })
  if (!found.itemId || found.version !== found.released) throw new HTTPError({ status: 409, message: "Already installed. Use skills update or choose a version in Versions." })
  return { ok: true, itemId: found.itemId, version: found.released }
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
