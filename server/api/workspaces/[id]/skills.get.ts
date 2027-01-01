import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { skillUpdates } from "../../../utils/skill-library"
import { requireUser } from "../../../utils/user"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  return skillUpdates(db, user.id, id, { email: user.email, emailVerified: user.emailVerified })
})
