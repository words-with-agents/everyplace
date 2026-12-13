import { useLogger } from "evlog/nitro/v3"
import { assertBodySize, defineHandler, HTTPError, readBody } from "h3"
import { safeParse } from "valibot"
import { db } from "vite-hub/database"
import { machineFromToken } from "../../utils/loadout"
import { UsageBody } from "../../utils/loadout-schemas"
import { saveUsage } from "../../utils/usage"

export default defineHandler(async (event) => {
  const machine = await machineFromToken(db, event.req.headers.get("authorization"))
  assertBodySize(event, 96 * 1024)
  const body = safeParse(UsageBody, await readBody(event))
  if (!body.success) throw new HTTPError({ status: 400, message: "Invalid usage summary." })
  useLogger(event).set({ usageRows: body.output.rows.length })
  return saveUsage(db, machine.id, body.output)
})
