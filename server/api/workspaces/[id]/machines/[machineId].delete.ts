import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../utils/user"
import { removeMachine } from "../../../../utils/everyplace"
import { MachineParams } from "../../../../utils/everyplace-schemas"

/** Removes a computer. Its token stops working on its next poll; files it already wrote stay. */
export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id, machineId } = await getValidatedRouterParams(event, MachineParams)
  return removeMachine(db, user.id, id, machineId)
})
