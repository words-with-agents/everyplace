import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../utils/user"
import { initializeWorkspaces } from "../../utils/everyplace"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  await initializeWorkspaces(db, user.id)
  return { ok: true }
})
