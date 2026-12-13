import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { requestedRelease } from "../../../../../utils/skill-access"

export default defineHandler(event => requestedRelease(db, event))
