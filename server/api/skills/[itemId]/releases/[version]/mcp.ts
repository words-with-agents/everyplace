import { defineHandler } from "h3"
import { useAuth } from "vite-hub/auth/server"
import { db } from "vite-hub/database"
import { requestedRelease } from "../../../../../utils/skill-access"
import { releaseMcp } from "../../../../../utils/skill-catalog"

export default defineHandler(async event => releaseMcp(await requestedRelease(db, useAuth(event).api, event))(event))
