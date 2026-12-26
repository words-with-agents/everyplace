import { useLogger } from "evlog/nitro/v3"
import { assertBodySize, defineHandler, HTTPError, readBody } from "h3"
import { safeParse } from "valibot"
import { db } from "vite-hub/database"
import { validateForDevice } from "../../utils/device-inline"
import { LimitationBody } from "../../utils/everyplace-schemas"
import { saveLimitationsFromToken } from "../../utils/limitations"
import { machineWhere } from "../../utils/machine-keys"

export default defineHandler(async (event) => {
  const machine = await machineWhere(event.req.headers.get("authorization"))
  const body = await validateForDevice(db, machine, async () => {
    assertBodySize(event, 160 * 1024)
    const parsed = safeParse(LimitationBody, await readBody(event))
    if (!parsed.success) throw new HTTPError({ status: 400, message: "Invalid limitation summary." })
    return parsed.output
  }, { fullAccess: true })
  useLogger(event).set({ usageRows: body.limitations.rows.length })
  return saveLimitationsFromToken(db, machine, body)
})
