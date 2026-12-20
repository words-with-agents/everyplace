import { useAuth } from "vite-hub/auth/server"
import { assertBodySize, defineHandler, readValidatedBody } from "h3"
import { db } from "vite-hub/database"
import { saveActivity } from "../../utils/computer-activity"
import { machineFromToken } from "../../utils/everyplace"
import { ActivityBody } from "../../utils/everyplace-schemas"

export default defineHandler(async (event) => {
  const machine = await machineFromToken(db, useAuth(event).api, event.req.headers.get("authorization"))
  assertBodySize(event, 512 * 1024)
  return saveActivity(db, machine.id, await readValidatedBody(event, ActivityBody))
})
