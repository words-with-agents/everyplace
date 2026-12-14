import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../utils/user"
import { initializeWorkspaces } from "../../utils/everyplace"
import { organizationDirectory } from "../../utils/organizations"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const [workspaces, directory] = await Promise.all([
    initializeWorkspaces(db, user.id),
    organizationDirectory(db, user.id, user.emailVerified ? user.email : null),
  ])
  return { workspaces, ...directory }
})
