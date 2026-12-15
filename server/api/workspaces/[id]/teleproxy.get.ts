import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { readTeleproxyWithReader } from "../../../utils/teleproxy"
import { requireUser } from "../../../utils/user"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  event.res.headers.set("cache-control", "no-store")
  return readTeleproxyWithReader(db, user.id, id, useServerEnv(event).everyplace.teleproxyUsers.unseal())
})
