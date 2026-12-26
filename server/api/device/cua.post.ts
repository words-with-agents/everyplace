import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { cuaMachinesFromToken } from "../../utils/device-inline"

export default defineHandler(async event => {
  event.res.headers.set("cache-control", "no-store")
  return cuaMachinesFromToken(db, event.req.headers.get("authorization"))
})
