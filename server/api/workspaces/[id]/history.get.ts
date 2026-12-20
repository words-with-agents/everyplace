import { defineHandler, getValidatedQuery, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { canUseTeleproxy } from "../../../utils/access"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { HistoryQuery, workspaceHistoryPage } from "../../../utils/history"
import { requireUser } from "../../../utils/user"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const filters = await getValidatedQuery(event, HistoryQuery)
  const operator = canUseTeleproxy(user.id, useServerEnv(event).everyplace.teleproxyUsers.unseal())
  return workspaceHistoryPage(db, user.id, id, filters, operator ? [] : ["teleproxy"])
})
