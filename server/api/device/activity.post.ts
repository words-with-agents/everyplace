import { assertBodySize, defineHandler, readValidatedBody } from "h3"
import { db } from "vite-hub/database"
import { saveActivity } from "../../utils/computer-activity"
import { machineFromToken } from "../../utils/loadout"
import { ActivityBody } from "../../utils/loadout-schemas"

export default defineHandler(async (event) => {
  const machine = await machineFromToken(db, event.req.headers.get("authorization"))
  assertBodySize(event, 512 * 1024)
  return saveActivity(db, machine.id, await readValidatedBody(event, ActivityBody))
})
