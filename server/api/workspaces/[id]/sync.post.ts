import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireRateLimit } from "vite-hub/rate-limit"
import { requireUser } from "../../../utils/user"
import { requestSync } from "../../../utils/everyplace"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  await requireRateLimit(event, "sync-computers", { limit: 10, window: "1m", key: user.id })
  return requestSync(db, user.id, id)
})
