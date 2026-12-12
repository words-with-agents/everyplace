import { defineHandler } from "h3"
import { eq } from "drizzle-orm"
import { db } from "vite-hub/database"
import { loadoutMachines } from "../../databases/default/loadout"
import { machineFromToken } from "../../utils/loadout"

export default defineHandler(async (event) => {
  const machine = await machineFromToken(db, event.req.headers.get("authorization"))
  await db.delete(loadoutMachines).where(eq(loadoutMachines.id, machine.id))
  return { ok: true }
})
