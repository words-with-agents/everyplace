import { defineHandler, getValidatedQuery, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { canUseTeleproxy } from "../../../utils/access"
import { ownWorkspace } from "../../../utils/everyplace"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { historyPage, HistoryQuery } from "../../../utils/history"
import { requireUser } from "../../../utils/user"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const filters = await getValidatedQuery(event, HistoryQuery)
  await ownWorkspace(db, user.id, id)
  const operator = canUseTeleproxy(user.id, useServerEnv(event).everyplace.teleproxyUsers.unseal())
  return historyPage(db, id, filters, operator ? [] : ["teleproxy"])
})
