import { defineDatabase } from "vite-hub/database"
import { authSchema } from "./auth"
import * as workspace from "./everyplace"

export default defineDatabase({
  schema: { ...authSchema, ...workspace },
})
