import { assertBodySize, defineHandler, readValidatedBody } from "h3"
import { db } from "vite-hub/database"
import { saveActionsFromToken } from "../../utils/actions"
import { validateForDevice } from "../../utils/device-inline"
import { ActionsBody } from "../../utils/everyplace-schemas"
import { machineWhere } from "../../utils/machine-keys"

export default defineHandler(async (event) => {
  const machine = await machineWhere(event.req.headers.get("authorization"))
  const body = await validateForDevice(db, machine, () => {
    assertBodySize(event, 64 * 1024)
    return readValidatedBody(event, ActionsBody)
  })
  return saveActionsFromToken(db, machine, body)
})
