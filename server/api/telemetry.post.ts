import { useLogger } from "evlog/nitro/v3"
import { assertBodySize, defineHandler, HTTPError, readBody } from "h3"
import * as v from "valibot"
import { requireRateLimit } from "vite-hub/rate-limit"
import { browserEvent } from "../../shared/telemetry"

export default defineHandler(async (event) => {
  await requireRateLimit(event, "browser-events", { limit: 60, window: "1m" })
  assertBodySize(event, 512)
  const parsed = v.safeParse(browserEvent, await readBody(event))
  if (!parsed.success) throw new HTTPError({ status: 400, message: "Invalid browser event." })
  useLogger(event).set({ browser: parsed.output })
  return new Response(null, { status: 204 })
})
