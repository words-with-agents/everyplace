import { useLogger } from "evlog/nitro/v3"
import { assertBodySize, defineHandler, HTTPError, readBody } from "h3"
import { safeParse } from "valibot"
import { db } from "vite-hub/database"
import { validateForDevice } from "../../utils/device-inline"
import { UsageBody } from "../../utils/everyplace-schemas"
import { machineWhere } from "../../utils/machine-keys"
import { saveUsageFromToken } from "../../utils/usage"

export default defineHandler(async (event) => {
  const machine = await machineWhere(event.req.headers.get("authorization"))
  const body = await validateForDevice(db, machine, async () => {
    assertBodySize(event, 96 * 1024)
    const parsed = safeParse(UsageBody, await readBody(event))
    if (!parsed.success) throw new HTTPError({ status: 400, message: "Invalid usage summary." })
    return parsed.output
  })
  useLogger(event).set({ usageRows: body.rows.length })
  return saveUsageFromToken(db, machine, body)
})
