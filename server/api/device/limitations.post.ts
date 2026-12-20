import { useAuth } from "vite-hub/auth/server"
import { useLogger } from "evlog/nitro/v3"
import { assertBodySize, defineHandler, HTTPError, readBody } from "h3"
import { safeParse } from "valibot"
import { db } from "vite-hub/database"
import { machineFromToken } from "../../utils/everyplace"
import { LimitationBody } from "../../utils/everyplace-schemas"
import { saveLimitations } from "../../utils/limitations"

export default defineHandler(async (event) => {
  const machine = await machineFromToken(db, useAuth(event).api, event.req.headers.get("authorization"))
  if (machine.skillsOnly) throw new HTTPError({ status: 403, message: "This computer syncs skills only." })
  assertBodySize(event, 160 * 1024)
  const body = safeParse(LimitationBody, await readBody(event))
  if (!body.success) throw new HTTPError({ status: 400, message: "Invalid limitation summary." })
  useLogger(event).set({ usageRows: body.output.limitations.rows.length })
  return saveLimitations(db, machine.id, body.output)
})
