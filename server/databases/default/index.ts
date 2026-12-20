import { defineDatabase } from "vite-hub/database"
import { authSchema } from "./auth"
import * as workspace from "./everyplace"
import * as history from "./history"

export default defineDatabase({
  schema: { ...authSchema, ...workspace, ...history },
})
