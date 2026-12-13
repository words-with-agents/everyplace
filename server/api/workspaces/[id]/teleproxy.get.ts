import { eq } from "drizzle-orm"
import { teleproxyReaders } from "../../../databases/default/everyplace"
import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { readTeleproxy } from "../../../utils/teleproxy"
import { requireUser } from "../../../utils/user"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  event.res.headers.set("cache-control", "no-store")
  const report = await readTeleproxy(db, user.id, id, useServerEnv(event).everyplace.teleproxyUsers.unseal())
  const [reader] = await db.select({ id: teleproxyReaders.workspaceId }).from(teleproxyReaders).where(eq(teleproxyReaders.workspaceId, id))
  return { report, hasReader: Boolean(reader) }
})
