import { and, eq, exists, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import type { InferOutput } from "valibot"
import type { InventoryBody, Inventory } from "../../shared/connection-inventory.ts"
import { isDirectConnection } from "../../shared/read-preference.ts"
import { connectionInventory as table, everyplaceItems, everyplaceWorkspaces as spaces } from "../databases/default/everyplace.ts"
import { batchQueries, type Db } from "./everyplace.ts"

export async function readInventory(db: Db, userId: string, workspaceId: string): Promise<Inventory> {
  const [row] = await db.select({ report: { version: table.version, apps: table.apps } }).from(spaces)
    .leftJoin(table, eq(table.workspaceId, spaces.id))
    .where(and(eq(spaces.id, workspaceId), eq(spaces.userId, userId)))
  if (!row) throw new HTTPError({ status: 404, message: "No profile with that id." })
  return row.report ?? { version: 0, apps: [] }
}

export async function saveInventory(db: Db, userId: string, workspaceId: string, input: InferOutput<typeof InventoryBody>) {
  const notFound = () => new HTTPError({ status: 404, message: "No profile with that id." })
  const conflict = () => new HTTPError({ status: 409, message: "Check the profile and refresh the account inventory." })
  const { apps, version } = input
  const data = { apps, version: version + 1 }
  const ownProfileQuery = () => db.select({ importProfile: spaces.importProfile }).from(spaces)
    .where(and(eq(spaces.id, workspaceId), eq(spaces.userId, userId)))

  if (!apps.some(app => app.connection)) {
    const [owned, saved] = await batchQueries(db, [
      ownProfileQuery,
      version === 0
        ? () => db.all<{ version: number }>(sql`
            INSERT OR IGNORE INTO ${table} (workspace_id, apps, version)
            SELECT ${workspaceId}, ${JSON.stringify(apps)}, ${data.version}
            FROM ${spaces}
            WHERE ${spaces.id} = ${workspaceId} AND ${spaces.userId} = ${userId} AND ${spaces.importProfile} = ${input.profile}
            RETURNING version
          `)
        : () => db.update(table).set(data).where(and(
            eq(table.workspaceId, workspaceId),
            eq(table.version, version),
            exists(db.select({ id: spaces.id }).from(spaces)
              .where(and(eq(spaces.id, workspaceId), eq(spaces.userId, userId), eq(spaces.importProfile, input.profile)))),
          )).returning({ version: table.version }),
    ] as const)
    if (!owned[0]) throw notFound()
    if (input.profile !== owned[0].importProfile || !saved[0]) throw conflict()
    return { version: saved[0].version }
  }

  const [owned, connections] = await batchQueries(db, [
    ownProfileQuery,
    () => db.select({ id: everyplaceItems.id, version: everyplaceItems.version, body: everyplaceItems.body }).from(everyplaceItems)
      .where(and(eq(everyplaceItems.workspaceId, workspaceId), eq(everyplaceItems.kind, "connection"))),
  ] as const)
  const workspace = owned[0]
  if (!workspace) throw notFound()
  if (input.profile !== workspace.importProfile) throw conflict()
  const items = new Map(connections.map(item => [item.id, item]))
  for (const { connection } of apps) {
    if (!connection) continue
    const item = items.get(connection.itemId)
    if (!item || !isDirectConnection(item.body)) throw conflict()
    if (connection.readVersion !== undefined && item.version !== connection.readVersion) throw conflict()
  }
  const [saved] = version === 0
    ? await db.insert(table).values({ workspaceId, ...data }).onConflictDoNothing().returning({ version: table.version })
    : await db.update(table).set(data).where(and(eq(table.workspaceId, workspaceId), eq(table.version, version))).returning({ version: table.version })
  if (!saved) throw conflict()
  return saved
}
