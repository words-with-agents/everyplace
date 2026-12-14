import { and, eq } from "drizzle-orm"
import { HTTPError } from "h3"
import type { InferOutput } from "valibot"
import type { InventoryBody, Inventory } from "../../shared/connection-inventory.ts"
import { isDirectConnection } from "../../shared/read-preference.ts"
import { connectionInventory as table, everyplaceItems, everyplaceWorkspaces as spaces } from "../databases/default/everyplace.ts"
import { ownWorkspace, type Db } from "./everyplace.ts"

export async function readInventory(db: Db, userId: string, workspaceId: string): Promise<Inventory> {
  const [row] = await db.select({ report: { version: table.version, apps: table.apps } }).from(spaces)
    .leftJoin(table, eq(table.workspaceId, spaces.id))
    .where(and(eq(spaces.id, workspaceId), eq(spaces.userId, userId)))
  if (!row) throw new HTTPError({ status: 404, message: "No workspace with that id." })
  return row.report ?? { version: 0, apps: [] }
}

export async function saveInventory(db: Db, userId: string, workspaceId: string, input: InferOutput<typeof InventoryBody>) {
  const workspace = await ownWorkspace(db, userId, workspaceId)
  const conflict = () => new HTTPError({ status: 409, message: "Check the workspace and refresh the account inventory." })
  if (input.profile !== workspace.importProfile) throw conflict()
  const { apps, version } = input
  if (apps.some(app => app.connection)) {
    const connections = await db.select({ id: everyplaceItems.id, version: everyplaceItems.version, body: everyplaceItems.body }).from(everyplaceItems)
      .where(and(eq(everyplaceItems.workspaceId, workspaceId), eq(everyplaceItems.kind, "connection")))
    const items = new Map(connections.map(item => [item.id, item]))
    for (const { connection } of apps) {
      if (!connection) continue
      const item = items.get(connection.itemId)
      if (!item || !isDirectConnection(item.body)) throw conflict()
      if (connection.readVersion !== undefined && item.version !== connection.readVersion) throw conflict()
    }
  }
  const data = { apps, version: version + 1 }
  const [saved] = version === 0
    ? await db.insert(table).values({ workspaceId, ...data }).onConflictDoNothing().returning({ version: table.version })
    : await db.update(table).set(data).where(and(eq(table.workspaceId, workspaceId), eq(table.version, version))).returning({ version: table.version })
  if (!saved) throw conflict()
  return saved
}
