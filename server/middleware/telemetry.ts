import { useLogger } from "evlog/nitro/v3"
import { defineHandler, getCookie } from "h3"
import { isTelemetryPath } from "../utils/telemetry.ts"

const VISIT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export default defineHandler((event) => {
  if (!isTelemetryPath(event.url.pathname)) return
  const log = useLogger(event)
  if (event.req.headers.has("cookie")) {
    const visit = getCookie(event, "everyplace-visit")
    if (visit && VISIT_ID.test(visit)) log.set({ visit })
  }
  const id = log.getContext().requestId
  if (typeof id === "string") event.res.headers.set("x-request-id", id)
})
