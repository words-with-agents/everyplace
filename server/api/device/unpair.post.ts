import { defineHandler } from "h3"
import { eq } from "drizzle-orm"
import { db } from "vite-hub/database"
import { everyplaceMachines } from "../../databases/default/everyplace"
import { machineFromToken } from "../../utils/everyplace"

export default defineHandler(async (event) => {
  const machine = await machineFromToken(db, event.req.headers.get("authorization"))
  await db.delete(everyplaceMachines).where(eq(everyplaceMachines.id, machine.id))
  return { ok: true }
})
