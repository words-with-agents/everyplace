import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../utils/user"
import { requestDoctor } from "../../../utils/everyplace"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  return requestDoctor(db, user.id, id)
})
