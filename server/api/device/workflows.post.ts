import { useLogger } from "evlog/nitro/v3"
import { assertBodySize, defineHandler, HTTPError, readBody } from "h3"
import { safeParse } from "valibot"
import { db } from "vite-hub/database"
import { machineFromToken } from "../../utils/everyplace"
import { WorkflowBody } from "../../utils/everyplace-schemas"
import { saveWorkflows } from "../../utils/workflows"

export default defineHandler(async (event) => {
  const machine = await machineFromToken(db, event.req.headers.get("authorization"))
  if (machine.skillsOnly) throw new HTTPError({ status: 403, message: "This computer syncs skills only." })
  assertBodySize(event, 320 * 1024)
  const body = safeParse(WorkflowBody, await readBody(event))
  if (!body.success) throw new HTTPError({ status: 400, message: "Invalid workflow summary." })
  useLogger(event).set({ usageRows: body.output.workflows.rows.length })
  return saveWorkflows(db, machine.id, body.output)
})
