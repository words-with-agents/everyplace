import { defineHandler, getValidatedQuery, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { FleetSearch, WorkspaceParams } from "../../../utils/everyplace-schemas"
import { fleetLimitations } from "../../../utils/limitations"
import { requireUser } from "../../../utils/user"

export default defineHandler(async (event) => {
  event.res.headers.set("cache-control", "no-store")
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  return fleetLimitations(db, user.id, id, await getValidatedQuery(event, FleetSearch), "console")
})
