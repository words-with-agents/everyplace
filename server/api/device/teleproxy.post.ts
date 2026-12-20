import { useAuth } from "vite-hub/auth/server"
import { assertBodySize, defineHandler, HTTPError, readBody } from "h3"
import { safeParse } from "valibot"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { teleproxyServer } from "../../utils/everyplace"
import { deviceQuota, DeviceQuotaBody } from "../../utils/teleproxy"

export default defineHandler(async (event) => {
  const { machineId, claudeFallback } = await teleproxyServer(db, useAuth(event).api, event.req.headers.get("authorization"), useServerEnv(event).everyplace.teleproxyUsers.unseal())
  assertBodySize(event, 192 * 1024)
  const body = safeParse(DeviceQuotaBody, await readBody(event))
  if (!body.success) throw new HTTPError({ status: 400, message: "Invalid Teleproxy report." })
  const result = await deviceQuota(db, machineId, body.output)
  return body.output.action === "report" ? { ...result, claudeFallback: claudeFallback ?? null } : result
})
