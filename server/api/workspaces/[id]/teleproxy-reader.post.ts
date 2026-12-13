import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { manageReader, ReaderAction } from "../../../utils/teleproxy-reader"
import { requireUser } from "../../../utils/user"

export default defineValidatedHandler({
  validate: { body: ReaderAction },
  async handler(event) {
    event.res.headers.set("cache-control", "no-store")
    const user = await requireUser(event)
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    const { action } = await event.req.json()
    return manageReader(db, user.id, id, useServerEnv(event).everyplace.teleproxyUsers.unseal(), action)
  },
})
