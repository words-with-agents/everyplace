import { useAuth } from "vite-hub/auth/server"
import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { cuaMachines, machineFromToken } from "../../utils/everyplace"

export default defineHandler(async event => {
  event.res.headers.set("cache-control", "no-store")
  const machine = await machineFromToken(db, useAuth(event).api, event.req.headers.get("authorization"))
  return cuaMachines(db, machine)
})
