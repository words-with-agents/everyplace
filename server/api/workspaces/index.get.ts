import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../utils/user"
import { listWorkspaces } from "../../utils/everyplace"

/** The signed-in user's workspaces. Personal and Work are made on the first visit. */
export default defineHandler(async (event) => {
  const user = await requireUser(event)
  return { workspaces: await listWorkspaces(db, user.id, true) }
})
