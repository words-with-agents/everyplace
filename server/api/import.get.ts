import { defineHandler, getQuery } from "h3"
import { previewSkills } from "../utils/preview"
import { requireUser } from "../utils/user"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  return previewSkills(event, user.id, getQuery(event).source)
})
