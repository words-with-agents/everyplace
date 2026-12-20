import { useAuth } from "vite-hub/auth/server"
import { assertBodySize, defineHandler, readValidatedBody } from "h3"
import { db } from "vite-hub/database"
import { saveJobs } from "../../utils/jobs"
import { machineFromToken } from "../../utils/everyplace"
import { JobsBody } from "../../utils/everyplace-schemas"

export default defineHandler(async (event) => {
  const machine = await machineFromToken(db, useAuth(event).api, event.req.headers.get("authorization"))
  assertBodySize(event, 64 * 1024)
  return saveJobs(db, machine.id, await readValidatedBody(event, JobsBody))
})
