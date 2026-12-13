import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { consoleLink } from "../utils/console-link"
import { requireUser } from "../utils/user"

export default defineHandler(async (event) => {
  event.res.headers.set("cache-control", "private, no-store")
  const user = await requireUser(event)
  return { link: await consoleLink(db, user.id) }
})
