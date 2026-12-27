import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../utils/user"
import { workspaceIndex, workspaceIndexWithWorkspace } from "../../utils/organizations"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const verifiedEmail = user.emailVerified ? user.email : null
  const query = event.url.searchParams
  if (query.get("include") === "workspace") {
    return workspaceIndexWithWorkspace(db, user.id, verifiedEmail, query.get("workspace"))
  }
  return workspaceIndex(db, user.id, verifiedEmail)
})
