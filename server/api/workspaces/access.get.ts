import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../utils/user"
import { listAgentAccess } from "../../utils/agent-library"

/** Each workspace with its agent access, for the OAuth consent page. */
export default defineHandler(async (event) => {
  const user = await requireUser(event)
  return { workspaces: await listAgentAccess(db, user.id) }
})
