import { useLogger } from "evlog/nitro/v3"
import { assertBodySize, defineHandler, HTTPError, readBody } from "h3"
import { safeParse } from "valibot"
import { db } from "vite-hub/database"
import { validateForDevice } from "../../utils/device-inline"
import { WorkflowBody } from "../../utils/everyplace-schemas"
import { machineWhere } from "../../utils/machine-keys"
import { saveWorkflowsFromToken } from "../../utils/workflows"

export default defineHandler(async (event) => {
  const machine = await machineWhere(event.req.headers.get("authorization"))
  const body = await validateForDevice(db, machine, async () => {
    assertBodySize(event, 320 * 1024)
    const parsed = safeParse(WorkflowBody, await readBody(event))
    if (!parsed.success) throw new HTTPError({ status: 400, message: "Invalid workflow summary." })
    return parsed.output
  }, { fullAccess: true })
  useLogger(event).set({ usageRows: body.workflows.rows.length })
  return saveWorkflowsFromToken(db, machine, body)
})
