import { defineDatabase } from "vite-hub/database"
import { authSchema } from "./auth"
import * as workspace from "./loadout"

export default defineDatabase({
  schema: { ...authSchema, ...workspace },
})
