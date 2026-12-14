import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { machineFromToken, restrictToSkills } from "../../utils/everyplace"

export default defineHandler(async (event) => {
  const machine = await machineFromToken(db, event.req.headers.get("authorization"))
  return restrictToSkills(db, machine.id)
})
