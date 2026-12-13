import { useLogger } from "evlog/nitro/v3"
import { defineHandler, getCookie } from "h3"

export default defineHandler((event) => {
  const visit = getCookie(event, "everyplace-visit")
  const log = useLogger(event)
  if (visit && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit)) {
    log.set({ visit })
  }
  const id = log.getContext().requestId
  if (typeof id === "string") event.res.headers.set("x-request-id", id)
})
