import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../utils/user"
import { createPairing } from "../../../utils/loadout"
import { WorkspaceParams } from "../../../utils/loadout-schemas"

/** A one-use code, valid 10 minutes, that `everyplace pair` trades for a computer token. */
export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  return createPairing(db, user.id, id)
})
