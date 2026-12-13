import { useLogger } from "evlog/nitro/v3"
import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { workspaceUsage } from "../../../utils/usage"
import { requireUser } from "../../../utils/user"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const usage = await workspaceUsage(db, user.id, id)
  useLogger(event).set({ usageRows: usage.rows.length })
  return usage
})
