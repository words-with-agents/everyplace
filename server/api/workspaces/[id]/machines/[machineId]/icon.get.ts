import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../../utils/user"
import { getMachineIconResponse } from "../../../../../utils/everyplace"
import { MachineParams } from "../../../../../utils/everyplace-schemas"

/** Serves a computer's custom raster icon as binary bytes with immutable ETag caching. */
export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id, machineId } = await getValidatedRouterParams(event, MachineParams)
  return getMachineIconResponse(db, user.id, id, machineId, {
    version: event.url.searchParams.get("v"),
    ifNoneMatch: event.req.headers.get("if-none-match"),
  })
})
