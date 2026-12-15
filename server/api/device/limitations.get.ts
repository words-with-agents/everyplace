import { defineHandler, getValidatedQuery } from "h3"
import { db } from "vite-hub/database"
import { FleetSearch } from "../../utils/everyplace-schemas"
import { deviceLimitations } from "../../utils/limitations"

export default defineHandler(async (event) => {
  event.res.headers.set("cache-control", "no-store")
  return deviceLimitations(db, event.req.headers.get("authorization"), await getValidatedQuery(event, FleetSearch))
})
