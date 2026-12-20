import { useAuth } from "vite-hub/auth/server"
import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { machineFromToken, restrictToSkills } from "../../utils/everyplace"

export default defineHandler(async (event) => {
  const machine = await machineFromToken(db, useAuth(event).api, event.req.headers.get("authorization"))
  return restrictToSkills(db, machine.id)
})
