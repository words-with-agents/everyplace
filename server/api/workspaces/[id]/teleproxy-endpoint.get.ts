import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { proxyEndpoint } from "../../../utils/teleproxy-endpoint"
import { requireUser } from "../../../utils/user"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  return proxyEndpoint(db, user.id, id, useServerEnv(event).everyplace.teleproxyUsers.unseal())
})
