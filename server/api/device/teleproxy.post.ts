import { assertBodySize, defineHandler, readBody } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { teleproxyPrimary } from "../../utils/everyplace"
import { machineWhere } from "../../utils/machine-keys"
import { deviceQuotaFromToken } from "../../utils/teleproxy"

export default defineHandler(async (event) => {
  const users = useServerEnv(event).everyplace.teleproxyUsers.unseal()
  const machine = await machineWhere(event.req.headers.get("authorization"))
  let rawBody: unknown
  try {
    assertBodySize(event, 192 * 1024)
    rawBody = await readBody(event)
  } catch (error) {
    await teleproxyPrimary(db, machine, users)
    throw error
  }
  return deviceQuotaFromToken(db, machine, users, rawBody)
})
