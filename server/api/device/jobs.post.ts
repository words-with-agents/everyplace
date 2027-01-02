import { assertBodySize, defineHandler, readValidatedBody } from "h3"
import { db } from "vite-hub/database"
import { validateForDevice } from "../../utils/device-inline"
import { JobsBody } from "../../utils/everyplace-schemas"
import { saveJobsFromToken } from "../../utils/jobs"
import { machineWhere } from "../../utils/machine-keys"

export default defineHandler(async (event) => {
  const machine = await machineWhere(event.req.headers.get("authorization"))
  const body = await validateForDevice(db, machine, () => {
    assertBodySize(event, 64 * 1024)
    return readValidatedBody(event, JobsBody)
  })
  return saveJobsFromToken(db, machine, body)
})
