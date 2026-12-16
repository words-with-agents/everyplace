import { useLogger } from "evlog/nitro/v3"
import { defineHandler, getValidatedQuery, getValidatedRouterParams } from "h3"
import * as v from "valibot"
import { db } from "vite-hub/database"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { workspaceUsage } from "../../../utils/usage"
import { requireUser } from "../../../utils/user"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const { days } = await getValidatedQuery(event, v.strictObject({ days: v.optional(v.literal("7")) }))
  const usage = await workspaceUsage(db, user.id, id, undefined, days && 7)
  useLogger(event).set({ usageRows: usage.rows.length })
  return usage
})
