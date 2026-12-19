import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { machineFromToken, unpairMachine } from "../../utils/everyplace"

export default defineHandler(async (event) => {
  return unpairMachine(db, await machineFromToken(db, event.req.headers.get("authorization")))
})
