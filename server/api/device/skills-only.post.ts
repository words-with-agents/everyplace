import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { restrictToSkillsFromToken } from "../../utils/everyplace"

export default defineHandler(async (event) => {
  return restrictToSkillsFromToken(db, event.req.headers.get("authorization"))
})
