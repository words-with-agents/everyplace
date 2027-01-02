import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { unpairMachineFromToken } from "../../utils/everyplace"

export default defineHandler(async (event) => {
  return unpairMachineFromToken(db, event.req.headers.get("authorization"))
})
