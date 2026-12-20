import { useAuth } from "vite-hub/auth/server"
import { defineHandler } from "h3"
import { eq } from "drizzle-orm"
import { db } from "vite-hub/database"
import { everyplaceMachines } from "../../databases/default/everyplace"
import { deleteMachine, machineFromToken } from "../../utils/everyplace"

export default defineHandler(async (event) => {
  const machine = await machineFromToken(db, useAuth(event).api, event.req.headers.get("authorization"))
  await deleteMachine(db, eq(everyplaceMachines.id, machine.id), `machine:${machine.id}`)
  return { ok: true }
})
