import { defineHandler } from "h3"
import { useAuth } from "vite-hub/auth/server"
import { db } from "vite-hub/database"
import { requestedRelease, requestedReleaseMcp } from "../../../../../utils/skill-access"
import { peekReleaseMcpPlan, releaseMcp, releaseMcpFromData } from "../../../../../utils/skill-catalog"

export default defineHandler(async (event) => {
  const auth = useAuth(event).api
  const plan = await peekReleaseMcpPlan(event.req)
  const data = await requestedReleaseMcp(db, auth, event, plan)
  const handler = releaseMcpFromData(data)
  if (handler) return handler(event)
  return releaseMcp(await requestedRelease(db, auth, event))(event)
})
