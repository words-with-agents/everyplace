import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../utils/user"
import { workspaceIndex } from "../../utils/organizations"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  return workspaceIndex(db, user.id, user.emailVerified ? user.email : null)
})
