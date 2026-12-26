import { assertBodySize, defineHandler, HTTPError, readBody } from "h3"
import { safeParse } from "valibot"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { teleproxyPrimary } from "../../utils/everyplace"
import { deviceQuota, DeviceQuotaBody } from "../../utils/teleproxy"

export default defineHandler(async (event) => {
  const { machineId, workspaceId, skillsOnly, claudeFallback } = await teleproxyPrimary(db, event.req.headers.get("authorization"), useServerEnv(event).everyplace.teleproxyUsers.unseal())
  assertBodySize(event, 192 * 1024)
  const body = safeParse(DeviceQuotaBody, await readBody(event))
  if (!body.success) throw new HTTPError({ status: 400, message: "Invalid Teleproxy report." })
  const result = await deviceQuota(db, machineId, body.output, workspaceId)
  return body.output.action === "report" ? { ...result, claudeFallback: (!skillsOnly && claudeFallback) || null } : result
})
