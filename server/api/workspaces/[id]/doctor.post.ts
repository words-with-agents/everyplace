import { defineHandler, getValidatedQuery, getValidatedRouterParams } from "h3"
import * as v from "valibot"
import { db } from "vite-hub/database"
import { requireUser } from "../../../utils/user"
import { requestDoctor } from "../../../utils/everyplace"
import { MachineParams, WorkspaceParams } from "../../../utils/everyplace-schemas"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const { machineId } = await getValidatedQuery(event, v.strictObject({ machineId: v.optional(MachineParams.entries.machineId) }))
  return requestDoctor(db, user.id, id, machineId)
})
