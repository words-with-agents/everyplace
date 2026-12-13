import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { serveCatalog } from "../utils/skill-catalog"

export default defineHandler(event => serveCatalog(db, event.req))
